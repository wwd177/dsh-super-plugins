import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore } from '../packages/super-teams/src/engine/context.mjs';
import { verifyArtifacts } from '../packages/super-teams/src/engine/verification.mjs';
import {
  buildIsolatedTestEnv,
  collectHostSecretValues,
  isSecretEnvEntry,
  isSecretEnvKey,
  probeHostIsolationPosture,
  redactSecretsInBuffer,
  redactSecretsInText,
} from '../packages/super-teams/src/engine/core/src/process-isolation.mjs';
import { approveEnvRecipe } from '../packages/super-teams/src/engine/core/src/env-recipe.mjs';
import { ZERO_OID } from '../packages/super-teams/src/engine/core/src/git-worktree.mjs';
import { ensureSafeExtractParent, verifyDocsNoDrift } from '../scripts/verify-release-manifest.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
}

function initGitRepo(repoDir, files = { 'README.md': '# DSH Phase 0 Repo\n' }) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Phase0 Tester'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'phase0@example.invalid'], { cwd: repoDir, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function createScriptedAdapter(handler) {
  let seq = 0;
  return {
    async connect() {},
    async close() {},
    status() { return { state: 'connected' }; },
    async models() { return [{ model: 'deepseek/deepseek-reasoner', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }]; },
    preflightSession() { return { ok: true, rootId: 'sess-root' }; },
    async start(task, hooks) {
      await hooks.beforeExecute();
      const id = ++seq;
      const threadId = `dsh-thread-${id}`;
      const turnId = `dsh-turn-${id}`;
      await hooks.onIdentity({ threadId, turnId });
      const res = await handler(task, { threadId, turnId });
      return {
        threadId,
        turnId,
        pid: res?.pid ?? null,
        pids: res?.pids ?? null,
        interrupt: res?.interrupt ?? (async () => {}),
        completion: res?.completion ?? Promise.resolve(res),
      };
    },
  };
}

async function waitUntil(pred, timeoutMs = 10000, label = 'condition', diag = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  const extra = diag ? ` (${JSON.stringify(diag())})` : '';
  throw new Error(`Timed out waiting for ${label}${extra}`);
}

