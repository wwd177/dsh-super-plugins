import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { DshSuperTeamsRuntime } from '../packages/super-teams/src/runtime.mjs';
import { primaryToolSchemas, parseToolInput } from '../packages/super-teams/dist/tool-schemas.mjs';
import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore, ContextBudgetError } from '../packages/super-teams/src/engine/context.mjs';
import { createDshEngineRouter } from '../packages/super-teams/src/engine/dsh-http.mjs';
import { assessTaskTopology } from '../packages/super-teams/src/engine/core/src/topology-router.mjs';
import {
  normalizeTokenUsage,
  computePromptPrefixOverlap,
  computeCriticalPathMs,
  summarizeTeamTelemetry,
} from '../packages/super-teams/src/engine/core/src/telemetry.mjs';
import { buildRepoMap } from '../packages/super-teams/src/engine/core/src/repo-map.mjs';
import {
  computePlanFingerprint,
  computeReservedWaveMs,
  evaluateReplanGate,
  recordPlannerTurnMetrics,
} from '../packages/super-teams/src/engine/core/src/planner-guard.mjs';
import {
  createStallWatchdog,
  canAutoEscalateOnStall,
} from '../packages/super-teams/src/engine/core/src/stall-watchdog.mjs';
import { listActionCatalog } from '../packages/super-teams/src/engine/core/src/action-registry.mjs';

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

function createScriptedAdapter(handler) {
  let seq = 0;
  return {
    async connect() {},
    async close() {},
    status() { return { state: 'connected' }; },
    preflightSession() {},
    async models() {
      return [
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
            { reasoningEffort: 'medium', description: 'Balanced' },
            { reasoningEffort: 'high', description: 'Deep' },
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
      const res = await handler(task, { threadId, turnId, seq: id, hooks });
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
    id: 'session-root-v0230',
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
              usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 60 },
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
  return {
    rootAgent,
    ctx: { get: name => services[name] },
  };
}

async function waitUntil(pred, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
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

test('DSH v0.23.0 Phase 3A: Telemetry contracts, DAG critical path, null-safe usage & Engine team telemetry', async t => {
  const missing = normalizeTokenUsage(null);
  assert.equal(missing.known, false);
  assert.equal(missing.inputTokens, null);
  assert.equal(missing.cachedInputTokens, null);
  assert.equal(missing.cacheHitRate, null);

  assert.equal(computeCriticalPathMs([
    { id: 'A', dependsOn: [], durationMs: 100 },
    { id: 'B', dependsOn: [], durationMs: 250 },
    { id: 'C', dependsOn: ['A', 'B'], durationMs: 150 },
  ]), 400);

  const dataDir = makeTempDir('dsh-v0230-telem-');
  t.after(() => safeRm(dataDir));
  const contextStore = new ContextStore(path.join(dataDir, 'context'));
  const adapter = createScriptedAdapter(async (task, { hooks }) => {
    hooks.onEvent({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'working' } } });
    hooks.onEvent({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 120 } } });
    fs.writeFileSync(path.join(task.cwd, 'out.txt'), 'ok\n', 'utf8');
    return {
      status: 'completed',
      text: 'ok',
      usage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 120 },
    };
  });
  const engine = new Engine({ dataDir, adapter, contextStore, maxConcurrent: 2 });
  await engine.initialize();
  t.after(() => engine.close());

  const team = engine.createTeam({
    requestId: 'dsh-team-telem-1',
    name: 'DshTelemTeam',
    goal: 'Verify DSH telemetry',
    members: [
      { name: 'w1', role: 'worker', responsibility: 'Part 1' },
      { name: 'w2', role: 'worker', responsibility: 'Part 2' },
    ],
  });
  const t1 = engine.submit({ requestId: 'dsh-t1', teamId: team.id, memberId: team.members[0].id, title: 'W1', goal: 'Write out.txt', checks: [{ type: 'file_exists', path: 'out.txt' }] });
  const t2 = engine.submit({ requestId: 'dsh-t2', teamId: team.id, memberId: team.members[1].id, title: 'W2', goal: 'Write out.txt', dependsOn: [t1.id], checks: [{ type: 'file_exists', path: 'out.txt' }] });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(t1.id).state === 'checked', 10000, 't1 checked');
  await engine.accept(t1.id, { actor: 'test:lead', reason: 'ok' });
  await waitUntil(() => engine.get(t2.id).state === 'checked', 10000, 't2 checked');
  await engine.accept(t2.id, { actor: 'test:lead', reason: 'ok' });

  const taskSnap = engine.get(t1.id);
  assert.ok(taskSnap.phaseTimings && taskSnap.phaseTimings.verifyMs >= 0);
  assert.equal(taskSnap.normalizedUsage?.known, true);
  assert.equal(taskSnap.normalizedUsage?.cacheHitRate, 0.6);

  const telem = engine.getTeamTelemetry(team.id);
  assert.equal(telem.taskCount, 2);
  assert.ok(telem.eventLog.eventCount >= 4);
  assert.equal(telem.tokens.workers.cachedInputTokens, 600);
  assert.equal(telem.tokens.integrators.cachedInputTokens, 600);
  assert.equal(telem.tokens.allTasks.cachedInputTokens, 1200);
});

