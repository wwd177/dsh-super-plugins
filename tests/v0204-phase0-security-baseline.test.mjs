import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore } from '../packages/super-teams/src/engine/context.mjs';
import { verifyArtifacts } from '../packages/super-teams/src/engine/verification.mjs';
import {
  buildIsolatedTestEnv,
  collectHostSecretValues,
  isSecretEnvKey,
  probeHostIsolationPosture,
  redactSecretsInBuffer,
  redactSecretsInText,
} from '../packages/super-teams/src/engine/core/src/process-isolation.mjs';
import { approveEnvRecipe } from '../packages/super-teams/src/engine/core/src/env-recipe.mjs';
import { ZERO_OID } from '../packages/super-teams/src/engine/core/src/git-worktree.mjs';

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