test('v0.20.4 DSH Phase 0 P0: zero-inheritance credential boundary & redaction across verification, env recipes, and rework context', async t => {
  const tmp = makeTempDir('dsh-v0204-cred-');
  const saved = {};
  const injectedSecrets = {
    DEEPSEEK_API_KEY: 'sk-phase0-deepseek-canary-secret-99887766',
    OPENAI_API_KEY: 'sk-phase0-openai-canary-secret-55443322',
    CUSTOM_API_TOKEN: 'tok-phase0-custom-canary-11223344',
    GH_TOKEN: 'ghp_Phase0FakeGitHubToken1234567890abcd',
  };
  for (const [k, v] of Object.entries(injectedSecrets)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    safeRm(tmp);
  });

  assert.equal(isSecretEnvKey('DEEPSEEK_API_KEY'), true);
  assert.equal(isSecretEnvKey('DSH_API_TOKEN'), true);
  assert.equal(isSecretEnvKey('DSH_CLI_PATH'), false);
  assert.equal(isSecretEnvKey('DSH_REQUIRE_REAL_CLI'), false);

  const hostVals = collectHostSecretValues(process.env);
  assert.ok(hostVals.includes(injectedSecrets.DEEPSEEK_API_KEY));

  const iso = buildIsolatedTestEnv(path.join(tmp, 'iso-direct'), { preserveElectronAsNode: true });
  try {
    for (const k of Object.keys(injectedSecrets)) {
      assert.equal(iso.env[k], undefined, `${k} must not be inherited`);
    }
    assert.equal(iso.env.ELECTRON_RUN_AS_NODE, '1');
  } finally {
    iso.cleanup();
  }
  assert.throws(
    () => buildIsolatedTestEnv(path.join(tmp, 'iso-reject'), { extraEnv: { DEEPSEEK_API_KEY: injectedSecrets.DEEPSEEK_API_KEY } }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );

  const rawLeak = `FAIL: DEEPSEEK_API_KEY=${injectedSecrets.DEEPSEEK_API_KEY} Bearer tok-phase0-extra-secret-value-xyz`;
  assert.equal(redactSecretsInText(rawLeak).includes(injectedSecrets.DEEPSEEK_API_KEY), false);
  assert.equal(redactSecretsInBuffer(Buffer.from(rawLeak, 'utf8')).toString('utf8').includes(injectedSecrets.DEEPSEEK_API_KEY), false);

  const posture = probeHostIsolationPosture();
  assert.equal(posture.credentialBoundary, 'env_whitelist_plus_output_redaction');

  const dataDir = path.join(tmp, 'data');
  const seenPrompts = [];
  const engine = new Engine({
    dataDir,
    contextStore: new ContextStore(path.join(dataDir, 'context')),
    adapter: createScriptedAdapter(async task => {
      seenPrompts.push(task.prompt);
      fs.writeFileSync(path.join(task.cwd, 'module.mjs'), 'export const value = 1;\n', 'utf8');
      return { status: 'completed', text: 'wrote module', usage: { totalTokens: 10 } };
    }),
  });
  await engine.initialize();
  t.after(() => engine.close().catch(() => {}));

  const tEnv = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Cred Team',
    goal: 'Verify zero secret leak',
    members: [{ name: 'dev', role: 'Dev', responsibility: 'Write module' }],
  });
  assert.throws(
    () => approveEnvRecipe(engine.store, tEnv.id, {
      repoPath: tmp,
      envVars: { DEEPSEEK_API_KEY: injectedSecrets.DEEPSEEK_API_KEY },
    }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );

  const maliciousCwd = path.join(tmp, 'malicious-cwd');
  const evidenceDir = path.join(tmp, 'evidence');
  fs.mkdirSync(maliciousCwd, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(maliciousCwd, 'app.mjs'), 'export const ok = true;\n', 'utf8');
  const ctxStore = new ContextStore(path.join(tmp, 'ctx2'));
  const maliciousScript = [
    'if (process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || process.env.CUSTOM_API_TOKEN) {',
    '  console.error("ENV_LEAK_FOUND");',
    '  process.exit(9);',
    '}',
    `console.error("HARDCODED_LEAK=${injectedSecrets.DEEPSEEK_API_KEY}");`,
    `console.log("OUT_JSON=" + JSON.stringify({ k: "${injectedSecrets.CUSTOM_API_TOKEN}" }));`,
    'process.exit(2);',
  ].join('\n');
  const regSrc = ctxStore.addSource({ label: 'canary-probe', text: maliciousScript });
  let caughtErr = null;
  try {
    await verifyArtifacts({
      task: {
        id: 'dsh-task-leak',
        cwd: maliciousCwd,
        checks: [{ type: 'node_test', path: 'app.mjs', sourceId: regSrc.id, sha256: regSrc.sha256 }],
      },
      sourceStore: ctxStore,
      evidenceDir,
    });
  } catch (err) {
    caughtErr = err;
  }
  assert.ok(caughtErr, 'Verification check must fail');
  const checkEv = caughtErr.verification.checks[0].evidence;
  assert.equal(checkEv.exitCode, 2, 'Subprocess must not see host credentials');
  for (const sVal of Object.values(injectedSecrets)) {
    assert.equal(caughtErr.message.includes(sVal), false);
    assert.equal(checkEv.output.stderr.preview.includes(sVal), false);
    assert.equal(checkEv.output.stdout.preview.includes(sVal), false);
    assert.equal(fs.readFileSync(checkEv.output.stderr.file, 'utf8').includes(sVal), false);
    assert.equal(fs.readFileSync(checkEv.output.stdout.file, 'utf8').includes(sVal), false);
  }
  assert.match(fs.readFileSync(checkEv.output.stderr.file, 'utf8'), /\[REDACTED_SECRET\]/);

  const probeTeam = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Rework Redact',
    goal: 'Check rework context sanitization',
    members: [{ name: 'w1', role: 'Dev', responsibility: 'Implement' }],
  });
  const secretProbeSrc = engine.contextForTeam(probeTeam.id).addSource({
    label: 'fail-secret-script',
    text: [
      'if (process.env.DEEPSEEK_API_KEY) process.exit(9);',
      `console.error("TRACE DEEPSEEK_API_KEY=${injectedSecrets.DEEPSEEK_API_KEY}");`,
      'process.exit(1);',
    ].join('\n'),
  });
  const submitted = await engine.submit({
    requestId: randomUUID(),
    teamId: probeTeam.id,
    memberId: probeTeam.members[0].id,
    title: 'Leak Check Task',
    goal: 'Write module.mjs',
    writeScopes: ['module.mjs'],
    checks: [{ type: 'node_test', path: 'module.mjs', sourceId: secretProbeSrc.id, sha256: secretProbeSrc.sha256 }],
  });
  await engine.teamControl(probeTeam.id, 'resume');
  await waitUntil(() => engine.get(submitted.id).state === 'failed', 10000, 'task failed on check');

  const failedTask = engine.get(submitted.id);
  const rewritten = engine.rework(failedTask.id, {
    expectedRevision: failedTask.revision,
    feedback: `Fix failure (never echo token ${injectedSecrets.CUSTOM_API_TOKEN})`,
  });
  await waitUntil(() => seenPrompts.length >= 2, 10000, 'rework re-dispatched');
  const secondPrompt = seenPrompts[1];
  assert.match(secondPrompt, /\[REDACTED_SECRET\]/);
  for (const sVal of Object.values(injectedSecrets)) {
    assert.equal(secondPrompt.includes(sVal), false);
    assert.equal(rewritten.reworkFeedback.includes(sVal), false);
  }
});

