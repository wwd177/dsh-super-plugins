import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore } from '../packages/super-teams/src/engine/context.mjs';
import { DshAdapter } from '../packages/super-teams/src/engine/dsh-adapter.mjs';
import { createDshEngineRouter } from '../packages/super-teams/src/engine/dsh-http.mjs';
import { DshSuperTeamsRuntime } from '../packages/super-teams/src/runtime.mjs';
import { parseToolInput } from '../packages/super-teams/dist/tool-schemas.mjs';
import { extractRequirementSegments, buildCriteriaDraft, evaluateGoalCriteria } from '../packages/super-teams/src/engine/core/src/goal-criteria.mjs';
import { buildRepoMap } from '../packages/super-teams/src/engine/core/src/repo-map.mjs';
import { normalizeTokenUsage, summarizeTeamTelemetry } from '../packages/super-teams/src/engine/core/src/telemetry.mjs';
import { pinCandidateRef, deleteCandidatePinRef, runTeamMerge } from '../packages/super-teams/src/engine/core/src/git-worktree.mjs';
import { parseCriteriaLines } from '../packages/super-teams/public/delivery-panel-shared.js';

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

function git(cwd, args, input = undefined) {
  const res = spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function initGitRepo(repoDir, files = { 'README.md': '# DSH Audit\n' }) {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '--no-gpg-sign', '-m', 'init']);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

async function waitUntil(pred, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createScriptedAdapter(handler) {
  let seq = 0;
  return {
    async connect() {},
    async close() {},
    status() { return { state: 'connected' }; },
    async models() {
      return [{ model: 'deepseek-reasoner', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }];
    },
    preflightSession() { return { ready: true, rootId: 'chat-default' }; },
    rememberSession() {},
    async start(task, hooks) {
      await hooks.beforeExecute();
      const id = ++seq;
      const threadId = `th-${id}`;
      const turnId = `tu-${id}`;
      await hooks.onIdentity({ threadId, turnId });
      const res = await handler(task, { threadId, turnId, seq: id, hooks });
      return {
        threadId,
        turnId,
        interrupt: res?.interrupt ?? (async () => {}),
        completion: res?.completion ?? Promise.resolve({ status: 'completed', text: 'ok', ...(res || {}) }),
      };
    },
  };
}

test('DSH v0.23.1 #1, #2, #3, #4, #6, #7: delivery concurrency, UI criteria binding, numeric segments, disposition check & replay receipt', async t => {
  const root = makeTempDir('dsh-v0231-deliv-');
  t.after(() => safeRm(root));
  const dataDir = path.join(root, 'data');
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir);

  const adapter = createScriptedAdapter(async task => {
    if (task.title === 'Task A') {
      fs.writeFileSync(path.join(task.cwd, 'a.txt'), 'dsh-ready\n', 'utf8');
    } else {
      fs.writeFileSync(path.join(task.cwd, 'b.txt'), 'dsh-b-ready\n', 'utf8');
    }
    return { status: 'completed', text: 'done' };
  });
  const engine = new Engine({ dataDir, contextStore: new ContextStore(path.join(dataDir, 'context')), adapter });
  await engine.initialize();
  t.after(() => engine.close());

  const team = engine.createTeam({
    requestId: 'dsh-bug1-team',
    name: 'DSH Concurrent Delivery',
    goal: '30 秒后提醒。60 秒后提醒。',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });
  const tA = engine.submit({
    requestId: 'dsh-bug1-a',
    teamId: team.id,
    memberId: team.members[0].id,
    title: 'Task A',
    goal: 'Write a.txt',
    writeScopes: ['a.txt'],
    checks: [{ type: 'node_test', path: 'a.txt', testScript: 'process.exit(0);' }],
  });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(tA.id).state === 'checked');
  await engine.accept(tA.id, { expectedRevision: engine.get(tA.id).revision, reason: 'A ok' });

  // #2 UI helper
  const uiParsed = parseCriteriaLines('导出发票 PDF\n工具栏改蓝', [{ id: 'tb', title: '工具栏改蓝', state: 'accepted' }]);
  assert.equal(uiParsed[0].verificationMode, 'human_signoff');
  assert.equal(uiParsed[0].taskId, undefined);

  // #3 & #4 goal criteria
  assert.deepEqual(extractRequirementSegments('30 秒后提醒。60 秒后提醒。').map(s => s.text), ['30 秒后提醒。', '60 秒后提醒。']);
  assert.throws(
    () => buildCriteriaDraft({
      rawGoal: '导出日历',
      criteria: [{ id: 'c1', requirementText: '其他', verificationMode: 'human_signoff' }],
      dispositions: [{ segmentId: 'seg-1', action: 'merged_into_criterion', criterionId: 'missing-crit', reason: 'r' }],
    }),
    err => err.code === 'INVALID_DISPOSITION_CRITERION',
  );

  // #1 race during mergeTeam(apply: true)
  const syncDir = path.join(root, 'sync');
  fs.mkdirSync(syncDir, { recursive: true });
  const started = path.join(syncDir, 'started.txt');
  const proceed = path.join(syncDir, 'proceed.txt');
  const check = {
    id: 'dsh-custom-suite',
    type: 'node_test',
    path: 'a.txt',
    testScript: `
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(started)}, '1');
const dl = Date.now() + 8000;
while (!fs.existsSync(${JSON.stringify(proceed)}) && Date.now() < dl) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
}
process.exit(fs.existsSync(${JSON.stringify(proceed)}) ? 0 : 2);
`,
    timeoutMs: 12000,
  };
  const pendingMerge = engine.mergeTeam(team.id, { apply: true, branchName: 'dsh-race-blocked', integrationCheck: check });
  await waitUntil(() => fs.existsSync(started), 10000, 'DSH merge check started');
  await engine.teamControl(team.id, 'pause');
  const tB = engine.submit({
    requestId: 'dsh-bug1-b',
    teamId: team.id,
    memberId: team.members[0].id,
    title: 'Task B',
    goal: 'Extra task B',
    writeScopes: ['b.txt'],
    checks: [{ type: 'file_contains', path: 'b.txt', value: 'dsh-b-ready' }],
  });
  fs.writeFileSync(proceed, 'go');
  await assert.rejects(() => pendingMerge, err => err.code === 'INCOMPLETE_TEAM_DELIVERY' && err.status === 409);
  assert.equal(git(repoDir, ['branch', '--list', 'superagent/dsh-race-blocked']), '');

  // Accept B -> #6 custom check id persisted + #7 replay preserves goalPassed
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(tB.id).state === 'checked');
  await engine.accept(tB.id, { expectedRevision: engine.get(tB.id).revision, reason: 'B ok' });
  const parsedTool = parseToolInput('engine_team', {
    action: 'candidate_create',
    teamId: team.id,
    integrationCheck: { id: 'dsh-custom-suite', type: 'node_test', path: 'a.txt', testScript: 'process.exit(0);' },
  });
  assert.equal(parsedTool.integrationCheck.id, 'dsh-custom-suite');

  engine.freezeCriteria(team.id, {
    confirmedBy: 'maintainer',
    criteria: [
      { id: 'c-it', requirementText: '30 秒后提醒', mandatory: true, verificationMode: 'check', checkId: 'dsh-custom-suite' },
      { id: 'c-sign', requirementText: '60 秒后提醒', mandatory: true, verificationMode: 'human_signoff' },
    ],
  });
  const cand = (await engine.createCandidate(team.id, {
    integrationCheck: parsedTool.integrationCheck,
  })).candidate;
  assert.equal(cand.goalEvaluation.itemResults[0].status, 'verified');
  assert.equal(cand.goalEvaluation.goalPassed, false);
  engine.recordCriterionSignoff(team.id, { criterionId: 'c-sign', candidateId: cand.id, signer: 'alice', note: 'verified' });
  const reloaded = engine.getCandidate(team.id, cand.id);
  assert.equal(reloaded.liveGoalEvaluation.goalPassed, true);

  const approval = engine.approveCandidate(team.id, { candidateId: cand.id, purpose: 'local_publish', branchName: 'dsh-replay-ok', requireGoalPassed: true });
  const pub1 = await engine.publishCandidateLocal(team.id, { candidateId: cand.id, approvalId: approval.id });
  assert.equal(pub1.goalPassed, true);
  const pub2 = await engine.publishCandidateLocal(team.id, { candidateId: cand.id, approvalId: approval.id });
  assert.equal(pub2.idempotentReplay, true);
  assert.equal(pub2.intentId, pub1.intentId);
  assert.equal(pub2.goalPassed, true);
  assert.equal(evaluateGoalCriteria({ frozenCriteria: engine.getLatestCriteria(team.id).frozen, candidate: cand, tasks: engine.store.teamTasks(team.id), checkEvidence: { 'dsh-custom-suite': cand.integrationCheck }, signoffs: engine.store.criteriaSignoffs(team.id) }).goalPassed, true);
});