test('DSH v0.23.0 Phase 3A: buildRepoMap, Planner Guard, stable-first Prefix Cache & Watchdog fail-closed', async t => {
  const root = makeTempDir('dsh-v0230-core-');
  t.after(() => safeRm(root));
  const repoDir = path.join(root, 'repo');
  const outsideSecret = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_EXTERNAL_DATA\n', 'utf8');
  const files = {
    'package.json': JSON.stringify({ name: 'dsh-repo', main: 'src/index.mjs' }),
    'src/index.mjs': 'export const ok = true;\n',
    'packages/mod-a/index.mjs': 'export const a = 1;\n',
  };
  const baseCommit = initGitRepo(repoDir, files);
  try {
    fs.symlinkSync(outsideSecret, path.join(repoDir, 'leak-link.txt'));
  } catch {}

  const map = buildRepoMap({ repoPath: repoDir, baseCommit, maxBytes: 4096 });
  assert.ok(map.bytes <= 4096);
  assert.match(map.text, /packages\/mod-a/);
  assert.ok(!map.text.includes('TOP_SECRET_EXTERNAL_DATA'));

  const fp = computePlanFingerprint({ repoPath: repoDir, baseCommit, goal: 'Test' });
  const reserve = computeReservedWaveMs({ estimatedWaves: 2 });
  assert.equal(evaluateReplanGate({
    priorPlan: { tasks: [1] },
    planFingerprint: fp,
    newEvidenceHash: 'e2',
    priorEvidenceHash: 'e1',
    remainingWallMs: reserve - 1000,
    reservedWaveMs: reserve,
    plannerAttempts: 1,
  }).decision, 'stop');
  assert.equal(recordPlannerTurnMetrics([], { durationMs: 500 }).length, 1);

  const store = new ContextStore(path.join(root, 'ctx'));
  const rSrc = store.addSource({ text: 'RULE: ' + 'Shared constraint block. '.repeat(120), kind: 'ruling', critical: true });
  const shared = [{ id: 'team-shared', text: '\nTEAM\n' }];
  const l1 = store.buildPacket({ goal: 'Worker A', sourceIds: [rSrc.id], sharedPrefixSections: shared, prefixCacheMode: 'legacy', budgetBytes: 16384 });
  const l2 = store.buildPacket({ goal: 'Worker B', sourceIds: [rSrc.id], sharedPrefixSections: shared, prefixCacheMode: 'legacy', budgetBytes: 16384 });
  const s1 = store.buildPacket({ goal: 'Worker A', sourceIds: [rSrc.id], sharedPrefixSections: shared, prefixCacheMode: 'stable-first', budgetBytes: 16384 });
  const s2 = store.buildPacket({ goal: 'Worker B', sourceIds: [rSrc.id], sharedPrefixSections: shared, prefixCacheMode: 'stable-first', budgetBytes: 16384 });
  assert.ok(computePromptPrefixOverlap(s1.text, s2.text).commonPrefixBytes > computePromptPrefixOverlap(l1.text, l2.text).commonPrefixBytes + 2000);
  assert.throws(() => store.buildPacket({ goal: 'X', sourceIds: [rSrc.id], prefixCacheMode: 'stable-first', budgetBytes: 200 }), ContextBudgetError);

  assert.deepEqual(canAutoEscalateOnStall({ stopCertified: false }), { allowed: false, reason: 'STOP_NOT_CERTIFIED' });
  const wd = createStallWatchdog({ idleThresholdMs: 30, repeatErrorThreshold: 3, maxTokenBurnWithoutWrite: 400_000, startNowMs: 1000 });
  assert.equal(wd.check(1050).length, 1);

  // Real Engine watchdog observation-only E2E
  const engDir = path.join(root, 'eng');
  const engCtx = new ContextStore(path.join(engDir, 'context'));
  let runs = 0;
  const eng = new Engine({
    dataDir: engDir,
    contextStore: engCtx,
    adapter: createScriptedAdapter(async (task, { hooks }) => {
      runs++;
      for (let i = 0; i < 3; i++) hooks.onEvent({ method: 'item/completed', params: { item: { error: { message: 'timeout talking to db' } } } });
      hooks.onEvent({ method: 'thread/tokenUsage/updated', params: { tokenUsage: { inputTokens: 450_000, outputTokens: 10_000, totalTokens: 460_000 } } });
      fs.writeFileSync(path.join(task.cwd, 'ok.txt'), 'ok\n', 'utf8');
      return { status: 'completed', text: 'ok' };
    }),
  });
  await eng.initialize();
  t.after(() => eng.close());
  const sub = eng.submit({ requestId: 'dsh-wd', title: 'WD', goal: 'Test', maxRetries: 2, checks: [{ type: 'file_exists', path: 'ok.txt' }] });
  await waitUntil(() => eng.get(sub.id).state === 'checked', 10000, 'dsh wd checked');
  assert.equal(runs, 1);
  assert.ok(eng.get(sub.id).watchdogAlerts.some(a => a.kind === 'repeated_tool_error'));
  assert.ok(eng.get(sub.id).watchdogAlerts.some(a => a.kind === 'token_burn_no_write'));
});