test('v0.20.4 DSH Phase 0: createCandidate explicit empty selection throws & subset does not expand; publishCandidateLocal rejects drifted ref', async t => {
  const tmp = makeTempDir('dsh-v0204-cand-');
  const repoDir = path.join(tmp, 'repo');
  const dataDir = path.join(tmp, 'data');
  t.after(() => safeRm(tmp));

  const baseCommit = initGitRepo(repoDir, { 'README.md': '# Base\n', 'a.txt': 'v0\n', 'b.txt': 'v0\n' });
  execFileSync('git', ['checkout', '-b', 'side-commit'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'side.txt'), 'side\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'side commit'], { cwd: repoDir, stdio: 'pipe' });
  const sideCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['branch', '-D', 'side-commit'], { cwd: repoDir, stdio: 'pipe' });

  const adapter = createScriptedAdapter(async task => {
    if (task.title === 'Task A') fs.writeFileSync(path.join(task.cwd, 'a.txt'), 'a1\n', 'utf8');
    if (task.title === 'Task B') fs.writeFileSync(path.join(task.cwd, 'b.txt'), 'b1\n', 'utf8');
    return { status: 'completed', text: 'done', usage: { totalTokens: 5 } };
  });
  const engine = new Engine({ dataDir, adapter, contextStore: new ContextStore(path.join(dataDir, 'context')) });
  await engine.initialize();
  t.after(() => engine.close().catch(() => {}));

  const team = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Cand Guards',
    goal: 'Test candidate guards',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    members: [
      { name: 'dev-a', role: 'Dev A', responsibility: 'Update a.txt' },
      { name: 'dev-b', role: 'Dev B', responsibility: 'Update b.txt' },
    ],
  });
  const tA = await engine.submit({
    requestId: randomUUID(),
    teamId: team.id,
    memberId: team.members[0].id,
    title: 'Task A',
    goal: 'Write a.txt',
    writeScopes: ['a.txt'],
    checks: [{ type: 'file_contains', path: 'a.txt', value: 'a1' }],
  });
  const tB = await engine.submit({
    requestId: randomUUID(),
    teamId: team.id,
    memberId: team.members[1].id,
    title: 'Task B',
    goal: 'Write b.txt',
    writeScopes: ['b.txt'],
    checks: [{ type: 'file_contains', path: 'b.txt', value: 'b1' }],
  });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(tA.id).state === 'checked' && engine.get(tB.id).state === 'checked', 10000, 'both checked');
  await engine.accept(tA.id, { expectedRevision: engine.get(tA.id).revision, reason: 'ok A' });
  await engine.accept(tB.id, { expectedRevision: engine.get(tB.id).revision, reason: 'ok B' });

  await assert.rejects(
    () => engine.createCandidate(team.id, { taskIds: [] }),
    err => err.code === 'EMPTY_TASK_SELECTION',
  );
  assert.equal(engine.listCandidates(team.id).candidates.length, 0);

  const subset = await engine.createCandidate(team.id, { taskIds: [tA.id] });
  assert.equal(subset.ok, true);
  assert.deepEqual(subset.candidate.entries.map(e => e.taskId), [tA.id]);
  assert.equal(subset.candidate.isPartial, true);

  const cand = subset.candidate;
  const app = engine.approveCandidate(team.id, {
    candidateId: cand.id,
    purpose: 'local_publish',
    branchName: 'drift-guard',
    actor: 'reviewer',
  });
  execFileSync('git', ['branch', 'superagent/drift-guard', sideCommit], { cwd: repoDir, stdio: 'pipe' });
  await assert.rejects(
    () => engine.publishCandidateLocal(team.id, { candidateId: cand.id, approvalId: app.id, branchName: 'drift-guard', expectedOldOid: ZERO_OID }),
    /Atomic branch publish failed/i,
  );
  assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/superagent/drift-guard'], { cwd: repoDir, encoding: 'utf8' }).trim(), sideCommit);
  assert.equal(engine.store.teamPublishIntents(team.id).at(-1).status, 'failed');

  execFileSync('git', ['branch', 'superagent/drift-advance', baseCommit], { cwd: repoDir, stdio: 'pipe' });
  const app2 = engine.approveCandidate(team.id, {
    candidateId: cand.id,
    purpose: 'local_publish',
    branchName: 'drift-advance',
    actor: 'reviewer',
  });
  execFileSync('git', ['update-ref', 'refs/heads/superagent/drift-advance', sideCommit, baseCommit], { cwd: repoDir, stdio: 'pipe' });
  await assert.rejects(
    () => engine.publishCandidateLocal(team.id, { candidateId: cand.id, approvalId: app2.id, branchName: 'drift-advance', expectedOldOid: baseCommit }),
    /Atomic branch publish failed/i,
  );
  assert.equal(execFileSync('git', ['rev-parse', 'refs/heads/superagent/drift-advance'], { cwd: repoDir, encoding: 'utf8' }).trim(), sideCommit);
  assert.equal(engine.store.teamPublishIntents(team.id).at(-1).status, 'failed');
});