function createTwoChatDshHost(cwdDir) {
  const mkAgent = id => ({
    id,
    options: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    session: {
      header: { cwd: cwdDir, origin: 'user' },
      snapshotEvents: () => [
        { type: 'model-selection/change', data: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' } },
      ],
    },
  });
  const chatA = mkAgent('chat-A');
  const chatB = mkAgent('chat-B');
  const agentsMap = new Map([
    [chatA.id, chatA],
    [chatB.id, chatB],
  ]);
  const childSessions = new Map();
  const startedSpecs = [];

  const services = {
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
    },
    workingDirectory: {
      get: session => session?.header?.cwd ?? cwdDir,
    },
    llm: {
      resolveModelInfo: async () => ({ reasoningEfforts: ['low', 'medium', 'high'], supportsReasoningEffort: true }),
      resolveCallConfig: async cfg => cfg,
      listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-reasoner'] }],
    },
    subagents: {
      getProvider: name => (name === 'spawn' ? { name: 'spawn' } : undefined),
      rootOf: agent => agent?.root ?? agent,
      resolveMaxDepth: () => 2,
      interrupt() {},
      startActivation: async spec => {
        startedSpecs.push(spec);
        const childId = `child-${randomUUID()}`;
        const childEvents = [
          { type: 'tool/start', data: { name: 'str_replace_editor' } },
          {
            type: 'message/assistant',
            data: {
              message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
              usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
            },
          },
        ];
        childSessions.set(childId, [...childEvents, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]);
        return {
          childId,
          messageId: `msg-${randomUUID()}`,
          name: `subagent-${startedSpecs.length}`,
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: 'done' }],
          }),
          dispose: async () => {},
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
    ctx: { get: name => services[name], ...services },
    chatA,
    chatB,
    startedSpecs,
  };
}