test('DSH v0.23.0 Phase 3A: Calibrated Topology, 8 dist tool schemas, DshRuntime & HTTP telemetry + repo_map E2E', async t => {
  const calDag = assessTaskTopology({
    goal: 'Parallel modules',
    repoFileCount: 160,
    maxConcurrent: 3,
    tasks: [
      { key: 'a', writeScopes: ['1.js', '2.js', '3.js', '4.js'], dependsOn: [], contract: { exports: ['a'] } },
      { key: 'b', writeScopes: ['5.js', '6.js', '7.js'], dependsOn: [], contract: { exports: ['b'] } },
      { key: 'c', writeScopes: ['8.js', '9.js', '10.js'], dependsOn: [], contract: { exports: ['c'] } },
      { key: 'd', writeScopes: ['11.js'], dependsOn: ['a', 'b', 'c'], contract: { exports: ['d'] } },
    ],
    calibrationMode: 'calibrated',
  });
  assert.equal(calDag.recommendedMode, 'multi-worker-dag');
  assert.ok(listActionCatalog({ host: 'dsh' }).totalActions >= 42);
  assert.equal(primaryToolSchemas.length, 8);

  const parsedTelem = parseToolInput('engine_team', { action: 'telemetry', teamId: 't1', prefixCacheMode: 'stable-first', autoRepoMap: true });
  assert.equal(parsedTelem.action, 'telemetry');

  const rtDir = makeTempDir('dsh-v0230-rt-');
  t.after(() => safeRm(rtDir));
  const repoDir = makeTempDir('dsh-v0230-repo-');
  t.after(() => safeRm(repoDir));
  initGitRepo(repoDir, { 'package.json': '{"name":"dsh-e2e"}', 'src/app.mjs': 'export default 1;\n' });

  const host = createFakeDshHost({
    runner: async () => ({ text: 'ok' }),
  });
  const runtime = new DshSuperTeamsRuntime({ ctx: host.ctx, dataDir: rtDir });
  t.after(() => runtime.close());
  const execCtx = { agent: host.rootAgent };

  const created = await runtime.executeTool('engine_team', {
    action: 'create',
    requestId: 'dsh-rt-3a',
    name: 'Dsh3ATeam',
    goal: 'Test runtime telemetry & repoMap',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    prefixCacheMode: 'stable-first',
    autoRepoMap: true,
    members: [{ name: 'w1', role: 'worker', responsibility: 'Code' }],
  }, execCtx);
  assert.equal(created.prefixCacheMode, 'stable-first');
  assert.equal(created.autoRepoMap, true);

  const rtTelem = await runtime.executeTool('engine_team', { action: 'telemetry', teamId: created.id }, execCtx);
  assert.equal(rtTelem.prefixCacheMode, 'stable-first');
  assert.equal(rtTelem.autoRepoMap, true);

  const rtMap = await runtime.executeTool('engine_team', { action: 'repo_map', teamId: created.id }, execCtx);
  assert.equal(rtMap.available, true);
  assert.ok(rtMap.repoMap.bytes <= 4096);

  const httpRouter = createDshEngineRouter({ engine: runtime.engine, adapter: runtime.adapter, contextStore: runtime.contextStore });
  const srv = http.createServer(httpRouter.handler);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => { httpRouter.dispose(); await new Promise(r => srv.close(r)); });

  const httpTelem = await httpJson(baseUrl, `/api/teams/${created.id}/telemetry`, { token: httpRouter.token });
  assert.equal(httpTelem.status, 200);
  assert.equal(httpTelem.body.teamId, created.id);

  const httpMap = await httpJson(baseUrl, `/api/teams/${created.id}/repo-map?refresh=1`, { token: httpRouter.token });
  assert.equal(httpMap.status, 200);
  assert.equal(httpMap.body.available, true);
});