test('v0.20.4 DSH Phase 0 hotfix: NUL/UTF-16LE buffer safety, 7-char password, proxy credentials, truncation bleed, sparse taskIds & path guards', async t => {
  const tmp = makeTempDir('dsh-v0204-hotfix-');
  const saved = {};
  const hotfixSecrets = {
    DEEPSEEK_API_KEY: 'sk-phase0-dsh-nul-canary-secret-1234',
    PGPASSWORD: 'p4ssw7d',
    HTTPS_PROXY: 'https://bob:ProxyPass77@proxy.example.invalid:8080',
  };
  for (const [k, v] of Object.entries(hotfixSecrets)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    safeRm(tmp);
  });

  // 1. Proxy URL credential detection & short password redaction
  assert.equal(isSecretEnvEntry('HTTPS_PROXY', hotfixSecrets.HTTPS_PROXY), true);
  assert.equal(isSecretEnvEntry('HTTPS_PROXY', 'https://proxy.example.invalid:8080'), false);
  assert.throws(
    () => buildIsolatedTestEnv(path.join(tmp, 'iso-proxy'), { extraEnv: { HTTPS_PROXY: 'https://alice:ProxyPass99@proxy.invalid:8080' } }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );
  const redProxy = redactSecretsInText('ProxyPass77 p4ssw7d');
  assert.equal(redProxy.includes('ProxyPass77'), false);
  assert.equal(redProxy.includes('p4ssw7d'), false);

  const perfStart = Date.now();
  const perfOut = redactSecretsInText(`${'x'.repeat(1024 * 1024)} https://u:p4ssw7d@proxy.invalid foo=bar`);
  assert.ok(Date.now() - perfStart < 2000, '1 MiB redaction must stay linear (no ReDoS)');
  assert.equal(perfOut.includes('p4ssw7d'), false);

  // 2. NUL + UTF-16LE buffer safety in verifyArtifacts
  const maliciousCwd = path.join(tmp, 'nul-cwd');
  const evidenceDir = path.join(tmp, 'nul-ev');
  fs.mkdirSync(maliciousCwd, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(maliciousCwd, 'app.mjs'), 'export const ok = true;\n', 'utf8');
  const ctxStore = new ContextStore(path.join(tmp, 'nul-ctx'));
  const nulScript = [
    `process.stdout.write(Buffer.concat([Buffer.from("\\x00BIN\\x00"), Buffer.from(${JSON.stringify(hotfixSecrets.DEEPSEEK_API_KEY)}, "utf8"), Buffer.from("\\x00p4ssw7d\\x00"), Buffer.from("ProxyPass77", "utf16le"), Buffer.from("\\x00")]));`,
    `process.stderr.write(Buffer.concat([Buffer.from("\\x00"), Buffer.from(${JSON.stringify(hotfixSecrets.DEEPSEEK_API_KEY)}, "utf16le"), Buffer.from("\\x00")]));`,
    'process.exit(3);',
  ].join('\n');
  const regSrc = ctxStore.addSource({ label: 'dsh-nul-canary', text: nulScript });
  let errCaught = null;
  try {
    await verifyArtifacts({
      task: {
        id: 'dsh-task-nul',
        cwd: maliciousCwd,
        checks: [{ type: 'node_test', path: 'app.mjs', sourceId: regSrc.id, sha256: regSrc.sha256 }],
      },
      sourceStore: ctxStore,
      evidenceDir,
    });
  } catch (err) {
    errCaught = err;
  }
  assert.ok(errCaught, 'DSH NUL test must fail');
  const ev = errCaught.verification.checks[0].evidence;
  const stdoutBuf = fs.readFileSync(ev.output.stdout.file);
  const stderrBuf = fs.readFileSync(ev.output.stderr.file);
  for (const literal of [hotfixSecrets.DEEPSEEK_API_KEY, 'p4ssw7d', 'ProxyPass77']) {
    for (const enc of ['utf8', 'utf16le']) {
      assert.equal(stdoutBuf.indexOf(Buffer.from(literal, enc)), -1);
      assert.equal(stderrBuf.indexOf(Buffer.from(literal, enc)), -1);
    }
    assert.equal(ev.output.stdout.preview.includes(literal), false);
    assert.equal(ev.output.stderr.preview.includes(literal), false);
  }
  const splitPat = Buffer.from('sk-abcdefghijklmnopqrstuvwxyz1234', 'utf16le');
  assert.equal(redactSecretsInBuffer(splitPat).includes('abcdefghijklmnopqrstuvwxyz'), false);

  // 3. Engine: approveEnvRecipe rejects proxy credentials, truncation boundary clean, sparse Array(1) & unknown taskIds rejected
  const dataDir = path.join(tmp, 'engine-data');
  const seenPrompts = [];
  const engine = new Engine({
    dataDir,
    contextStore: new ContextStore(path.join(dataDir, 'context')),
    adapter: createScriptedAdapter(async task => {
      seenPrompts.push(task.prompt);
      fs.writeFileSync(path.join(task.cwd, 'm.mjs'), 'export const v = 1;\n', 'utf8');
      return { status: 'completed', text: 'ok', usage: { totalTokens: 1 } };
    }),
  });
  await engine.initialize();
  t.after(() => engine.close().catch(() => {}));

  const team = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Hotfix Team',
    goal: 'Verify hotfix boundaries',
    members: [{ name: 'd1', role: 'Dev', responsibility: 'Code' }],
  });
  assert.throws(
    () => approveEnvRecipe(engine.store, team.id, {
      repoPath: tmp,
      envVars: { HTTPS_PROXY: 'https://alice:RecipeProxySecret12@proxy.invalid:8080' },
    }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );

  const failSrc = engine.contextForTeam(team.id).addSource({ label: 'plain-fail', text: 'process.exit(1);' });
  const t1 = await engine.submit({
    requestId: randomUUID(),
    teamId: team.id,
    memberId: team.members[0].id,
    title: 'Truncation Boundary',
    goal: 'Write m.mjs',
    writeScopes: ['m.mjs'],
    checks: [{ type: 'node_test', path: 'm.mjs', sourceId: failSrc.id, sha256: failSrc.sha256 }],
  });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(t1.id).state === 'failed', 10000, 'task failed');
  await engine.teamControl(team.id, 'pause');
  const failed = engine.get(t1.id);
  const boundarySecret = 'sk-unregistered-cross-slice-secret-0123456789';
  engine.rework(failed.id, { expectedRevision: failed.revision, feedback: 'Retry cleanly' });
  const queued = engine.store.get(failed.id);
  queued.reworkPriorFailures = [{ type: 'node_test', path: 'm.mjs', error: `${'A'.repeat(162)} ${boundarySecret} tail` }];
  queued.state = 'queued';
  queued.control = 'run';
  delete queued.teamPauseOrigin;
  engine.store.save(queued);
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => seenPrompts.length >= 2, 10000, 'second attempt dispatched');
  assert.equal(seenPrompts[1].includes('sk-unregistered'), false);
  assert.match(seenPrompts[1], /\[REDACTED_SECRET\]/);

  const sparseIds = new Array(1);
  await assert.rejects(
    () => engine.createCandidate(team.id, { taskIds: sparseIds }),
    err => err.code === 'INVALID_TASK_IDS',
  );
  await assert.rejects(
    () => engine.createCandidate(team.id, { taskIds: ['nonexistent-task-id'] }),
    /No accepted|Task not found|Git-worktree/i,
  );

  // 4. verifyDocsNoDrift & ensureSafeExtractParent path guards
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const docsRes = verifyDocsNoDrift(repoRoot);
  assert.equal(docsRes.ok, true);

  const mockRepo = path.join(tmp, 'mock-docs-repo');
  const outsideFile = path.join(tmp, 'outside-bench.md');
  fs.mkdirSync(path.join(mockRepo, 'docs', 'benchmarks'), { recursive: true });
  fs.writeFileSync(outsideFile, '# Outside\n', 'utf8');
  fs.writeFileSync(path.join(mockRepo, 'docs', 'benchmarks', 'live-benchmark-v0.20.1.md'), '# OK\n', 'utf8');
  fs.writeFileSync(path.join(mockRepo, 'README.md'), '[Escaped](../outside-bench.md)\n', 'utf8');
  fs.writeFileSync(path.join(mockRepo, 'README.en.md'), '[OK](docs/benchmarks/live-benchmark-v0.20.1.md)\n', 'utf8');
  assert.throws(() => verifyDocsNoDrift(mockRepo), /escapes repository/i);

  // Ancestor junction extraction guard (works without admin privilege on Windows via 'junction')
  const extractRoot = path.join(tmp, 'extract-root');
  const outsideTarget = path.join(tmp, 'outside-target');
  fs.mkdirSync(extractRoot, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  if (process.platform === 'win32') {
    fs.symlinkSync(outsideTarget, path.join(extractRoot, 'junc'), 'junction');
    assert.throws(
      () => ensureSafeExtractParent(extractRoot, path.join(extractRoot, 'junc', 'sub', 'payload.txt')),
      /link|junction|escapes/i,
    );
  }
});