test('DSH v0.23.1 #5: engine_submit inherits team creator chat A when appended from chat B and only changes target on explicit rebind_session', async t => {
  const root = makeTempDir('dsh-v0231-bug5-');
  t.after(() => safeRm(root));
  const host = createTwoChatDshHost(root);
  const dispatchedParents = [];
  const runtime = new DshSuperTeamsRuntime({
    ctx: host.ctx,
    dataDir: path.join(root, 'data'),
  });
  const origStart = runtime.adapter.start.bind(runtime.adapter);
  runtime.adapter.start = async (task, hooks) => {
    dispatchedParents.push({ taskId: task.id, title: task.title, sessionId: task.sessionId ?? null });
    return origStart(task, hooks);
  };
  await runtime.ensureStarted();
  t.after(() => runtime.close());

  const team = await runtime.executeTool(
    'engine_team',
    {
      action: 'create',
      requestId: 'chat-a-team',
      name: 'Chat A Team',
      goal: 'Run in A',
      members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    },
    { agent: host.chatA },
  );
  assert.equal(team.sessionId, 'chat-A');

  const subB = await runtime.executeTool(
    'engine_submit',
    {
      requestId: 'chat-b-append',
      teamId: team.id,
      memberId: team.members[0].id,
      title: 'Appended From B',
      goal: 'Should execute in Chat A',
    },
    { agent: host.chatB },
  );
  assert.equal(runtime.engine.get(subB.taskId).sessionBinding, 'inherit');
  assert.equal(runtime.engine.get(subB.taskId).sessionId, null);

  await runtime.executeTool('engine_team', { action: 'resume', teamId: team.id }, { agent: host.chatA });
  await waitUntil(() => {
    const st = runtime.engine.get(subB.taskId)?.state;
    return ['submitted', 'checked', 'accepted', 'failed'].includes(st);
  }, 10000, 'inherited DSH task finished');
  assert.equal(host.startedSpecs.length, 1);
  const recInherited = dispatchedParents.find(d => d.taskId === subB.taskId);
  assert.ok(recInherited, 'inherited DSH task must have been dispatched');
  assert.equal(recInherited.sessionId, 'chat-A', 'Task appended from Chat B MUST still dispatch to creator Chat A');

  // Explicit rebind_session in Chat B updates team sessionId -> subsequent tasks dispatch to Chat B
  const rebound = await runtime.executeTool(
    'engine_team',
    { action: 'rebind_session', teamId: team.id, sessionId: 'chat-B' },
    { agent: host.chatB },
  );
  assert.equal(rebound.sessionId, 'chat-B');

  const subAfterRebind = await runtime.executeTool(
    'engine_submit',
    {
      requestId: 'chat-b-after-rebind',
      teamId: team.id,
      memberId: team.members[0].id,
      title: 'Appended After Explicit Rebind',
      goal: 'Should execute in Chat B',
    },
    { agent: host.chatB },
  );
  await waitUntil(() => {
    const st = runtime.engine.get(subAfterRebind.taskId)?.state;
    return ['submitted', 'checked', 'accepted', 'failed'].includes(st);
  }, 10000, 'rebound DSH task finished');
  assert.equal(host.startedSpecs.length, 2);
  const recRebound = dispatchedParents.find(d => d.taskId === subAfterRebind.taskId);
  assert.ok(recRebound, 'rebound DSH task must have been dispatched');
  assert.equal(recRebound.sessionId, 'chat-B');
});

test('DSH v0.23.1 #8 & #9: resume verification failure becomes reworkable and pause/resume retains retry schedule', async t => {
  const root = makeTempDir('dsh-v0231-bug89-');
  t.after(() => safeRm(root));
  let t9Attempts = 0;
  let holdResolve;
  const engine = new Engine({
    dataDir: path.join(root, 'data'),
    contextStore: new ContextStore(path.join(root, 'data', 'context')),
    retryBaseDelayMs: 300,
    adapter: createScriptedAdapter(async task => {
      if (task.title === 'DSH Bug8') {
        fs.writeFileSync(path.join(task.cwd, 'a.txt'), 'ok', 'utf8');
        if (!holdResolve) {
          return { completion: new Promise(r => { holdResolve = r; }) };
        }
        return { status: 'completed', text: 'reworked ok' };
      }
      t9Attempts++;
      if (t9Attempts === 1) return { status: 'failed', text: '', error: 'temporary host error' };
      fs.writeFileSync(path.join(task.cwd, 'r.txt'), 'ok', 'utf8');
      return { status: 'completed', text: 'ok' };
    }),
  });
  await engine.initialize();
  t.after(() => engine.close());

  const t8 = engine.submit({
    requestId: 'dsh-b8',
    title: 'DSH Bug8',
    goal: 'Check missing file',
    writeScopes: ['a.txt'],
    checks: [{ type: 'file_contains', path: 'a.txt', value: 'ok' }],
  });
  await waitUntil(() => typeof holdResolve === 'function');
  await engine.control(t8.id, 'pause');
  holdResolve({ status: 'completed', text: 'done' });
  await waitUntil(() => engine.get(t8.id).state === 'paused' && engine.get(t8.id).completionStatus === 'completed');
  fs.unlinkSync(path.join(engine.get(t8.id).cwd, 'a.txt'));
  const res8 = await engine.control(t8.id, 'resume');
  assert.equal(res8.state, 'failed');
  assert.ok(res8.error);
  assert.equal(engine.rework(t8.id, { feedback: 'redo' }).state, 'queued');

  const t9 = engine.submit({
    requestId: 'dsh-b9',
    title: 'DSH Bug9',
    goal: 'Retry preserve',
    maxRetries: 1,
    writeScopes: ['r.txt'],
    checks: [{ type: 'file_contains', path: 'r.txt', value: 'ok' }],
  });
  await waitUntil(() => engine.get(t9.id).state === 'queued' && engine.get(t9.id).retryCount === 1 && engine.get(t9.id).nextRetryAt !== null);
  const targetRetryAt = engine.get(t9.id).nextRetryAt;
  await engine.control(t9.id, 'pause');
  const resumed9 = await engine.control(t9.id, 'resume');
  assert.equal(resumed9.state, 'queued');
  assert.equal(resumed9.nextRetryAt, targetRetryAt);
  await new Promise(r => setTimeout(r, 380));
  await engine.runDue();
  await waitUntil(() => engine.get(t9.id).state === 'checked');
  assert.equal(t9Attempts, 2);
});

