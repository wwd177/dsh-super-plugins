import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

import { DshSuperTeamsRuntime } from '../packages/super-teams/src/runtime.mjs';
import { primaryToolSchemas, parseToolInput } from '../packages/super-teams/dist/tool-schemas.mjs';
import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore } from '../packages/super-teams/src/engine/context.mjs';
import { createDshEngineRouter } from '../packages/super-teams/src/engine/dsh-http.mjs';
import { normalizeEffortList, selectModelForAttempt, resolveTaskRole } from '../packages/super-teams/src/engine/core/src/model-routing.mjs';
import { verifySafeCheckpointRecord } from '../packages/super-teams/src/engine/core/src/attempt-fencing.mjs';
import {
  inspectNodeAccelerationEligibility,
  ensureNodeAncestorPool,
  verifyPoolIntegrity,
  prepareWorkspaceOverlayEnv,
  buildPolyglotCacheEnv,
} from '../packages/super-teams/src/engine/core/src/worktree-accel.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWritableRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return;
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try { fs.chmodSync(dirPath, 0o777); } catch {}
      for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
        makeWritableRecursive(path.join(dirPath, ent.name));
      }
    } else {
      try { fs.chmodSync(dirPath, 0o666); } catch {}
    }
  } catch {}
}

function safeRm(dir) {
  try {
    makeWritableRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {}
}

function initGitRepo(repoDir, files = { 'README.md': 'init\n' }) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function createScriptedAdapter(handler, modelsList = null) {
  let seq = 0;
  return {
    async connect() {},
    async close() {},
    status() { return { state: 'connected' }; },
    preflightSession() {},
    async models() {
      return modelsList ?? [
        {
          model: 'deepseek-flash',
          isDefault: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' },
            { reasoningEffort: 'medium', description: 'Balanced' },
          ],
        },
        {
          model: 'deepseek-reasoner',
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' },
            { reasoningEffort: 'medium', description: 'Balanced' },
            { reasoningEffort: 'high', description: 'Deep' },
            { reasoningEffort: 'xhigh', description: 'Extra' },
          ],
        },
      ];
    },
    authorizeThread() {},
    async start(task, hooks) {
      await hooks.beforeExecute();
      const id = ++seq;
      const threadId = `dsh-thread-${id}`;
      const turnId = `dsh-turn-${id}`;
      hooks.onIdentity({ threadId, turnId });
      const res = await handler(task, { threadId, turnId, seq: id });
      return {
        threadId,
        turnId,
        pid: res?.pid ?? null,
        pids: res?.pids ?? null,
        interrupt: res?.interrupt ?? (async () => {}),
        completion: res?.completion ?? Promise.resolve({ status: 'completed', ...(res || {}) }),
      };
    },
  };
}