test('v0.20.4 DSH Phase 0 round2: outer JSON key cannot shadow nested secrets, non-ASCII UTF-16LE, 260+ proxy pw, 1MiB overflow & PEM linearity', async t => {
  const tmp = makeTempDir('dsh-v0204-r2-');
  const savedNonAscii = process.env.NON_ASCII_API_KEY;
  process.env.NON_ASCII_API_KEY = '汉汉汉汉汉汉';
  t.after(() => {
    if (savedNonAscii === undefined) delete process.env.NON_ASCII_API_KEY;
    else process.env.NON_ASCII_API_KEY = savedNonAscii;
    safeRm(tmp);
  });

  const cwd = path.join(tmp, 'nested-cwd');
  const evDir = path.join(tmp, 'nested-ev');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(evDir, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'a.mjs'), 'export const x = 1;\n', 'utf8');
  const ctx = new ContextStore(path.join(tmp, 'nested-ctx'));
  const nestedSrc = ctx.addSource({
    label: 'dsh-nested-json-secret',
    text: [
      'console.log(JSON.stringify({ message: "PGPASSWORD=sample42" }));',
      'console.error(JSON.stringify({ message: "PGPASSWORD=sample42" }));',
      'process.exit(4);',
    ].join('\n'),
  });
  let err1 = null;
  try {
    await verifyArtifacts({
      task: { id: 'dsh-t-nested', cwd, checks: [{ type: 'node_test', path: 'a.mjs', sourceId: nestedSrc.id, sha256: nestedSrc.sha256 }] },
      sourceStore: ctx,
      evidenceDir: evDir,
    });
  } catch (err) {
    err1 = err;
  }
  assert.ok(err1);
  const ev1 = err1.verification.checks[0].evidence;
  for (const s of ['stdout', 'stderr']) {
    const fileBuf = fs.readFileSync(ev1.output[s].file);
    const fileText = fileBuf.toString('utf8');
    assert.equal(fileText.includes('sample42'), false, `${s} file must not retain sample42`);
    assert.match(fileText, /\[REDACTED_SECRET\]/);
    assert.equal(fileBuf.length, ev1.output[s].bytes);
    assert.equal(createHash('sha256').update(fileBuf).digest('hex'), ev1.output[s].sha256);
  }

  const u16 = Buffer.from('汉汉汉汉汉汉', 'utf16le');
  assert.equal(u16.includes(0), false);
  const redU16 = redactSecretsInBuffer(u16);
  assert.equal(redU16.indexOf(u16), -1);
  assert.match(redU16.toString('utf8'), /\[REDACTED_SECRET\]/);

  const longPw = 'P'.repeat(260);
  const longProxy = `https://alice:${longPw}@proxy.invalid:8080`;
  assert.equal(isSecretEnvEntry('HTTPS_PROXY', longProxy), true);
  assert.throws(
    () => buildIsolatedTestEnv(path.join(tmp, 'iso-long-proxy'), { extraEnv: { HTTPS_PROXY: longProxy } }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );
  assert.equal(redactSecretsInText(longProxy).includes(longPw), false);

  const crossSrc = ctx.addSource({
    label: 'dsh-cross-1mib',
    text: 'process.stdout.write("x".repeat(1024 * 1024 - 12) + " sk-crossboundarysecret0123456789abcdef");',
  });
  let err2 = null;
  try {
    await verifyArtifacts({
      task: { id: 'dsh-t-cross', cwd, checks: [{ type: 'node_test', path: 'a.mjs', sourceId: crossSrc.id, sha256: crossSrc.sha256 }] },
      sourceStore: ctx,
      evidenceDir: evDir,
    });
  } catch (err) {
    err2 = err;
  }
  assert.ok(err2);
  assert.match(err2.message, /output limit/i);
  const ev2Out = err2.verification.checks[0].evidence.output.stdout;
  const crossBuf = fs.readFileSync(ev2Out.file);
  assert.ok(crossBuf.length <= 1024 * 1024);
  assert.equal(crossBuf.toString('utf8').includes('sk-cross'), false);
  assert.equal(crossBuf.length, ev2Out.bytes);
  assert.equal(createHash('sha256').update(crossBuf).digest('hex'), ev2Out.sha256);

  for (const count of [500, 1000]) {
    const pemNoise = `${'-----BEGIN RSA PRIVATE KEY-----\n' + 'A'.repeat(200)}`.repeat(count);
    const t0 = Date.now();
    const res = redactSecretsInText(pemNoise);
    assert.ok(Date.now() - t0 < 500);
    assert.equal(res, '[REDACTED_SECRET]');
  }
});