test('DSH v0.23.1 #10, #14, #15: adapter interrupted recovery, null cachedInputTokens, and 450k token_burn_no_write watchdog alert', async t => {
  const root = makeTempDir('dsh-v0231-adapter-');
  t.after(() => safeRm(root));

  const sessionEventsByChild = new Map();
  const rootAgent = {
    id: 'chat-main',
    options: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    session: {
      header: { cwd: root, origin: 'user' },
      snapshotEvents: () => [{ type: 'model-selection/change', data: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' } }],
    },
  };

  let seq = 0;
  let mode = 'inspect-matrix';
  const agentsMap = new Map([[rootAgent.id, rootAgent]]);
  const fakeCtx = {
    get(name) {
      if (name === 'agents') return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] };
      if (name === 'workingDirectory') return { get: s => s?.header?.cwd ?? root };
      if (name === 'llm') return { resolveModelInfo: async () => ({ reasoningEfforts: ['medium'], supportsReasoningEffort: true }), resolveCallConfig: async cfg => cfg };
      if (name === 'subagents') {
        return {
          getProvider: n => (n === 'spawn' ? { name: 'spawn' } : undefined),
          rootOf: a => (a === rootAgent || a?.root === rootAgent ? rootAgent : a),
          resolveMaxDepth: () => 2,
          interrupt() {},
          async startActivation(spec) {
            const childId = `child-${++seq}`;
            if (mode === 'inspect-matrix') {
              const kinds = ['completed', 'error', 'aborted', 'interrupted'];
              const kind = kinds[(seq - 1) % kinds.length];
              const m = /<!--\s*superagent-attempt:([^:\s]+):([^>\s]*)\s*-->/.exec(spec.prompt[0].text);
              sessionEventsByChild.set(childId, [
                { type: 'message/user', data: { message: { role: 'user', content: [{ type: 'text', text: m ? m[0] : '' }] } } },
                { type: 'message/assistant', data: { message: { role: 'assistant', content: [{ type: 'text', text: `outcome=${kind}` }] } } },
                { type: 'turn/end', data: { reason: { kind } } },
              ]);
              return {
                childId,
                messageId: `msg-${childId}`,
                name: 'worker',
                result: Promise.resolve({ stopReason: kind, output: [{ type: 'text', text: `outcome=${kind}` }] }),
                dispose: async () => {},
              };
            }
            const burnEvents = [
              {
                type: 'message/assistant',
                data: {
                  message: { role: 'assistant', content: [{ type: 'text', text: 'analyzing large trace without writing files' }] },
                  usage: { inputTokens: 450_000, outputTokens: 1_000 },
                },
              },
              { type: 'turn/end', data: { reason: { kind: 'completed' } } },
            ];
            agentsMap.set(childId, {
              id: childId,
              root: rootAgent,
              session: { header: { cwd: spec.cwd }, snapshotEvents: () => burnEvents },
            });
            return {
              childId,
              messageId: `msg-${childId}`,
              name: 'worker',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'finished without writes' }] }),
              dispose: async () => {},
            };
          },
        };
      }
      if (name === 'sessionQuery') {
        return {
          observeSession: async id => ({ events: sessionEventsByChild.get(id) ?? [] }),
        };
      }
      return undefined;
    },
  };

  // #10: inspect returns completed, failed, interrupted, interrupted
  const adapter = new DshAdapter({ ctx: fakeCtx });
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const started = await adapter.start({ id: `t-${i}`, attemptId: `att-${i}`, cwd: root, prompt: 'run' }, { beforeExecute: async () => {}, onIdentity: async () => {}, onEvent: () => {} });
    await started.completion;
    const inspected = await adapter.inspect(started.threadId, { turnId: started.turnId, attemptId: `att-${i}` });
    statuses.push(inspected.turns?.[0]?.status ?? null);
  }
  assert.deepEqual(statuses, ['completed', 'failed', 'interrupted', 'interrupted']);

  // #14 & #15: Engine driven through offline DshAdapter receives 450k usage with null cachedInputTokens AND fires token_burn_no_write watchdog alert
  mode = 'burn-test';
  const dataDir = path.join(root, 'eng-data');
  const engine = new Engine({
    dataDir,
    contextStore: new ContextStore(path.join(dataDir, 'context')),
    adapter: new DshAdapter({ ctx: fakeCtx }),
  });
  await engine.initialize();
  t.after(() => engine.close());
  const team = engine.createTeam({
    requestId: 'dsh-burn-team',
    name: 'DSH Burn Watchdog',
    goal: 'Observe burn without write',
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Analyze' }],
  });
  const task = engine.submit({
    requestId: 'dsh-burn-task',
    teamId: team.id,
    memberId: team.members[0].id,
    title: 'High token burn',
    goal: 'No write turn',
  });
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => engine.get(task.id).state === 'submitted', 10000, 'DSH burn task submitted');
  const finished = engine.get(task.id);
  assert.equal(finished.usage.cachedInputTokens, null, 'DSH adapter must keep omitted cache usage as null, never 0');
  assert.equal(finished.normalizedUsage.cachedInputTokens, null);
  assert.ok((finished.watchdogAlerts || []).some(a => a.kind === 'token_burn_no_write' && a.tokensSinceWrite === 451_000));
});