test('DSH v0.23.0 Phase 3A Astra P1/P2: listener isolation, unknown executionKind fail-closed, multi-attempt token ledger, git-tree repoMap & stable prefix scoping', async t => {
  assert.deepEqual(
    canAutoEscalateOnStall({ stopCertified: true, executionKind: 'unknown' }),
    { allowed: false, reason: 'UNKNOWN_EXECUTION_KIND_NO_AUTO_ESCALATE' },
  );

  const cycTelem = summarizeTeamTelemetry({
    tasks: [
      { id: 'c1', dependsOn: ['c2'], durationMs: 100 },
      { id: 'c2', dependsOn: ['c1'], durationMs: 100 },
    ],
  });
  assert.equal(cycTelem.criticalPathStatus.hasCycle, true);
  assert.equal(cycTelem.criticalPathStatus.valid, false);

  const root = makeTempDir('dsh-v0230-astra-');
  t.after(() => safeRm(root));
  const ctx = new ContextStore(path.join(root, 'ctx'));
  const ruling = ctx.addSource({ text: 'RULING_SHARED: ' + 'S'.repeat(600), kind: 'ruling', critical: true });
  const taskCrit = ctx.addSource({ text: 'TASK_CRITICAL_SECRET_CLAUSE_XYZ', kind: 'document', critical: true });
  const shared = [{ id: 'team-shared', text: '\nTEAM_SHARED_HEADER\n' }];
  const pktBase = ctx.buildPacket({ goal: 'Same Goal', sourceIds: [ruling.id], sharedPrefixSections: shared, prefixCacheMode: 'stable-first', budgetBytes: 16384 });
  const pktWithCritDoc = ctx.buildPacket({ goal: 'Same Goal', sourceIds: [ruling.id, taskCrit.id], sharedPrefixSections: shared, prefixCacheMode: 'stable-first', budgetBytes: 16384 });
  const goalMarkerBase = pktBase.text.indexOf('\nGOAL\n');
  assert.equal(pktBase.text.slice(0, goalMarkerBase), pktWithCritDoc.text.slice(0, pktWithCritDoc.text.indexOf('\nGOAL\n')));
  assert.ok(pktWithCritDoc.text.includes('TASK_CRITICAL_SECRET_CLAUSE_XYZ'));

  const repoDir = path.join(root, 'repo');
  const baseCommit = initGitRepo(repoDir, { 'package.json': '{"name":"p1"}', 'src/a.mjs': 'export const a = 1;\n' });
  assert.equal(buildRepoMap({ repoPath: repoDir, baseCommit, maxBytes: 4096 }).coverage.sourceMode, 'git-tree');
  assert.equal(buildRepoMap({ repoPath: repoDir, baseCommit: null, maxBytes: 4096 }).coverage.sourceMode, 'working-tree');

  const dataDir = path.join(root, 'eng');
  const engCtx = new ContextStore(path.join(dataDir, 'context'));
  let calls = 0;
  const adapter = createScriptedAdapter(async (task, { hooks }) => {
    calls++;
    for (let i = 0; i < 3; i++) hooks.onEvent({ method: 'item/completed', params: { item: { error: { message: 'err-x' } } } });
    if (calls === 1) {
      return {
        status: 'completed',
        text: 'attempt-1 fail check',
        usage: { inputTokens: 100_000, cachedInputTokens: 20_000, outputTokens: 500 },
      };
    }
    fs.writeFileSync(path.join(task.cwd, 'ok.txt'), 'ok\n', 'utf8');
    return {
      status: 'completed',
      text: 'attempt-2 ok',
      usage: { inputTokens: 50_000, cachedInputTokens: 40_000, outputTokens: 300 },
    };
  });
  const engine = new Engine({ dataDir, adapter, contextStore: engCtx, retryBaseDelayMs: 20 });
  await engine.initialize();
  t.after(() => engine.close());
  engine.on('watchdog-alert', () => { throw new Error('Synchronous listener failure must be isolated'); });

  const defaultTeam = engine.createTeam({
    requestId: 'dsh-default-omitted',
    name: 'DshDefaultOmitted',
    goal: 'Confirm defaults stay conservative',
    members: [{ name: 'w', role: 'worker', responsibility: 'Code' }],
  });
  assert.equal(engine.getTeamTelemetry(defaultTeam.id).prefixCacheMode, 'legacy');
  assert.equal(engine.getTeamTelemetry(defaultTeam.id).autoRepoMap, false);

  const sub = engine.submit({
    requestId: 'dsh-multi-att-1',
    teamId: defaultTeam.id,
    memberId: defaultTeam.members[0].id,
    title: 'DshMultiAttempt',
    goal: 'Fail once then pass',
    maxRetries: 1,
    retryOnVerificationFailure: true,
    checks: [{ type: 'file_exists', path: 'ok.txt' }],
  });
  await engine.teamControl(defaultTeam.id, 'resume');
  await waitUntil(() => engine.get(sub.id).state === 'checked', 15000, 'dsh retry task checked');
  assert.equal(calls, 2);
  assert.equal(engine.get(sub.id).attemptTelemetryLedger.length, 2);
  const teamTelem = engine.getTeamTelemetry(defaultTeam.id);
  assert.equal(teamTelem.tokens.allTasks.inputTokens, 150_000);
  assert.equal(teamTelem.tokens.allTasks.cachedInputTokens, 60_000);
  assert.equal(teamTelem.tokens.allTasks.knownCount, 2);
});