function createFakeDshHost({ runner } = {}) {
  const childSessions = new Map();
  const rootSession = {
    header: { cwd: os.tmpdir(), origin: 'user' },
    snapshotEvents: () => [
      { type: 'model-selection/change', data: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' } },
      {
        type: 'subagent/model-selection-policy',
        data: {
          allowedModels: [
            { provider: 'deepseek-account', model: 'deepseek-reasoner' },
            { provider: 'deepseek-account', model: 'deepseek-flash' },
          ],
        },
      },
    ],
  };
  const rootAgent = {
    id: 'session-root-v0220',
    options: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    session: rootSession,
  };
  const agentsMap = new Map([[rootAgent.id, rootAgent]]);
  let seq = 0;
  const services = {
    agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
    workingDirectory: { get: session => session?.header?.cwd ?? os.tmpdir() },
    llm: {
      resolveModelInfo: async (_p, m) => ({
        reasoningEfforts: m.includes('flash') ? ['low', 'medium'] : ['low', 'medium', 'high', 'xhigh'],
        supportsReasoningEffort: true,
      }),
      resolveCallConfig: async cfg => cfg,
      completeText: async () => ({ text: '' }),
      listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-reasoner', 'deepseek-flash'] }],
    },
    subagents: {
      getProvider: name => (name === 'spawn' ? { name: 'spawn' } : undefined),
      rootOf: agent => (agent === rootAgent || agent?.root === rootAgent ? rootAgent : agent),
      resolveMaxDepth: () => 2,
      interrupt: () => {},
      startActivation: async spec => {
        const childId = `sub-${++seq}`;
        const childEvents = [{ type: 'tool/start', data: { name: 'str_replace_editor' } }];
        const childAgent = {
          id: childId,
          root: rootAgent,
          session: { header: { cwd: spec.cwd, origin: 'subagent' }, snapshotEvents: () => childEvents },
        };
        agentsMap.set(childId, childAgent);
        const resultPromise = (async () => {
          const out = await runner(spec);
          childEvents.push({
            type: 'message/assistant',
            data: {
              message: { role: 'assistant', content: [{ type: 'text', text: out?.text ?? 'done' }] },
              usage: { inputTokens: 80, outputTokens: 30, cachedInputTokens: 5 },
            },
          });
          childSessions.set(childId, [...childEvents, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]);
          return { stopReason: 'completed', output: [{ type: 'text', text: out?.text ?? 'done' }] };
        })();
        return {
          childId,
          messageId: `msg-${randomUUID()}`,
          name: `subagent-${seq}`,
          result: resultPromise,
          dispose: async () => { agentsMap.delete(childId); },
        };
      },
    },
    sessionQuery: {
      observeSession: async id => ({
        events: childSessions.get(id) ?? [],
        async [Symbol.asyncDispose]() {},
      }),
    },
  };
  return { rootAgent, ctx: { get: name => services[name], ...services } };
}

async function waitUntil(pred, timeoutMs = 15000, label = 'condition', diag = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  const extra = diag ? ` (${JSON.stringify(diag())})` : '';
  throw new Error(`Timed out waiting for ${label}${extra}`);
}

function httpJson(baseUrl, reqPath, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const data = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request(url, {
      method,
      headers: {
        ...(token ? { 'x-engine-token': token } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (data) req.end(data);
    else req.end();
  });
}

test('DSH v0.22.0 Phase 2 P0: attempt generation fencing, abandoned guard, accept preimage/digest checks & local publish crash/drift replay', async t => {
  const dataDir = makeTempDir('dsh-v0220-fence-');
  const repoDir = makeTempDir('dsh-v0220-repo-');
  t.after(() => { safeRm(dataDir); safeRm(repoDir); });

  initGitRepo(repoDir, { 'README.md': 'base\n' });
  const contextStore = new ContextStore(path.join(dataDir, 'context'));
  let releaseAbandon = null;
  const adapter = createScriptedAdapter(async task => {
    if (task.title === 'AbandonTarget') {
      return { completion: new Promise(r => { releaseAbandon = r; }) };
    }
    fs.mkdirSync(path.join(task.cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(task.cwd, 'src', 'feature.mjs'), 'export const feature = "dsh-ok";\n', 'utf8');
    return { status: 'completed', text: 'dsh done' };
  });

  const engine = new Engine({ dataDir, adapter, contextStore, maxConcurrent: 2, retryBaseDelayMs: 40 });
  await engine.initialize();
  t.after(() => engine.close());

  const isoTeam = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Fence Team',
    goal: 'Test generation fencing & abandon',
    budget: { maxTaskDurationMs: 120 },
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });

  const t1 = engine.submit({
    requestId: randomUUID(),
    teamId: isoTeam.id,
    memberId: isoTeam.members[0].id,
    title: 'FeatureTask',
    goal: 'Check gen 1 vs 2',
    writeScopes: ['src/'],
    checks: [{ type: 'file_exists', path: 'src/feature.mjs' }],
  });
  await engine.teamControl(isoTeam.id, 'resume');
  await waitUntil(() => engine.get(t1.id).state === 'checked', 10000, 'DSH gen1 checked');
  const g1 = structuredClone(engine.get(t1.id));
  assert.equal(g1.attemptGeneration, 1);
  assert.ok(g1.attemptPreimageHash);
  assert.ok(g1.artifactDigest);

  await assert.rejects(
    () => engine.accept(t1.id, { expectedRevision: g1.revision, expectedAttemptGeneration: 99, actor: 'dsh', reason: 'stale' }),
    err => err.code === 'STALE_ATTEMPT_GENERATION',
  );
  await assert.rejects(
    () => engine.accept(t1.id, { expectedRevision: g1.revision, expectedPreimageHash: 'f'.repeat(64), actor: 'dsh', reason: 'bad preimage' }),
    err => err.code === 'ACCEPTANCE_PREIMAGE_MISMATCH',
  );
  await assert.rejects(
    () => engine.accept(t1.id, { expectedRevision: g1.revision, expectedArtifactDigest: '0'.repeat(64), actor: 'dsh', reason: 'bad digest' }),
    err => err.code === 'ARTIFACT_DIGEST_MISMATCH',
  );

  engine.rework(t1.id, { expectedRevision: g1.revision, feedback: 'Rework to gen 2', actor: 'lead' });
  await waitUntil(() => engine.get(t1.id).state === 'checked' && engine.get(t1.id).attemptGeneration === 2, 10000, 'DSH gen2 checked');
  const g2Before = engine.get(t1.id);
  await engine._finish({ ...g1, executionUnresolved: true, state: 'running' }, { status: 'completed', text: 'STALE_DSH' });
  assert.equal(engine.get(t1.id).attemptGeneration, 2);
  assert.equal(engine.get(t1.id).resultSha256, g2Before.resultSha256);
  assert.ok(engine.events(t1.id, { after: 0, limit: 100 }).items.some(ev => ev.type === 'stale-attempt-rejected'));

  // Abandonment preserves state='abandoned' when late completion arrives
  const tAb = engine.submit({
    requestId: randomUUID(),
    teamId: isoTeam.id,
    memberId: isoTeam.members[0].id,
    title: 'AbandonTarget',
    goal: 'Hang until unknown and abandon',
    writeScopes: ['src/'],
  });
  await waitUntil(() => engine.get(tAb.id).state === 'unknown' && engine.get(tAb.id).executionUnresolved === true, 10000, 'DSH tAb unknown');
  engine.abandon(tAb.id, { expectedRevision: engine.get(tAb.id).revision, reason: 'Drop', evidence: 'timeout', actor: 'dsh:lead' });
  await engine._finish({ ...engine.get(tAb.id) }, { status: 'completed', text: 'LATE_DSH_ABANDON' });
  const abAfter = engine.get(tAb.id);
  assert.equal(abAfter.state, 'abandoned');
  assert.equal(abAfter.completionStatus, 'completed');
  assert.equal(abAfter.artifactDigest, null);
  if (releaseAbandon) releaseAbandon({ status: 'completed', text: '' });

  // Git worktree candidate fencingHash + crash reconcile + idempotent replay + drift
  const wtTeam = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Git Team',
    goal: 'Candidate fencing',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });
  const wtTask = engine.submit({
    requestId: randomUUID(),
    teamId: wtTeam.id,
    memberId: wtTeam.members[0].id,
    title: 'WTTask',
    goal: 'Create feature',
    writeScopes: ['src/'],
    checks: [{ type: 'file_exists', path: 'src/feature.mjs' }],
  });
  await engine.teamControl(wtTeam.id, 'resume');
  await waitUntil(() => engine.get(wtTask.id).state === 'checked', 10000, 'wtTask checked');
  const chk = engine.get(wtTask.id);
  await engine.accept(wtTask.id, {
    expectedRevision: chk.revision,
    expectedAttemptId: chk.attemptId,
    expectedAttemptGeneration: chk.attemptGeneration,
    expectedPreimageHash: chk.attemptPreimageHash,
    expectedArtifactDigest: chk.artifactDigest,
    actor: 'dsh:lead',
    reason: 'Fenced accept',
  });
  const { candidate: cand } = await engine.createCandidate(wtTeam.id, {});
  assert.ok(cand.fencingHash && cand.fencingHash.length === 64);

  const branchName = 'dsh-release-branch';
  const app = engine.approveCandidate(wtTeam.id, { candidateId: cand.id, purpose: 'local_publish', branchName, expectedOldOid: '0'.repeat(40), actor: 'dsh:maintainer' });
  await assert.rejects(
    () => engine.publishCandidateLocal(wtTeam.id, { candidateId: cand.id, approvalId: app.id, branchName, expectedOldOid: '0'.repeat(40), expectedFencingHash: 'b'.repeat(64) }),
    err => err.code === 'CANDIDATE_FENCING_STALE',
  );
  await assert.rejects(
    () => engine.publishCandidateLocal(wtTeam.id, { candidateId: cand.id, approvalId: app.id, branchName, expectedOldOid: '0'.repeat(40), expectedFencingHash: cand.fencingHash, _testCrashAfterGitUpdateRef: true }),
    /Simulated crash/,
  );
  const rec = await engine.reconcilePublishIntents(wtTeam.id);
  assert.equal(rec.results[0].outcome, 'confirmed_recovered');
  const rep = await engine.publishCandidateLocal(wtTeam.id, { candidateId: cand.id, approvalId: app.id, branchName, expectedOldOid: '0'.repeat(40), expectedFencingHash: cand.fencingHash });
  assert.equal(rep.idempotentReplay, true);

  const driftClone = makeTempDir('dsh-v0220-drift-');
  t.after(() => safeRm(driftClone));
  execFileSync('git', ['clone', repoDir, driftClone], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'drift@example.com'], { cwd: driftClone, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Drift'], { cwd: driftClone, stdio: 'ignore' });
  execFileSync('git', ['fetch', 'origin', `${rep.ref}:refs/heads/drift-local`], { cwd: driftClone, stdio: 'ignore' });
  execFileSync('git', ['checkout', 'drift-local'], { cwd: driftClone, stdio: 'ignore' });
  fs.writeFileSync(path.join(driftClone, 'DRIFT.txt'), 'external drift\n', 'utf8');
  execFileSync('git', ['add', 'DRIFT.txt'], { cwd: driftClone, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'drift'], { cwd: driftClone, stdio: 'ignore' });
  execFileSync('git', ['push', 'origin', `HEAD:${rep.ref}`], { cwd: driftClone, stdio: 'ignore' });
  const app2 = engine.approveCandidate(wtTeam.id, { candidateId: cand.id, purpose: 'local_publish', branchName, expectedOldOid: cand.commitOid, actor: 'dsh:maintainer' });
  await assert.rejects(
    () => engine.publishCandidateLocal(wtTeam.id, { candidateId: cand.id, approvalId: app2.id, branchName, expectedOldOid: cand.commitOid, expectedFencingHash: cand.fencingHash }),
    err => /EXTERNAL_DRIFT|stale|failed|ref/i.test(`${err.code ?? ''} ${err.message}`),
  );
});

test('DSH v0.22.0 Phase 2 P0/P1: fail-closed retry, redacted <=1500B digest, safe checkpoint & tiered escalation cap', async t => {
  const dataDir = makeTempDir('dsh-v0220-route-');
  const repoDir = makeTempDir('dsh-v0220-retry-repo-');
  t.after(() => { safeRm(dataDir); safeRm(repoDir); });

  initGitRepo(repoDir, { 'src/base.txt': 'v0\n' });
  assert.deepEqual(normalizeEffortList([{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }]), ['low', 'xhigh']);

  const prompts = [];
  const adapter = createScriptedAdapter(async task => {
    prompts.push({ title: task.title, gen: task.attemptGeneration, prompt: task.prompt, appliedCheckpointId: task.appliedCheckpointId });
    if (task.title === 'SafeCp') {
      const file = path.join(task.cwd, 'src', 'app.mjs');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if ((task.attemptGeneration ?? 1) === 1) {
        fs.writeFileSync(file, 'export const partial = 1;\n', 'utf8');
        return { status: 'completed', text: 'partial' };
      }
      const prev = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, `${prev}export const ready = true;\n`, 'utf8');
      return { status: 'completed', text: 'fixed' };
    }
    if (task.title === 'OutScope') {
      fs.mkdirSync(path.join(task.cwd, 'bad'), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, 'bad', 'evil.txt'), 'nope\n', 'utf8');
      return { status: 'completed', text: 'oops' };
    }
    if (task.title === 'Conc1' || task.title === 'Conc2') {
      const sub = path.join(task.cwd, 'src', task.title === 'Conc1' ? 'c1' : 'c2');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'out.txt'), (task.attemptGeneration ?? 1) === 1 ? 'v1\n' : 'v2\n', 'utf8');
      return { status: 'completed', text: 'gen' };
    }
    return { status: 'interrupted', text: '' };
  });

  const engine = new Engine({ dataDir, adapter, contextStore: new ContextStore(path.join(dataDir, 'context')), maxConcurrent: 4, retryBaseDelayMs: 30 });
  await engine.initialize();
  t.after(() => engine.close());

  const policy = {
    strategy: 'tiered',
    escalateOnFailureCount: 1,
    maxEscalations: 2,
    tiers: {
      worker: { model: 'deepseek-flash', effort: 'low' },
      escalation: { model: 'deepseek-reasoner', effort: 'xhigh' },
    },
  };
  const wtTeam = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Checkpoint Escalation',
    goal: 'Verify digest, checkpoint, and escalation',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    checkpointResume: true,
    retryOnVerificationFailure: true,
    modelPolicy: policy,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });

  const cpTask = engine.submit({
    requestId: randomUUID(),
    teamId: wtTeam.id,
    memberId: wtTeam.members[0].id,
    title: 'SafeCp',
    goal: 'Check digest & escalation',
    writeScopes: ['src/'],
    maxRetries: 1,
    checks: [{
      type: 'node_test',
      path: 'src/app.mjs',
      testScript: 'const fs=require("node:fs");if(!fs.readFileSync(process.argv[1],"utf8").includes("ready = true")){console.error("AssertionError: token=sk-live-abc1234567890abcdef "' + '+' + '"X".repeat(2600));process.exit(1);}',
    }],
  });
  const scopeTask = engine.submit({
    requestId: randomUUID(),
    teamId: wtTeam.id,
    memberId: wtTeam.members[0].id,
    title: 'OutScope',
    goal: 'No retry on scope violation',
    writeScopes: ['src/'],
    maxRetries: 2,
    checks: [{ type: 'file_exists', path: 'src/missing.txt' }],
  });
  const intTask = engine.submit({
    requestId: randomUUID(),
    teamId: wtTeam.id,
    memberId: wtTeam.members[0].id,
    title: 'InterruptTask',
    goal: 'No escalation on interrupt',
    writeScopes: ['src/'],
    maxRetries: 2,
  });

  await engine.teamControl(wtTeam.id, 'resume');
  await waitUntil(() => engine.get(cpTask.id).state === 'checked', 15000, 'DSH SafeCp checked');
  await waitUntil(() => engine.get(scopeTask.id).state === 'failed', 10000, 'DSH OutScope failed');
  await waitUntil(() => engine.get(intTask.id).state === 'unknown', 10000, 'DSH InterruptTask unknown');

  const cpDone = engine.get(cpTask.id);
  assert.equal(cpDone.attemptGeneration, 2);
  assert.equal(cpDone.escalationCount, 1);
  assert.equal(cpDone.model, 'deepseek-reasoner');
  assert.equal(cpDone.effort, 'xhigh');
  assert.equal(verifySafeCheckpointRecord(cpDone.lastSafeCheckpoint, {
    taskId: cpTask.id,
    baseCommit: cpDone.lastSafeCheckpoint.baseCommit,
    writeScopes: ['src/'],
  }).valid, true);

  const p2 = prompts.find(p => p.title === 'SafeCp' && p.gen === 2);
  assert.ok(p2.appliedCheckpointId);
  assert.ok(!p2.prompt.includes('sk-live-abc1234567890abcdef'));
  const mDigest = /PRIOR ATTEMPT FAILURE DIGEST\nFix these failing checks cleanly before finishing:\n([\s\S]*?)\nEND PRIOR ATTEMPT FAILURE DIGEST/.exec(p2.prompt);
  assert.ok(mDigest && Buffer.byteLength(mDigest[1], 'utf8') <= 1500);

  assert.equal(engine.get(scopeTask.id).retryCount ?? 0, 0);
  assert.equal(engine.get(scopeTask.id).lastFailureCategory, 'write_scope_violation');
  assert.equal(engine.get(intTask.id).escalatableFailureCount, 0);
  assert.equal(engine.get(intTask.id).lastFailureCategory, 'interrupted');

  // Concurrent escalation cap maxTeamEscalations=1
  const capTeam = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Escalation Cap',
    goal: 'Cap concurrent escalations',
    modelPolicy: policy,
    budget: { maxTeamEscalations: 1 },
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });
  const c1 = engine.submit({ requestId: randomUUID(), teamId: capTeam.id, memberId: capTeam.members[0].id, title: 'Conc1', goal: '1', writeScopes: ['src/c1/'], checks: [{ type: 'file_contains', path: 'src/c1/out.txt', value: 'v2' }] });
  const c2 = engine.submit({ requestId: randomUUID(), teamId: capTeam.id, memberId: capTeam.members[0].id, title: 'Conc2', goal: '2', writeScopes: ['src/c2/'], checks: [{ type: 'file_contains', path: 'src/c2/out.txt', value: 'v2' }] });
  await engine.teamControl(capTeam.id, 'resume');
  await waitUntil(() => engine.get(c1.id).state === 'failed' && engine.get(c2.id).state === 'failed', 10000, 'Conc1+Conc2 failed gen1');
  await engine.teamControl(capTeam.id, 'pause');
  engine.rework(c1.id, { expectedRevision: engine.get(c1.id).revision, feedback: 'fix c1', actor: 'lead' });
  engine.rework(c2.id, { expectedRevision: engine.get(c2.id).revision, feedback: 'fix c2', actor: 'lead' });
  await engine.teamControl(capTeam.id, 'resume');
  await waitUntil(() => engine.get(c1.id).state === 'checked' && engine.get(c2.id).state === 'checked', 10000, 'Conc1+Conc2 checked gen2');

  assert.equal(engine.getTeamBudget(capTeam.id).escalationsUsed, 1);
  assert.equal((engine.get(c1.id).escalationCount ?? 0) + (engine.get(c2.id).escalationCount ?? 0), 1);
  assert.throws(
    () => engine.budgetGuard.reserveAttempt(capTeam.id, randomUUID(), { taskId: c1.id, isEscalation: true }),
    err => err.code === 'BUDGET_EXCEEDED_ESCALATIONS',
  );
  assert.equal(resolveTaskRole({ dependsOn: ['x'] }, null), 'integrator');
});