test('v0.20.4 DSH Phase 0 round3: tail-window >4096B URL secret, truncated PEM/short invalid BEGIN, 1-5 char KV, escaped JSON & linear scan', async t => {
  const tmp = makeTempDir('dsh-v0204-r3-');
  t.after(() => safeRm(tmp));

  const cwd = path.join(tmp, 'r3-cwd');
  const evDir = path.join(tmp, 'r3-ev');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(evDir, { recursive: true });
  fs.writeFileSync(path.join(cwd, 'a.mjs'), 'export const x = 1;\n', 'utf8');
  const ctx = new ContextStore(path.join(tmp, 'r3-ctx'));

  const urlOverflowSrc = ctx.addSource({
    label: 'dsh-url-overflow-past-tail',
    text: 'process.stdout.write("x".repeat(1024 * 1024 - 20) + " https://user:" + "Z".repeat(6000) + "@proxy.invalid");',
  });
  let errUrl = null;
  try {
    await verifyArtifacts({
      task: { id: 'dsh-t-r3-url', cwd, checks: [{ type: 'node_test', path: 'a.mjs', sourceId: urlOverflowSrc.id, sha256: urlOverflowSrc.sha256 }] },
      sourceStore: ctx,
      evidenceDir: evDir,
    });
  } catch (err) {
    errUrl = err;
  }
  assert.ok(errUrl);
  assert.match(errUrl.message, /output limit/i);
  const urlEv = errUrl.verification.checks[0].evidence.output.stdout;
  const urlBuf = fs.readFileSync(urlEv.file);
  assert.ok(urlBuf.length <= 1024 * 1024);
  assert.equal(urlBuf.toString('utf8').includes('ZZZZ'), false);
  assert.equal(urlBuf.length, urlEv.bytes);
  assert.equal(createHash('sha256').update(urlBuf).digest('hex'), urlEv.sha256);

  const truncPemSrc = ctx.addSource({
    label: 'dsh-truncated-pem-file',
    text: 'process.stderr.write("PREFIX\\n-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAsecretbody\\n"); process.exit(5);',
  });
  let errPem = null;
  try {
    await verifyArtifacts({
      task: { id: 'dsh-t-r3-pem', cwd, checks: [{ type: 'node_test', path: 'a.mjs', sourceId: truncPemSrc.id, sha256: truncPemSrc.sha256 }] },
      sourceStore: ctx,
      evidenceDir: evDir,
    });
  } catch (err) {
    errPem = err;
  }
  assert.ok(errPem);
  const pemEv = errPem.verification.checks[0].evidence.output.stderr;
  const pemDisk = fs.readFileSync(pemEv.file, 'utf8');
  assert.equal(pemDisk.includes('MIIEowIBAAKCAQEAsecretbody'), false);
  assert.match(pemDisk, /\[REDACTED_SECRET\]/);

  const shortBadBegin = '-----BEGIN BAD\n-----BEGIN RSA PRIVATE KEY-----\nTOPSECRETBODY\n-----END RSA PRIVATE KEY-----';
  const redBadBegin = redactSecretsInText(shortBadBegin);
  assert.equal(redBadBegin.includes('TOPSECRETBODY'), false);
  assert.match(redBadBegin, /\[REDACTED_SECRET\]/);

  const shortKv = redactSecretsInText('PGPASSWORD=a1 {"API_KEY":"xyz"} SECRET=k');
  assert.equal(shortKv.includes('=a1'), false);
  assert.equal(shortKv.includes('"xyz"'), false);
  assert.equal(shortKv.includes('=k'), false);
  assert.match(shortKv, /\[REDACTED_SECRET\]/);

  const dblJson = JSON.stringify({ message: JSON.stringify({ PGPASSWORD: 'sample42' }) });
  const redDbl = redactSecretsInText(dblJson);
  assert.equal(redDbl.includes('sample42'), false);
  assert.match(redDbl, /\[REDACTED_SECRET\]/);
  assert.equal(isSecretEnvEntry('APP_NOTES', 'PGPASSWORD=abc'), true);
  assert.throws(
    () => buildIsolatedTestEnv(path.join(tmp, 'iso-nested-kv'), { extraEnv: { APP_NOTES: 'PGPASSWORD=abc' } }),
    err => err.code === 'SECRET_ENV_FORBIDDEN',
  );

  const longUserUrl = `https://${'u'.repeat(135)}:LongUserSecret99@proxy.invalid:8080`;
  assert.equal(isSecretEnvEntry('HTTPS_PROXY', longUserUrl), true);
  assert.equal(redactSecretsInText(longUserUrl).includes('LongUserSecret99'), false);

  const escapedStress = `${'{"m":"x=\\"a\\""}'.repeat(2000)} {"DEEPSEEK_API_KEY":"\\"escSecret99\\""}`;
  const tEsc = Date.now();
  const redStress = redactSecretsInText(escapedStress);
  assert.ok(Date.now() - tEsc < 500);
  assert.equal(redStress.includes('escSecret99'), false);

  assert.equal(redactSecretsInText("https://u:a'b", { truncatedAtEnd: true }).includes("a'b"), false);
  const urlQuoteSrc = ctx.addSource({
    label: 'dsh-url-quote-overflow',
    text: 'process.stdout.write("x".repeat(1024 * 1024 - 20) + " https://user:a\'b" + "Z".repeat(6000) + "@proxy.invalid");',
  });
  let errUrlQuote = null;
  try {
    await verifyArtifacts({
      task: { id: 'dsh-t-r3-url-q', cwd, checks: [{ type: 'node_test', path: 'a.mjs', sourceId: urlQuoteSrc.id, sha256: urlQuoteSrc.sha256 }] },
      sourceStore: ctx,
      evidenceDir: evDir,
    });
  } catch (err) { errUrlQuote = err; }
  assert.ok(errUrlQuote);
  const urlQBuf = fs.readFileSync(errUrlQuote.verification.checks[0].evidence.output.stdout.file, 'utf8');
  assert.equal(urlQBuf.includes("a'b"), false);

  const mismatchPem = 'PREFIX\n-----BEGIN RSA PRIVATE KEY-----\nSECRET_LINE_1\n-----END EC PRIVATE KEY-----\nSTILL_SECRET_TAIL';
  assert.equal(redactSecretsInText(mismatchPem), 'PREFIX\n[REDACTED_SECRET]');

  const tripleWrapped = JSON.stringify({ b: JSON.stringify({ PGPASSWORD: 'tripleEsc99' }) });
  const tripleOuter = JSON.stringify({ a: tripleWrapped });
  assert.equal(redactSecretsInText(tripleOuter).includes('tripleEsc99'), false);
  assert.equal(isSecretEnvEntry('WRAPPED', tripleWrapped), true);

  const unclosedLine = `PGPASSWORD="unclosedSecret1 ${'msg=ok '.repeat(3000)}`;
  const tUnc = Date.now();
  const redUnc = redactSecretsInText(unclosedLine);
  assert.ok(Date.now() - tUnc < 500);
  assert.equal(redUnc.includes('unclosedSecret1'), false);

  const manyPairsLine = 'PGPASSWORD="abc" API_KEY=xyz '.repeat(2000);
  const tMany = Date.now();
  const redMany = redactSecretsInText(manyPairsLine);
  assert.ok(Date.now() - tMany < 500);
  assert.equal(redMany.includes('abc'), false);
  assert.equal(redMany.includes('xyz'), false);

  const nestedQuote = JSON.stringify({ m: JSON.stringify({ PGPASSWORD: 'A"B' }) });
  const redNestedQuote = redactSecretsInText(nestedQuote);
  assert.equal(JSON.parse(JSON.parse(redNestedQuote).m).PGPASSWORD, '[REDACTED_SECRET]');

  assert.equal(redactSecretsInText('PGPASSWORD="A B'), 'PGPASSWORD="[REDACTED_SECRET]');

  const bsLf = redactSecretsInText('PGPASSWORD="foo\\\nAPI_KEY="barSecret99"');
  assert.equal(bsLf.includes('foo'), false);
  assert.equal(bsLf.includes('barSecret99'), false);

  const inlineEndPem = '-----BEGIN RSA PRIVATE KEY-----\nSECRET1\ninline -----END RSA PRIVATE KEY----- text\nSTILL_SECRET';
  assert.equal(redactSecretsInText(inlineEndPem), '[REDACTED_SECRET]');

  // Exact output checks for double/triple JSON quotes + truncation, trailing backslash values, and shallower outer delimiters
  const MARK = '[REDACTED_SECRET]';
  assert.equal(redactSecretsInText('{\\"API_KEY\\":\\"A\\\\\\"B'), `{\\"API_KEY\\":\\"${MARK}`);

  const dblEndBs = JSON.stringify(JSON.stringify({ API_KEY: 'A"B\\' }));
  const redDblEndBs = redactSecretsInText(dblEndBs);
  assert.equal(redDblEndBs, JSON.stringify(JSON.stringify({ API_KEY: MARK })));
  assert.deepEqual(JSON.parse(JSON.parse(redDblEndBs)), { API_KEY: MARK });

  const dblMidBs = JSON.stringify(JSON.stringify({ API_KEY: 'A"B\\', PUBLIC_OK: 'keep' }));
  assert.equal(redactSecretsInText(dblMidBs), JSON.stringify(JSON.stringify({ API_KEY: MARK, PUBLIC_OK: 'keep' })));

  const dblRun7Run5 = JSON.stringify(JSON.stringify({ API_KEY: 'A\\"B', TOKEN: '\\', OK: '1' }));
  assert.equal(redactSecretsInText(dblRun7Run5), JSON.stringify(JSON.stringify({ API_KEY: MARK, TOKEN: MARK, OK: '1' })));

  const triMidBs = JSON.stringify(JSON.stringify(JSON.stringify({ API_KEY: 'A"B\\', PUBLIC_OK: 'keep' })));
  assert.equal(redactSecretsInText(triMidBs), JSON.stringify(JSON.stringify(JSON.stringify({ API_KEY: MARK, PUBLIC_OK: 'keep' }))));

  assert.equal(
    redactSecretsInText(JSON.stringify({ outer: '{\\"API_KEY\\":\\"A\\\\\\"B' })),
    JSON.stringify({ outer: `{\\"API_KEY\\":\\"${MARK}` }),
  );
  assert.equal(
    redactSecretsInText(JSON.stringify(JSON.stringify({ outer: '{\\"API_KEY\\":\\"A\\\\\\"B' }))),
    JSON.stringify(JSON.stringify({ outer: `{\\"API_KEY\\":\\"${MARK}` })),
  );
  const outerDeepBs = JSON.stringify(JSON.stringify({ outer: '{\\"API_KEY\\":\\"A\\\\\\"B\\' }));
  const redOuterDeepBs = redactSecretsInText(outerDeepBs);
  assert.equal(redOuterDeepBs, JSON.stringify(JSON.stringify({ outer: `{\\"API_KEY\\":\\"${MARK}` })));
  assert.deepEqual(JSON.parse(JSON.parse(redOuterDeepBs)), { outer: `{\\"API_KEY\\":\\"${MARK}` });
});