async function invokeRouter(router, method, url) {
  const headers = {};
  const chunks = [];
  let statusCode = 0;
  await new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      headers: { host: '127.0.0.1', 'x-engine-token': router.token },
    };
    const res = {
      headersSent: false,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      writeHead(code, h = {}) {
        res.headersSent = true;
        statusCode = code;
        for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        resolve();
      },
    };
    Promise.resolve(router.handler(req, res)).catch(reject);
  });
  return { statusCode, headers, body: Buffer.concat(chunks).toString('utf8') };
}

test('DSH v0.23.1 #11, #12, #13, #14: backend restart resets client.js poll cursor and huge git-tree/telemetry stay accurate', async t => {
  const root = makeTempDir('dsh-v0231-bug11-14-');
  t.after(() => safeRm(root));

  // #11 Part A: Router returns instanceId + reset=true when since > changeSeq or instanceId changes
  const dummyEngine = { on() {}, off() {}, listTeams: () => [], list: () => [], listRefusals: () => [] };
  const router1 = createDshEngineRouter({ engine: dummyEngine, contextStore: {}, adapter: { status: () => ({}), rememberSession() {} } });
  const r1Initial = await invokeRouter(router1, 'GET', '/superagent-engine/api/changes?since=-1');
  assert.equal(r1Initial.statusCode, 200);
  const initJson = JSON.parse(r1Initial.body);
  assert.ok(initJson.instanceId);
  assert.equal(initJson.reset, false);
  router1.dispose();

  const router2 = createDshEngineRouter({ engine: dummyEngine, contextStore: {}, adapter: { status: () => ({}), rememberSession() {} } });
  router2.notifyWorkbenchOpen({ sessionId: null, teamId: 't-restarted' });
  const r2StaleCursor = await invokeRouter(
    router2,
    'GET',
    `/superagent-engine/api/changes?since=41&instanceId=${encodeURIComponent(initJson.instanceId)}`,
  );
  assert.equal(r2StaleCursor.statusCode, 200);
  const staleJson = JSON.parse(r2StaleCursor.body);
  assert.equal(staleJson.reset, true);
  assert.equal(staleJson.seq, 1);
  assert.equal(staleJson.items.length, 1);
  assert.equal(staleJson.items[0].payload.teamId, 't-restarted');
  router2.dispose();

  // #11 Part B: Real client.js cursor reset against simulated restarting backend (without & with instanceId)
  const clientCode = fs.readFileSync(path.resolve('packages/super-teams/client.js'), 'utf8');
  let timerFn = null;
  let serverPhase = 0; // 0: seq=41, 1: seq=42 open #1, 2: restart seq=1 open #2 (minimal backend ignoring instanceId)
  let phase0Done = false;
  let seq1Delivered = false;
  const openedTeams = [];
  const sandbox = {
    URL,
    CustomEvent: class CustomEvent {},
    CSSStyleSheet: class CSSStyleSheet { replaceSync() {} },
    AbortController,
    document: { baseURI: 'dsh-app://app/', hidden: false, createElement: () => ({ style: {}, children: [], attachShadow: () => ({}) }), querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    window: {
      __ModuleLoader__: { load: v => { sandbox.__loader = v; } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      setInterval: fn => { timerFn = fn; return 1; },
      clearInterval() {},
    },
    fetch: async url => {
      const u = new URL(String(url), 'http://127.0.0.1');
      if (u.pathname.endsWith('/api/changes')) {
        const since = Number(u.searchParams.get('since'));
        if (serverPhase === 0) {
          return {
            ok: true,
            json: async () => {
              phase0Done = true;
              return { seq: 41, items: [] };
            },
          };
        }
        if (serverPhase === 1) {
          return {
            ok: true,
            json: async () => ({
              seq: 42,
              items: since < 42 ? [{ seq: 42, event: 'open-workbench', payload: { teamId: 't-first' } }] : [],
            }),
          };
        }
        // Minimal restarted backend: seq wrapped to 1, only returns item when since <= 0
        const items = since <= 0 ? [{ seq: 1, event: 'open-workbench', payload: { teamId: 't-restarted-open' } }] : [];
        if (items.length) seq1Delivered = true;
        return { ok: true, json: async () => ({ seq: 1, items }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(clientCode, sandbox);
  const cleanups = [];
  const ctx = {
    commandUi: { register() {} },
    sessions: { scope: () => ({}), subagentAddress: () => undefined },
    uiConversation: {},
    get: () => undefined,
    effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c; },
    inject: (deps, cb) => {
      if (deps.includes('sidebarRightTabs')) {
        cb({
          effect: fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c; },
          locale: { register: () => () => {} },
          sidebarRightTabs: { register: () => () => {} },
          slots: { inject: (_n, f) => f(), register: () => () => {} },
          sidebarRight: {
            commandTarget: () => ({ sessionId: null, host: 'dock' }),
            openTabFromTarget: () => { openedTeams.push('open'); },
            isExpanded: () => true,
            toggleExpanded() {},
          },
        });
      }
    },
  };
  const mod = sandbox.__loader.factory(() => ({ createElement: () => null, useRef: v => ({ current: v }), useEffect: () => {} }));
  mod.apply(ctx);
  t.after(() => cleanups.forEach(c => { try { c(); } catch {} }));
  await waitUntil(() => typeof timerFn === 'function' && phase0Done, 5000, 'initial phase-0 poll completed');
  await new Promise(r => setTimeout(r, 30));
  serverPhase = 1;
  await timerFn();
  assert.equal(openedTeams.length, 1);
  serverPhase = 2;
  await timerFn();
  assert.equal(seq1Delivered, true);
  assert.equal(openedTeams.length, 2, 'Restarted backend seq 42 -> 1 must reopen workbench on first poll');

  // #12, #13, #14: repoMap fail-closed & telemetry worker/null accuracy
  const repoDir = path.join(root, 'repo');
  const head = initGitRepo(repoDir, { 'package.json': '{"name":"dsh-repo"}' });
  fs.writeFileSync(path.join(repoDir, 'UNTRACKED.txt'), 'untracked\n', 'utf8');
  assert.throws(() => buildRepoMap({ repoPath: repoDir, baseCommit: 'a'.repeat(40) }), err => err.code === 'REPO_MAP_GIT_TREE_FAILED');
  const cleanMap = buildRepoMap({ repoPath: repoDir, baseCommit: head });
  assert.equal(cleanMap.coverage.sourceMode, 'git-tree');
  assert.ok(!cleanMap.text.includes('UNTRACKED.txt'));

  const telem = summarizeTeamTelemetry({
    tasks: [
      { id: 'w1', executionRole: 'worker', usage: { totalTokens: 110 } },
      { id: 'w2', executionRole: 'worker', dependsOn: ['w1'], usage: { totalTokens: 220 } },
    ],
  });
  assert.equal(telem.tokens.workers.totalTokens, 330);
  assert.equal(telem.tokens.workers.inputTokens, null);
  assert.equal(telem.tokens.workers.outputTokens, null);
  assert.equal(telem.tokens.integrators.totalTokens, null);
  assert.equal(normalizeTokenUsage({ inputTokens: 10, outputTokens: 20 }).cachedInputTokens, null);
});

test('DSH v0.23.1 redteam regressions: publish lock serializes submit, double pause survives restart, and pinRef failures clean/surface cleanly', async t => {
  const root = makeTempDir('dsh-v0231-redteam-');
  t.after(() => safeRm(root));

  // 1. P0: deliveryPublishLocks serializes submit across merge_apply ref publication & crash finally cleanup
  const repoA = path.join(root, 'repo-lock');
  const headA = initGitRepo(repoA);
  const dataA = path.join(root, 'data-lock');
  const engA = new Engine({
    dataDir: dataA,
    contextStore: new ContextStore(path.join(dataA, 'context')),
    adapter: createScriptedAdapter(async task => {
      fs.writeFileSync(path.join(task.cwd, 'mod.txt'), 'ok\n', 'utf8');
      return { status: 'completed', text: 'ok' };
    }),
  });
  await engA.initialize();
  t.after(() => engA.close());
  const teamA = engA.createTeam({
    requestId: 'dsh-rt-team',
    name: 'DSH Redteam Lock',
    goal: 'Safe merge publish',
    workspaceMode: 'git-worktree',
    repoPath: repoA,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
  });
  const tA = engA.submit({
    requestId: 'dsh-rt-tA',
    teamId: teamA.id,
    memberId: teamA.members[0].id,
    title: 'TaskA',
    goal: 'Write mod.txt',
    writeScopes: ['mod.txt'],
    checks: [{ type: 'file_contains', path: 'mod.txt', value: 'ok' }],
  });
  await engA.teamControl(teamA.id, 'resume');
  await waitUntil(() => engA.get(tA.id).state === 'checked');
  await engA.accept(tA.id, { expectedRevision: engA.get(tA.id).revision, reason: 'ok' });

  let midError = null;
  let midCancelError = null;
  let midTaskCancelError = null;
  const origAnalyze = engA._analyzeMergeScope.bind(engA);
  engA._analyzeMergeScope = (tid, ids, exps, opts) => {
    const out = origAnalyze(tid, ids, exps, opts);
    if (opts?.enforceForApply) {
      setImmediate(() => {
        try {
          engA.submit({
            requestId: 'dsh-rt-mid-C',
            teamId: teamA.id,
            memberId: teamA.members[0].id,
            title: 'MidC',
            goal: 'Must fail during commit lock',
          });
        } catch (err) {
          midError = err;
        }
        engA.teamControl(teamA.id, 'cancel').catch(err => {
          midCancelError = err;
        });
        engA.control(tA.id, 'cancel').catch(err => {
          midTaskCancelError = err;
        });
      });
    }
    return out;
  };
  const mergeRes = await engA.mergeTeam(teamA.id, { apply: true, branchName: 'superagent/dsh-rt-lock' });
  engA._analyzeMergeScope = origAnalyze;
  assert.equal(mergeRes.ok, true);
  assert.ok(midError);
  assert.equal(midError.code, 'TEAM_DELIVERY_IN_PROGRESS');
  assert.equal(midError.status, 409);
  assert.ok(midCancelError);
  assert.equal(midCancelError.code, 'TEAM_DELIVERY_IN_PROGRESS');
  assert.ok(midTaskCancelError);
  assert.equal(midTaskCancelError.code, 'TEAM_DELIVERY_IN_PROGRESS');
  assert.equal(engA.deliveryPublishLocks.size, 0);

  const cand = (await engA.createCandidate(teamA.id)).candidate;
  const appr = engA.approveCandidate(teamA.id, { candidateId: cand.id, branchName: 'superagent/dsh-rt-cand' });
  await assert.rejects(
    () => engA.delivery.publishCandidateLocal(teamA.id, { candidateId: cand.id, approvalId: appr.id, branchName: 'superagent/dsh-rt-cand', _testCrashAfterGitUpdateRef: true }),
    err => err.code === 'SIMULATED_CRASH_AFTER_GIT_UPDATE_REF',
  );
  assert.equal(engA.deliveryPublishLocks.size, 0);

  // 2. P1 #1: pause -> pause -> restart -> resume keeps retry schedule without _verify
  const dataB = path.join(root, 'data-double-pause');
  let engB = new Engine({
    dataDir: dataB,
    contextStore: new ContextStore(path.join(dataB, 'context')),
    retryBaseDelayMs: 60000,
    adapter: createScriptedAdapter(async () => ({ status: 'completed', text: 'missing' })),
  });
  await engB.initialize();
  const tPause = engB.submit({
    requestId: 'dsh-rt-dp',
    title: 'DoublePause',
    goal: 'Missing file',
    maxRetries: 2,
    retryOnVerificationFailure: true,
    writeScopes: ['missing.txt'],
    checks: [{ type: 'file_exists', path: 'missing.txt' }],
  });
  await waitUntil(() => {
    const c = engB.get(tPause.id);
    return c.state === 'queued' && c.retryCount === 1 && c.nextRetryAt !== null;
  }, 10000, 'retry scheduled before double pause');
  const scheduledAt = engB.get(tPause.id).nextRetryAt;
  await engB.control(tPause.id, 'pause');
  const p2 = await engB.control(tPause.id, 'pause');
  assert.equal(p2.pausedRetrySchedule?.originalNextRetryAt, scheduledAt);
  await engB.close();

  engB = new Engine({
    dataDir: dataB,
    contextStore: new ContextStore(path.join(dataB, 'context')),
    retryBaseDelayMs: 60000,
    adapter: createScriptedAdapter(async () => ({ status: 'completed', text: 'noop' })),
  });
  await engB.initialize();
  t.after(() => engB.close());
  let verifyRan = false;
  engB._verify = async () => { verifyRan = true; throw new Error('must not verify'); };
  const resumed = await engB.control(tPause.id, 'resume');
  assert.equal(verifyRan, false);
  assert.equal(resumed.state, 'queued');
  assert.equal(resumed.nextRetryAt, scheduledAt);

  // 3. P1 #2: deleteCandidatePinRef lock reporting & publishFrozenCandidateRef failure cleanup
  const pinRef = await pinCandidateRef({ repoPath: repoA, candidateId: 'dsh-pin-lock', commitOid: headA });
  const lockPath = path.join(repoA, '.git', ...pinRef.split('/')) + '.lock';
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, 'lock\n', 'utf8');
  const locked = await deleteCandidatePinRef({ repoPath: repoA, pinRef, expectedCommitOid: headA });
  assert.equal(locked.ok, false);
  assert.equal(locked.deleted, false);
  fs.rmSync(lockPath, { force: true });
  assert.equal((await deleteCandidatePinRef({ repoPath: repoA, pinRef, expectedCommitOid: '0'.repeat(40) })).ok, false);
  assert.equal((await deleteCandidatePinRef({ repoPath: repoA, pinRef, expectedCommitOid: '1'.repeat(40) })).ok, false);
  assert.equal((await deleteCandidatePinRef({ repoPath: repoA, pinRef, expectedCommitOid: headA })).ok, true);

  const nonGitDir = path.join(root, 'not-a-git-repo');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const doubleFailCleanup = await deleteCandidatePinRef({ repoPath: nonGitDir, pinRef: 'refs/superagent/candidates/dsh-unreadable' });
  assert.equal(doubleFailCleanup.ok, false);
  assert.equal(doubleFailCleanup.deleted, false);
  assert.ok(doubleFailCleanup.error && doubleFailCleanup.probeError);

  const badFormatPin = await deleteCandidatePinRef({ repoPath: repoA, pinRef: 'refs/superagent/candidates/a..b' });
  assert.equal(badFormatPin.ok, false);
  assert.equal((await deleteCandidatePinRef({ repoPath: repoA, pinRef: 'refs/superagent/candidates/.draft' })).ok, false);

  const corruptPinRef = 'refs/superagent/candidates/dsh-corrupt';
  const corruptFile = path.join(repoA, '.git', ...corruptPinRef.split('/'));
  fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
  fs.writeFileSync(corruptFile, 'not-a-valid-oid\n', 'utf8');
  const corruptCleanup = await deleteCandidatePinRef({ repoPath: repoA, pinRef: corruptPinRef });
  assert.equal(corruptCleanup.ok, false);
  assert.equal(corruptCleanup.deleted, false);
  assert.ok(corruptCleanup.probeError);
  fs.rmSync(corruptFile, { force: true });

  const rivalEngine = new Engine({ dataDir: dataA, contextStore: new ContextStore(path.join(dataA, 'context')), adapter: engA.adapter });
  await assert.rejects(() => rivalEngine.initialize(), { message: 'Engine data directory already has a writer' });

  const origTA = structuredClone(engA.store.get(tA.id));
  const staleCand = (await engA.createCandidate(teamA.id, { allowPartial: true, taskIds: [tA.id] })).candidate;
  const corruptedCand = structuredClone(engA.store.candidate(staleCand.id));
  engA.store.saveCandidate({ ...corruptedCand, entries: null, fencingLedger: [] });
  assert.throws(
    () => engA.approveCandidate(teamA.id, { candidateId: staleCand.id, branchName: 'superagent/dsh-corrupt-entries' }),
    err => err.code === 'CANDIDATE_FENCING_STALE',
  );
  engA.store.saveCandidate({ ...corruptedCand, entries: [], fencingLedger: [] });
  assert.throws(
    () => engA.approveCandidate(teamA.id, { candidateId: staleCand.id, branchName: 'superagent/dsh-corrupt-empty-entries' }),
    err => err.code === 'CANDIDATE_FENCING_STALE',
  );
  engA.store.saveCandidate({ ...corruptedCand, fencingLedger: [] });
  assert.throws(
    () => engA.approveCandidate(teamA.id, { candidateId: staleCand.id, branchName: 'superagent/dsh-corrupt-ledger' }),
    err => err.code === 'CANDIDATE_FENCING_STALE',
  );
  engA.store.saveCandidate(corruptedCand);

  const staleAppr = engA.approveCandidate(teamA.id, { candidateId: staleCand.id, branchName: 'superagent/dsh-stale-fence' });
  engA.store.save({ ...origTA, attemptGeneration: (origTA.attemptGeneration ?? 0) + 1 });
  try {
    assert.throws(
      () => engA.approveCandidate(teamA.id, { candidateId: staleCand.id, branchName: 'superagent/dsh-stale-fence-2' }),
      err => err.code === 'CANDIDATE_FENCING_STALE',
    );
    await assert.rejects(
      () => engA.delivery.publishCandidateLocal(teamA.id, { candidateId: staleCand.id, approvalId: staleAppr.id, branchName: 'superagent/dsh-stale-fence' }),
      err => err.code === 'CANDIDATE_FENCING_STALE',
    );
  } finally {
    engA.store.save(origTA);
  }

  git(repoA, ['update-ref', 'refs/heads/superagent/dsh-preexisting', headA]);
  const pinsBeforeFailedMerge = git(repoA, ['for-each-ref', 'refs/superagent/candidates/']);
  await assert.rejects(
    () => runTeamMerge({ repoPath: repoA, baseCommit: headA, teamId: teamA.id, orderedAcceptedTasks: [engA.get(tA.id)], dataDir: dataA, apply: true, branchName: 'superagent/dsh-preexisting' }),
    err => err.code === 'MERGE_BRANCH_EXISTS',
  );
  assert.equal(git(repoA, ['for-each-ref', 'refs/superagent/candidates/']), pinsBeforeFailedMerge);

  await assert.rejects(
    () => engA.teamControl(teamA.id, 'cancel').then(() => engA.mergeTeam(teamA.id, { apply: true, allowPartial: true, branchName: 'superagent/dsh-after-cancel' })),
    err => err.code === 'TEAM_CANCELLED',
  );
  assert.throws(
    () => engA._analyzeMergeScope(teamA.id, new Set([tA.id]), [], { enforceForApply: true, allowPartial: true }),
    err => err.code === 'TEAM_CANCELLED',
  );

  let releaseVerifyBlock;
  engA.verifying.set('synthetic-close-wait', new Promise(r => { releaseVerifyBlock = r; }));
  const closeCallA = engA.close();
  const closeCallB = engA.close();
  const midCloseRival = new Engine({ dataDir: dataA, contextStore: new ContextStore(path.join(dataA, 'context')), adapter: engA.adapter });
  await assert.rejects(() => midCloseRival.initialize(), { message: 'Engine data directory already has a writer' });
  engA.verifying.delete('synthetic-close-wait');

  const origStoreGuard = engA.store._guard.bind(engA.store);
  let failGuardOnce = true;
  engA.store._guard = fn => {
    if (failGuardOnce) { failGuardOnce = false; throw new Error('Transient guard contention'); }
    return origStoreGuard(fn);
  };
  releaseVerifyBlock();
  await assert.rejects(() => closeCallA, /Transient guard contention/);
  await assert.rejects(() => closeCallB, /Transient guard contention/);
  engA.store._guard = origStoreGuard;
  await engA.close();
  const reopenEngA = new Engine({ dataDir: dataA, contextStore: new ContextStore(path.join(dataA, 'context')), adapter: engA.adapter });
  await reopenEngA.initialize();
  assert.ok(reopenEngA.getTeam(teamA.id));
  await reopenEngA.close();
});