test('DSH v0.22.0 Phase 2 P2: zero-link ancestor pool (ESM+CJS+CLI), security guards & DSH 8-tool schema/runtime parity', async t => {
  const dataDir = makeTempDir('dsh-v0220-acc-');
  const repoDir = makeTempDir('dsh-v0220-mono-');
  t.after(() => { safeRm(dataDir); safeRm(repoDir); });

  const testScript = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { esmGreet } from 'shared-esm';",
    "import { createRequire } from 'node:module';",
    "import { execFileSync } from 'node:child_process';",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "test('dsh zero-link pool ESM+CJS+CLI+exports', async () => {",
    "  const req = createRequire(import.meta.url);",
    "  assert.equal(esmGreet(), 'hi-esm');",
    "  assert.equal(req('shared-cjs').greet(), 'hi-cjs');",
    "  assert.equal(req('dep-pkg').tag, 'pooled-dep');",
    "  const cliCmd = process.platform === 'win32' ? 'ws-greet.cmd' : 'ws-greet';",
    "  assert.equal(execFileSync(cliCmd, [], { encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true }).trim(), 'cli-ok');",
    "  await assert.rejects(() => import('shared-esm/internal.mjs'), err => err?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');",
    "  assert.equal(fs.existsSync(path.join(process.cwd(), 'node_modules')), false);",
    "});",
  ].join('\n');

  initGitRepo(repoDir, {
    'package.json': JSON.stringify({ name: 'mono-root', private: true, workspaces: ['packages/*'] }, null, 2),
    'package-lock.json': JSON.stringify({ name: 'mono-root', lockfileVersion: 3, packages: {} }, null, 2),
    'packages/shared-esm/package.json': JSON.stringify({ name: 'shared-esm', type: 'module', exports: { '.': './index.mjs' } }, null, 2),
    'packages/shared-esm/index.mjs': "export const esmGreet = () => 'hi-esm';\n",
    'packages/shared-esm/internal.mjs': "export const hidden = true;\n",
    'packages/shared-cjs/package.json': JSON.stringify({ name: 'shared-cjs', main: './index.cjs', bin: { 'ws-greet': './cli.cjs' } }, null, 2),
    'packages/shared-cjs/index.cjs': "module.exports = { greet: () => 'hi-cjs' };\n",
    'packages/shared-cjs/cli.cjs': "console.log('cli-ok');\n",
    'test/verify-accel.test.mjs': testScript,
  });

  const elig = inspectNodeAccelerationEligibility(repoDir);
  assert.equal(elig.supported, true);

  const engine = new Engine({
    dataDir,
    adapter: createScriptedAdapter(async task => {
      const idx = task.title === 'W1' ? 'a' : 'b';
      fs.mkdirSync(path.join(task.cwd, 'src', idx), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, 'src', idx, 'out.txt'), 'ok\n', 'utf8');
      assert.equal(fs.existsSync(path.join(task.cwd, 'node_modules')), false);
      return { status: 'completed', text: 'ok' };
    }),
    contextStore: new ContextStore(path.join(dataDir, 'context')),
    maxConcurrent: 2,
  });
  await engine.initialize();
  t.after(() => engine.close());

  const prov = await engine.provisionNodePool({
    repoPath: repoDir,
    populatePoolFn: async nmDir => {
      fs.mkdirSync(path.join(nmDir, 'dep-pkg'), { recursive: true });
      fs.writeFileSync(path.join(nmDir, 'dep-pkg', 'package.json'), JSON.stringify({ name: 'dep-pkg', main: './index.js' }), 'utf8');
      fs.writeFileSync(path.join(nmDir, 'dep-pkg', 'index.js'), "module.exports = { tag: 'pooled-dep' };\n", 'utf8');
    },
  });
  assert.ok(prov.poolDir && prov.poolHash);

  const team = engine.createTeam({
    requestId: randomUUID(),
    name: 'DSH Mono Accel',
    goal: 'Concurrent accelerated worktrees',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    worktreeAcceleration: { enabled: true, ecosystems: ['node'] },
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });
  const w1 = engine.submit({ requestId: randomUUID(), teamId: team.id, memberId: team.members[0].id, title: 'W1', goal: 'A', writeScopes: ['src/a/'], checks: [{ type: 'file_exists', path: 'src/a/out.txt' }, { type: 'command_test', command: 'node', args: ['--test', 'test/verify-accel.test.mjs'] }] });
  const w2 = engine.submit({ requestId: randomUUID(), teamId: team.id, memberId: team.members[0].id, title: 'W2', goal: 'B', writeScopes: ['src/b/'], checks: [{ type: 'file_exists', path: 'src/b/out.txt' }, { type: 'command_test', command: 'node', args: ['--test', 'test/verify-accel.test.mjs'] }] });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(w1.id).state === 'checked' && engine.get(w2.id).state === 'checked', 20000, 'DSH W1+W2 checked');
  assert.equal(engine.get(w1.id).accelerationStatus.mode, 'ancestor-pool');
  assert.equal(engine.get(w2.id).accelerationStatus.mode, 'ancestor-pool');

  // Escape & Tamper & Collision & PnP & Cargo guards
  const escRoot = makeTempDir('dsh-v0220-esc-');
  t.after(() => safeRm(escRoot));
  fs.mkdirSync(path.join(escRoot, 'node_modules', 'rogue-pkg'), { recursive: true });
  fs.writeFileSync(path.join(escRoot, 'node_modules', 'rogue-pkg', 'index.js'), 'module.exports = 1;', 'utf8');
  const nestedPool = path.join(escRoot, 'pools', 'n-test');
  fs.mkdirSync(path.join(nestedPool, 'node_modules'), { recursive: true });
  const nestedTarget = path.join(nestedPool, 'w-1111');
  fs.mkdirSync(nestedTarget, { recursive: true });
  const ov = prepareWorkspaceOverlayEnv({ poolDir: nestedPool, targetRootDir: nestedTarget, overlayDir: path.join(nestedPool, 'e-1111'), workspaces: [] });
  const escRun = spawnSync(process.execPath, ['-e', "require('rogue-pkg')"], { cwd: nestedTarget, env: { ...process.env, ...ov.extraEnv }, encoding: 'utf8', windowsHide: true });
  assert.notEqual(escRun.status, 0);
  assert.match(escRun.stderr, /ANCESTOR_POOL_ESCAPE_BLOCKED/);

  const tf = path.join(prov.poolDir, 'node_modules', 'dep-pkg', 'index.js');
  fs.chmodSync(tf, 0o666);
  fs.writeFileSync(tf, 'module.exports = { tag: "tampered" };\n', 'utf8');
  assert.throws(() => verifyPoolIntegrity(prov.poolDir, prov.poolHash), err => err.code === 'POOL_TAMPERED');

  const col = await ensureNodeAncestorPool({
    dataDir,
    repoPath: repoDir,
    poolKeyInfo: { ...elig.poolKey, poolHash: 'f'.repeat(64), poolKeyPrefix: elig.poolKey.poolKeyPrefix },
    workspaces: elig.workspaces,
    populatePoolFn: async nmDir => { fs.writeFileSync(path.join(nmDir, 'c.txt'), '1', 'utf8'); },
  });
  assert.equal(col.slotName, `n-${elig.poolKey.poolKeyPrefix}-2`);

  fs.writeFileSync(path.join(repoDir, '.pnp.cjs'), '// pnp', 'utf8');
  assert.equal(inspectNodeAccelerationEligibility(repoDir).accelerationUnsupportedReason, 'YARN_PNP_UNSUPPORTED');

  const cargoHome = path.join(dataDir, 'cache-pools', 'cargo-home');
  fs.mkdirSync(cargoHome, { recursive: true });
  fs.writeFileSync(path.join(cargoHome, 'credentials.toml'), 'token="x"\n', 'utf8');
  assert.throws(() => buildPolyglotCacheEnv({ dataDir, attemptShortId: 'w-rs', ecosystems: ['rust'] }), err => err.code === 'CREDENTIAL_FILE_IN_CACHE');

  // DSH primaryToolSchemas exact 8 tools & strict parseToolInput
  assert.equal(primaryToolSchemas.length, 8);
  assert.deepEqual(
    primaryToolSchemas.map(s => s.name),
    ['engine_workspace', 'engine_team', 'engine_submit', 'engine_overview', 'engine_control', 'engine_source', 'engine_evidence', 'teams_engine'],
  );
  assert.doesNotThrow(() => parseToolInput('engine_team', {
    action: 'create',
    requestId: 'r-1',
    name: 'T',
    goal: 'G',
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    modelPolicy: { strategy: 'tiered' },
    checkpointResume: true,
    retryOnVerificationFailure: true,
    worktreeAcceleration: { enabled: true, ecosystems: ['node'] },
    budget: { maxTeamEscalations: 2 },
  }));
  assert.doesNotThrow(() => parseToolInput('engine_control', {
    taskId: 't-1',
    action: 'accept',
    expectedRevision: 1,
    expectedAttemptId: 'a-1',
    expectedAttemptGeneration: 1,
    expectedPreimageHash: 'p'.repeat(64),
    expectedArtifactDigest: 'd'.repeat(64),
    reason: 'ok',
  }));

  // DshSuperTeamsRuntime + HTTP router roundtrip
  const rtDir = makeTempDir('dsh-v0220-rt-');
  t.after(() => safeRm(rtDir));
  const host = createFakeDshHost({
    runner: async spec => {
      fs.writeFileSync(path.join(spec.cwd, 'ok.txt'), 'dsh-rt-ok\n', 'utf8');
      return { text: 'rt done' };
    },
  });
  const runtime = new DshSuperTeamsRuntime({ ctx: host.ctx, dataDir: rtDir });
  t.after(() => runtime.close());
  const execCtx = { agent: host.rootAgent };
  const sub = await runtime.executeTool('engine_submit', {
    requestId: 'rt-sub-1',
    title: 'RuntimeAcceptFence',
    goal: 'Create ok.txt',
    writeScopes: ['ok.txt'],
    checks: [{ type: 'file_exists', path: 'ok.txt' }],
    executionRole: 'worker',
    retryOnVerificationFailure: true,
  }, execCtx);
  await waitUntil(() => runtime.engine.get(sub.taskId).state === 'checked', 10000, 'runtime task checked');
  const snap = runtime.engine.get(sub.taskId);
  await assert.rejects(
    () => runtime.executeTool('engine_control', {
      taskId: sub.taskId,
      action: 'accept',
      expectedRevision: snap.revision,
      expectedArtifactDigest: 'f'.repeat(64),
      reason: 'bad digest',
    }, execCtx),
    err => /ARTIFACT_DIGEST_MISMATCH|Artifact digest mismatch/.test(err.message),
  );
  const accRes = await runtime.executeTool('engine_control', {
    taskId: sub.taskId,
    action: 'accept',
    expectedRevision: snap.revision,
    expectedAttemptId: snap.attemptId,
    expectedAttemptGeneration: snap.attemptGeneration,
    expectedPreimageHash: snap.attemptPreimageHash,
    expectedArtifactDigest: snap.artifactDigest,
    reason: 'exact runtime accept',
  }, execCtx);
  assert.equal(accRes.state, 'accepted');
  assert.equal(accRes.artifactDigest, snap.artifactDigest);

  // HTTP /api/tasks/:id/accept forwards fencing fields
  const httpRouter = createDshEngineRouter({ engine: runtime.engine, adapter: runtime.adapter, contextStore: runtime.contextStore });
  const srv = http.createServer(httpRouter.handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => { httpRouter.dispose(); await new Promise(r => srv.close(r)); });

  const sub2 = await runtime.executeTool('engine_submit', {
    requestId: 'rt-sub-2',
    title: 'HttpAcceptFence',
    goal: 'Create ok.txt',
    writeScopes: ['ok.txt'],
    checks: [{ type: 'file_exists', path: 'ok.txt' }],
  }, execCtx);
  await waitUntil(() => runtime.engine.get(sub2.taskId).state === 'checked', 10000, 'runtime task2 checked');
  const snap2 = runtime.engine.get(sub2.taskId);
  const badHttp = await httpJson(baseUrl, `/api/tasks/${sub2.taskId}/accept`, {
    method: 'POST',
    token: httpRouter.token,
    body: { expectedRevision: snap2.revision, expectedAttemptGeneration: 77, reason: 'stale' },
  });
  assert.equal(badHttp.status, 400);
  const okHttp = await httpJson(baseUrl, `/api/tasks/${sub2.taskId}/accept`, {
    method: 'POST',
    token: httpRouter.token,
    body: {
      expectedRevision: snap2.revision,
      expectedAttemptId: snap2.attemptId,
      expectedAttemptGeneration: snap2.attemptGeneration,
      expectedPreimageHash: snap2.attemptPreimageHash,
      expectedArtifactDigest: snap2.artifactDigest,
      reason: 'dsh http ok',
    },
  });
  assert.equal(okHttp.status, 200);
  assert.equal(okHttp.body.state, 'accepted');
});
