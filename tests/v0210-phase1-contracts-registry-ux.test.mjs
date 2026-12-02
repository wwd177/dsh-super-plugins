import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { DshSuperTeamsRuntime } from '../packages/super-teams/src/runtime.mjs';
import { primaryToolSchemas } from '../packages/super-teams/dist/tool-schemas.mjs';
import {
  CONTRACT_SCHEMA_VERSION,
  validateContractSpec,
  validateTeamContracts,
  compileContractPacket,
} from '../packages/super-teams/src/engine/core/src/contract-spec.mjs';
import { assessTaskTopology } from '../packages/super-teams/src/engine/core/src/topology-router.mjs';
import {
  listActionCatalog,
  describeAction,
  validateActionPayload,
  buildCompactTeamDescription,
} from '../packages/super-teams/src/engine/core/src/action-registry.mjs';
import {
  splitGoalLines,
  parseCriteriaLines,
  filterValidCandidateApprovals,
  reconcileCandidateSelection,
  formatCandidateLabel,
  formatGovernanceSummary,
} from '../packages/super-teams/public/delivery-panel-shared.js';
import { runPreflight, runDoctor } from '../scripts/install.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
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
    id: 'session-root-v0210',
    options: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    session: rootSession,
  };
  const agentsMap = new Map([[rootAgent.id, rootAgent]]);
  let seq = 0;

  const services = {
    agents: { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] },
    workingDirectory: { get: session => session?.header?.cwd ?? os.tmpdir() },
    llm: {
      resolveModelInfo: async (_p, m) => ({ reasoningEfforts: m.includes('flash') ? [] : ['low', 'medium', 'high'], supportsReasoningEffort: !m.includes('flash') }),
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
              usage: { inputTokens: 100, outputTokens: 40, cachedInputTokens: 10 },
            },
          });
          childSessions.set(childId, [...childEvents, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]);
          return {
            stopReason: 'completed',
            output: [{ type: 'text', text: out?.text ?? 'done' }],
          };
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

async function waitUntil(pred, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('v0.21.0 Phase 1 DSH P0: contract-first safe slicing preserves critical & ruling clauses verbatim, caps non-critical document <=512B, and rejects overflow', async t => {
  const dataDir = makeTempDir('dsh-v0210-p0-');
  t.after(() => safeRm(dataDir));

  const seenPrompts = [];
  const seenCwds = [];
  const host = createFakeDshHost({
    runner: async spec => {
      const prompt = spec.prompt[0].text;
      seenPrompts.push(prompt);
      seenCwds.push(spec.cwd);
      if (prompt.includes('calc.mjs')) {
        fs.writeFileSync(path.join(spec.cwd, 'calc.mjs'), 'export const calc = () => 99;\n', 'utf8');
      }
      if (prompt.includes('sliced.mjs')) {
        fs.writeFileSync(path.join(spec.cwd, 'sliced.mjs'), 'export const ok = true;\n', 'utf8');
      }
      if (prompt.includes('peer.mjs')) {
        fs.writeFileSync(path.join(spec.cwd, 'peer.mjs'), 'export const ok = true;\n', 'utf8');
      }
      return { text: 'Completed module.' };
    },
  });

  const runtime = new DshSuperTeamsRuntime({ ctx: host.ctx, dataDir });
  t.after(() => runtime.close());
  const execCtx = { agent: host.rootAgent };

  const prep = await runtime.executeTool('engine_team', {
    action: 'prepare',
    requestId: 'dsh-prep-p0',
    name: 'DSH Safe Slice Team',
    goal: 'Test contract-first safe slicing on DSH',
    contextSliceMode: 'contract-first',
    strictContracts: true,
    members: [{ name: 'Coder', role: 'Engineer', responsibility: 'Implement calc' }],
    tasks: [
      {
        key: 't1',
        member: 'Coder',
        title: 'Write calc module',
        goal: 'Write calc.mjs returning 99',
        writeScopes: ['calc.mjs'],
        checks: [{ type: 'node_test', path: 'calc.mjs', testScript: 'const fs = require("fs"); if (!fs.readFileSync(process.argv[1], "utf8").includes("99")) process.exit(1);' }],
        contract: {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          exports: [{ file: 'calc.mjs', symbols: ['calc'], signature: '() => number' }],
          invariants: ['Pure function returning 99'],
          requireBehavioralCheck: true,
        },
      },
    ],
  }, execCtx);

  const criticalTail = 'DSH_CRITICAL_TAIL_INVARIANT_7733';
  const longCrit = `Mandatory spec prefix ${'A'.repeat(600)} ${criticalTail}`;
  const rulingText = 'Architectural ruling: preserve strict ESM imports DSH_RULING_8822';
  const docBody = `Long appendix intro ${'B'.repeat(2400)} DSH_DOC_OMITTED_TAIL_1199`;

  const critSrc = await runtime.executeTool('engine_source', { teamId: prep.id, label: 'crit', kind: 'document', critical: true, text: longCrit }, execCtx);
  const rulingSrc = await runtime.executeTool('engine_source', { teamId: prep.id, label: 'ruling', kind: 'ruling', text: rulingText }, execCtx);
  const docSrc = await runtime.executeTool('engine_source', { teamId: prep.id, label: 'doc', kind: 'document', critical: false, text: docBody }, execCtx);

  const subArgs = {
    requestId: 'dsh-sub-p0-1',
    teamId: prep.id,
    memberId: prep.members[0].id,
    title: 'Sliced calc task',
    goal: 'Create sliced.mjs',
    writeScopes: ['sliced.mjs'],
    sourceIds: [critSrc.id, rulingSrc.id, docSrc.id],
    checks: [{ type: 'node_test', path: 'sliced.mjs', testScript: 'process.exit(0)' }],
    contract: { exports: [{ file: 'sliced.mjs', symbols: ['ok'] }], requireBehavioralCheck: true },
  };
  const s1 = await runtime.executeTool('engine_submit', subArgs, execCtx);
  const s2 = await runtime.executeTool('engine_submit', subArgs, execCtx);
  assert.ok(s1.taskId, 'engine_submit returns taskId');
  assert.equal(s2.taskId, s1.taskId, 'Duplicate engine_submit requestId must be idempotent');

  await runtime.executeTool('engine_team', { action: 'resume', teamId: prep.id }, execCtx);
  await waitUntil(() => ['checked', 'failed', 'blocked'].includes(runtime.engine.get(s1.taskId).state), 10000, 'dsh checked state');
  const sSnap = runtime.engine.get(s1.taskId);
  assert.equal(sSnap.state, 'checked', JSON.stringify({ error: sSnap.error, blockReason: sSnap.blockReason, budgetDetails: sSnap.budgetDetails, verification: sSnap.verification }));

  const promptIdx = seenPrompts.findIndex(p => p.includes('sliced.mjs'));
  assert.ok(promptIdx >= 0);
  const prompt = seenPrompts[promptIdx];
  const cwd = seenCwds[promptIdx];
  assert.match(prompt, /CONTRACT SPEC \(V1\)/);
  assert.ok(prompt.includes(criticalTail));
  assert.ok(prompt.includes('DSH_RULING_8822'));
  assert.ok(!prompt.includes('DSH_DOC_OMITTED_TAIL_1199'));
  assert.equal(fs.readFileSync(path.join(cwd, 'context-sources', `${docSrc.id}.txt`), 'utf8'), docBody);

  const sliceMatch = prompt.match(new RegExp(`SOURCE \\{[^\\n]*"id":"${docSrc.id}"[^\\n]*\\}\\n([\\s\\S]*?)\\nEND SOURCE ${docSrc.id}`));
  assert.ok(sliceMatch && Buffer.byteLength(sliceMatch[1], 'utf8') <= 512);

  const teamCtx = runtime.engine.contextForTeam(prep.id);
  // Astra P1 non-starvation + concurrency isolation: blocked long-goal task must not starve healthy sibling task reading docSrc.id
  const blockedPeer = await runtime.executeTool('engine_submit', {
    requestId: 'dsh-sub-p0-overflow',
    teamId: prep.id,
    memberId: prep.members[0].id,
    title: 'Blocked overflow task',
    goal: `Create blocked.mjs: ${'G'.repeat(15500)}`,
    writeScopes: ['blocked.mjs'],
    checks: [{ type: 'node_test', path: 'blocked.mjs', testScript: 'process.exit(0)' }],
    contract: { exports: [{ file: 'blocked.mjs', symbols: ['x'] }], requireBehavioralCheck: true },
  }, execCtx);
  const healthyPeer = await runtime.executeTool('engine_submit', {
    requestId: 'dsh-sub-p0-healthy-peer',
    teamId: prep.id,
    memberId: prep.members[0].id,
    title: 'Healthy peer sliced task',
    goal: 'Create peer.mjs in peer attempt',
    writeScopes: ['peer.mjs'],
    sourceIds: [docSrc.id],
    checks: [{ type: 'node_test', path: 'peer.mjs', testScript: 'process.exit(0)' }],
    contract: { exports: [{ file: 'peer.mjs', symbols: ['ok'] }], requireBehavioralCheck: true },
  }, execCtx);
  await runtime.engine.runDue();
  await waitUntil(() => runtime.engine.get(blockedPeer.taskId).state === 'blocked' && ['checked', 'failed'].includes(runtime.engine.get(healthyPeer.taskId).state), 10000, 'dsh non-starvation');
  assert.equal(runtime.engine.get(blockedPeer.taskId).budgetDetails?.code, 'CONTEXT_BUDGET_EXCEEDED');
  assert.equal(runtime.engine.get(healthyPeer.taskId).state, 'checked', JSON.stringify(runtime.engine.get(healthyPeer.taskId).verification));
  const peerSnap = runtime.engine.get(healthyPeer.taskId);
  assert.notEqual(peerSnap.cwd, cwd);
  assert.equal(fs.readFileSync(path.join(peerSnap.cwd, 'context-sources', `${docSrc.id}.txt`), 'utf8'), docBody);

  // Critical source exceeding budget must throw CONTEXT_BUDGET_EXCEEDED rather than silent truncation
  const hugeCrit = teamCtx.addSource({ label: 'huge', kind: 'document', critical: true, text: 'C'.repeat(9000) });
  assert.throws(
    () => teamCtx.buildPacket({ goal: 'Tiny', sourceIds: [hugeCrit.id], budgetBytes: 4096, optionalDocumentCapBytes: 512 }),
    err => err?.code === 'CONTEXT_BUDGET_EXCEEDED'
  );
});

test('v0.21.0 Phase 1 DSH P1-1 & P1-2: partial-order contracts, SQLite transaction serialization, exact 8 dist tools, describe_action & topology_assess', async t => {
  // 1. Cold-start bundled dist tool schemas (8 primary tools, slim engine_team description)
  assert.equal(primaryToolSchemas.length, 8);
  const bundledTeam = primaryToolSchemas.find(s => s.name === 'engine_team');
  assert.ok(bundledTeam && bundledTeam.description.length <= 500);
  assert.ok(bundledTeam.parameters.properties.action.enum.includes('describe_action'));
  assert.ok(bundledTeam.parameters.properties.action.enum.includes('topology_assess'));
  assert.ok(bundledTeam.parameters.properties.action.enum.includes('rebind_session'));

  // ActionRegistry checks on host='dsh' vs host='codex'
  assert.equal(validateActionPayload('rebind_session', { teamId: 't-1', sessionId: 'sess-1' }, { host: 'dsh' }).name, 'rebind_session');
  assert.throws(
    () => validateActionPayload('rebind_session', { teamId: 't-1', sessionId: 'sess-1' }, { host: 'codex' }),
    err => err?.code === 'UNSUPPORTED_HOST_ACTION'
  );
  assert.equal(validateActionPayload('overview', { teamId: 't-1', attentionOnly: true, cursor: 0, limit: 5 }, { host: 'dsh' }).name, 'overview');
  assert.throws(
    () => validateActionPayload('candidate_approve', { teamId: 't-1' }, { host: 'dsh' }),
    err => err?.code === 'MISSING_REQUIRED_PARAM' && /example:/i.test(err.message)
  );
  const compactDsh = buildCompactTeamDescription({ host: 'dsh' });
  const catalogDsh = listActionCatalog({ host: 'dsh' });
  const flatDsh = Object.values(catalogDsh.groups).flat();
  assert.ok(compactDsh.length < flatDsh.map(a => `${a.action}:${a.summary}:${a.requiredParams.join(',')}`).join('\n').length * 0.25);

  const dataDir = makeTempDir('dsh-v0210-p1-');
  t.after(() => safeRm(dataDir));
  const host = createFakeDshHost({ runner: async () => ({ text: 'ok' }) });
  const runtime = new DshSuperTeamsRuntime({ ctx: host.ctx, dataDir });
  t.after(() => runtime.close());
  const execCtx = { agent: host.rootAgent };

  // 2. Live DshSuperTeamsRuntime describe_action & topology_assess
  const fullCatalog = await runtime.executeTool('engine_team', { action: 'describe_action' }, execCtx);
  assert.ok(fullCatalog.totalActions >= 40);
  const prepDetail = await runtime.executeTool('engine_team', { action: 'describe_action', targetAction: 'prepare' }, execCtx);
  assert.equal(prepDetail.action, 'prepare');
  assert.ok(prepDetail.requiredParams.includes('tasks'));

  const directAssess = await runtime.executeTool('engine_team', {
    action: 'topology_assess',
    goal: 'Quick small change',
    tasks: [{ key: 'k1', member: 'dev', title: 'T1', goal: 'G1', writeScopes: ['a.mjs'] }],
  }, execCtx);
  assert.equal(directAssess.recommendedMode, 'direct-single');

  const dagAssess = await runtime.executeTool('engine_team', {
    action: 'topology_assess',
    topologyInput: {
      goal: 'Parallel modules',
      maxConcurrent: 3,
      tasks: [
        { key: 'k1', writeScopes: ['a.mjs'], contract: { exports: [{ file: 'a.mjs', symbols: ['a'] }] } },
        { key: 'k2', writeScopes: ['b.mjs'], contract: { exports: [{ file: 'b.mjs', symbols: ['b'] }] } },
      ],
    },
  }, execCtx);
  assert.equal(dagAssess.recommendedMode, 'multi-worker-dag');

  // 3. Partial-order A->B->C + static contract error checks + concurrent submit serialization
  const team = await runtime.executeTool('engine_team', {
    action: 'prepare',
    requestId: 'dsh-chain-1',
    name: 'DSH Chain',
    goal: 'Validate A->B->C',
    strictContracts: true,
    members: [
      { name: 'A', role: 'Dev', responsibility: 'Write' },
      { name: 'B', role: 'Dev', responsibility: 'Read' },
      { name: 'C', role: 'Dev', responsibility: 'Rewrite' },
    ],
    tasks: [
      { key: 'a', member: 'A', title: 'A', goal: 'Write shared', writeScopes: ['shared.mjs'], checks: [{ type: 'node_test', path: 'shared.mjs', testScript: 'process.exit(0)' }], contract: { exports: [{ file: 'shared.mjs', symbols: ['a'] }], requireBehavioralCheck: true } },
      { key: 'b', member: 'B', title: 'B', goal: 'Read shared', dependsOn: ['a'], writeScopes: ['read.mjs'], checks: [{ type: 'node_test', path: 'read.mjs', testScript: 'process.exit(0)' }], contract: { exports: [{ file: 'read.mjs', symbols: ['b'] }], readInterfaces: [{ file: 'shared.mjs', symbols: ['a'], contractSummary: 'returns ok' }], requireBehavioralCheck: true } },
      { key: 'c', member: 'C', title: 'C', goal: 'Extend shared', dependsOn: ['b'], writeScopes: ['shared.mjs'], checks: [{ type: 'node_test', path: 'shared.mjs', testScript: 'process.exit(0)' }], contract: { exports: [{ file: 'shared.mjs', symbols: ['a', 'c'] }], requireBehavioralCheck: true } },
    ],
  }, execCtx);
  assert.equal(team.planTasks.length, 3);

  assert.throws(
    () => validateContractSpec({ exports: [{ file: 'outside.mjs', symbols: ['x'] }] }, { writeScopes: ['inside.mjs'], checks: [{ type: 'node_test' }] }),
    err => err?.code === 'CONTRACT_EXPORT_OUT_OF_SCOPE'
  );
  assert.throws(
    () => validateContractSpec({ exports: [{ file: 'inside.mjs', symbols: ['x'] }], requireBehavioralCheck: true }, { writeScopes: ['inside.mjs'], checks: [{ type: 'file_exists', path: 'inside.mjs' }] }),
    err => err?.code === 'CONTRACT_BEHAVIORAL_CHECK_REQUIRED'
  );
  assert.throws(
    () => validateTeamContracts([
      { key: 'x1', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['a'] }] } },
      { key: 'x2', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['b'] }] } },
    ]),
    err => err?.code === 'CONTRACT_CONCURRENT_EXPORT_CONFLICT'
  );
  assert.throws(
    () => validateTeamContracts([
      { key: 'w', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['a'] }] } },
      { key: 'r', writeScopes: ['g.mjs'], contract: { readInterfaces: [{ file: 'f.mjs', symbols: ['a'], contractSummary: 'a' }] } },
    ]),
    err => err?.code === 'CONTRACT_UNORDERED_READ_WRITE'
  );
  assert.throws(
    () => compileContractPacket({ invariants: Array.from({ length: 12 }, (_, i) => `Inv ${i}: ${'Q'.repeat(350)}`) }, { maxBytes: 1024 }),
    err => err?.code === 'CONTRACT_PACKET_TOO_LARGE'
  );
  // Astra P0 counterexample + P1 case-collision defense
  assert.throws(
    () => validateTeamContracts([
      { key: 'a', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['f'] }] } },
      { key: 'b', writeScopes: ['f.mjs', 'g.mjs'], contract: { exports: [{ file: 'g.mjs', symbols: ['g'] }] } },
    ]),
    err => err?.code === 'CONTRACT_CONCURRENT_EXPORT_CONFLICT'
  );
  assert.throws(
    () => validateTeamContracts([
      { key: 'a', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['f'] }] } },
      { key: 'b', writeScopes: ['*'], contract: { exports: [{ file: 'g.mjs', symbols: ['g'] }] } },
    ]),
    err => err?.code === 'CONTRACT_CONCURRENT_EXPORT_CONFLICT'
  );
  assert.equal(validateTeamContracts([
    { key: 'a', writeScopes: ['f.mjs'], contract: { exports: [{ file: 'f.mjs', symbols: ['f'] }] } },
    { key: 'b', dependsOn: ['a'], writeScopes: ['f.mjs', 'g.mjs'], contract: { exports: [{ file: 'g.mjs', symbols: ['g'] }] } },
  ]).ok, true);
  assert.throws(
    () => validateTeamContracts([
      { key: 'a', writeScopes: ['src/API.mjs'], contract: { exports: [{ file: 'src/API.mjs', symbols: ['api'] }] } },
      { key: 'b', writeScopes: ['src/api.mjs'], contract: { exports: [{ file: 'src/api.mjs', symbols: ['api2'] }] } },
    ]),
    err => err?.code === 'CONTRACT_CONCURRENT_EXPORT_CONFLICT'
  );

  // Concurrent conflicting submit serialization in engine.store SQLite transaction
  const raceTeam = await runtime.executeTool('engine_team', {
    action: 'create',
    requestId: 'dsh-race-team',
    name: 'Race Team',
    goal: 'Verify SQLite BEGIN IMMEDIATE conflict handling',
    strictContracts: true,
    members: [
      { name: 'W1', role: 'Dev', responsibility: 'W1' },
      { name: 'W2', role: 'Dev', responsibility: 'W2' },
    ],
  }, execCtx);
  const submitConflict = (idx, memberId) => runtime.executeTool('engine_submit', {
    requestId: `dsh-race-${idx}`,
    teamId: raceTeam.id,
    memberId,
    title: `Race ${idx}`,
    goal: `Write dup.mjs #${idx}`,
    writeScopes: ['dup.mjs'],
    checks: [{ type: 'node_test', path: 'dup.mjs', testScript: 'process.exit(0)' }],
    contract: { exports: [{ file: 'dup.mjs', symbols: [`s${idx}`] }], requireBehavioralCheck: true },
  }, execCtx);
  const raceRes = await Promise.allSettled([
    submitConflict(1, raceTeam.members[0].id),
    submitConflict(2, raceTeam.members[1].id),
  ]);
  assert.equal(raceRes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(raceRes.filter(r => r.status === 'rejected').length, 1);
  assert.equal(runtime.engine.store.teamTasks(raceTeam.id).length, 1);
});

test('v0.21.0 Phase 1 Topology Router, Shared UI parity & helpers', () => {
  assert.equal(assessTaskTopology({ targetFiles: ['a.mjs', 'b.mjs'], estimatedContextBytes: 1000 }).recommendedMode, 'direct-single');
  assert.equal(assessTaskTopology({ tasks: [{ writeScopes: ['a.mjs'], contract: { exports: [{ file: 'a.mjs', symbols: ['a'] }] } }, { writeScopes: ['b.mjs'], contract: { exports: [{ file: 'b.mjs', symbols: ['b'] }] } }], maxConcurrent: 1 }).recommendedMode, 'lean-pipeline');
  const serialChainAssess = assessTaskTopology({
    tasks: [
      { key: 'a', writeScopes: ['a.mjs'], contract: { exports: [{ file: 'a.mjs', symbols: ['a'] }] } },
      { key: 'b', dependsOn: ['a'], writeScopes: ['b.mjs'], contract: { exports: [{ file: 'b.mjs', symbols: ['b'] }] } },
      { key: 'c', dependsOn: ['b'], writeScopes: ['c.mjs'], contract: { exports: [{ file: 'c.mjs', symbols: ['c'] }] } },
      { key: 'd', dependsOn: ['c'], writeScopes: ['d.mjs'], contract: { exports: [{ file: 'd.mjs', symbols: ['d'] }] } },
    ],
    maxConcurrent: 4,
  });
  assert.equal(serialChainAssess.metrics.independentDomains, 1);
  assert.equal(serialChainAssess.recommendedMode, 'lean-pipeline');

  assert.equal(splitGoalLines('Step1\nStep2。Step3'), 'Step1\nStep2\nStep3');
  const criteria = parseCriteriaLines('[signoff] Owner review\nAPI module', [{ id: 't-api', title: 'API module', state: 'checked' }]);
  assert.equal(criteria[0].verificationMode, 'human_signoff');
  assert.equal(criteria[1].taskId, 't-api');

  const validApprovals = filterValidCandidateApprovals([
    { id: 'a1', candidateId: 'c1' },
    { id: 'a2', candidateId: 'c1', revokedAt: '2026-01-01T00:00:00Z' },
  ], 'c1');
  assert.deepEqual(validApprovals.map(a => a.id), ['a1']);

  const rec = reconcileCandidateSelection({
    candidates: [{ id: 'c1', status: 'ready' }, { id: 'c2', status: 'published', assemblyMode: 'worktree' }],
    currentCandidateId: 'c1',
    previousCandidateCount: 1,
    currentApprovalId: 'a1',
    approvals: [{ id: 'a1', candidateId: 'c1' }],
  });
  assert.equal(rec.selectedCandidateId, 'c2');
  assert.equal(rec.selectedApprovalId, '');
  assert.match(formatCandidateLabel(rec.candidate, 1), /^C2 · c2 · published \(worktree\)$/);
  assert.equal(formatGovernanceSummary({ totalTokens: 2500, attemptsUsed: 1, config: { maxTeamTokensSoft: 10000 } }).pct, 25);

  const siblingSharedUi = path.resolve(REPO_ROOT, '..', 'superagent-engine-core', 'ui', 'delivery-panel-shared.js');
  if (fs.existsSync(siblingSharedUi)) {
    const localSha = createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, 'packages', 'super-teams', 'public', 'delivery-panel-shared.js'))).digest('hex');
    const coreSha = createHash('sha256').update(fs.readFileSync(siblingSharedUi)).digest('hex');
    assert.equal(localSha, coreSha);
  }
});

test('v0.21.0 Phase 1 UX: read-only preflight on nonexistent dshHome & full mock CLI lifecycle verifying real on-disk installed versions', t => {
  const missingHome = path.join(os.tmpdir(), `dsh-v0210-missing-${randomUUID()}`);
  t.after(() => safeRm(missingHome));

  const mockBin = makeTempDir('dsh-v0210-bin-');
  t.after(() => safeRm(mockBin));
  const mockLogic = path.join(mockBin, 'mock-dsh.mjs');
  fs.writeFileSync(mockLogic, [
    "import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';",
    'const args = process.argv.slice(2);',
    "const pIdx = args.indexOf('--profile');",
    "const pf = pIdx >= 0 ? args[pIdx + 1] : (process.env.DSH_PROFILE || 'desktop');",
    "const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');",
    "const mp = path.join(dshHome, 'profiles', pf, 'package.json');",
    "if (args[0] === '--version') { console.log('0.2.0-rc.4'); process.exit(0); }",
    "const m = JSON.parse(fs.readFileSync(mp, 'utf8'));",
    'm.dependencies ||= {}; m.dsh ||= {}; m.dsh.profile ||= {}; m.dsh.profile.bundles ||= [];',
    "if (args.includes('add')) {",
    '  const specs = args.slice(args.indexOf("add") + 1);',
    '  const pairs = [["@local/dsh-superagent-menu", specs[0]], ["@local/dsh-super-teams", specs[1]]];',
    '  for (const [pkgName, spec] of pairs) {',
    '    if (spec) m.dependencies[pkgName] = spec;',
    '    if (!m.dsh.profile.bundles.includes(pkgName)) m.dsh.profile.bundles.push(pkgName);',
    '  }',
    '  fs.writeFileSync(mp, JSON.stringify(m, null, 2) + "\\n");',
    '  process.exit(0);',
    '}',
    "if (args.includes('remove')) {",
    '  for (const pkgName of ["@local/dsh-superagent-menu", "@local/dsh-super-teams"]) {',
    '    delete m.dependencies[pkgName];',
    '    m.dsh.profile.bundles = m.dsh.profile.bundles.filter(x => x !== pkgName);',
    '  }',
    '  fs.writeFileSync(mp, JSON.stringify(m, null, 2) + "\\n");',
    '  process.exit(0);',
    '}',
  ].join('\n'), 'utf8');
  const mockCli = path.join(mockBin, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
  fs.writeFileSync(
    mockCli,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${mockLogic}" %*\r\n`
      : `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockLogic}" "$@"\n`,
    'utf8'
  );
  if (process.platform !== 'win32') fs.chmodSync(mockCli, 0o755);

  // 1. Read-only preflight on nonexistent dshHome must NOT create directory
  const missingPre = runPreflight({ dshHome: missingHome, profile: 'desktop', dshCli: mockCli });
  assert.equal(missingPre.ok, false);
  assert.equal(missingPre.readOnly, true);
  assert.equal(missingPre.readyToInstall, false);
  assert.equal(fs.existsSync(missingHome), false, 'runPreflight must not create nonexistent dshHome');

  const missingDoc = runDoctor({ dshHome: missingHome, profile: 'desktop', dshCli: mockCli });
  assert.equal(missingDoc.ok, false);
  assert.equal(missingDoc.readOnly, true);
  assert.equal(fs.existsSync(missingHome), false, 'runDoctor must not create nonexistent dshHome');

  // 2. Full mock CLI install -> verify -> preflight -> doctor -> uninstall lifecycle
  const liveHome = makeTempDir('dsh-v0210-home-');
  t.after(() => safeRm(liveHome));
  const profileDir = path.join(liveHome, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2) + '\n', 'utf8');

  const installerScript = path.join(REPO_ROOT, 'scripts', 'install.mjs');
  const commonEnv = { ...process.env, DSH_HOME: liveHome, DSH_PROFILE: 'desktop', DSH_CLI: mockCli };

  const pre1 = spawnSync(process.execPath, [installerScript, '--preflight', '--json'], { env: commonEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(pre1.status, 0, pre1.stderr || pre1.stdout);
  assert.equal(JSON.parse(pre1.stdout).checks.existingInstallation.installed, false);

  const inst = spawnSync(process.execPath, [installerScript, '--install', '--json'], { env: commonEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(inst.status, 0, inst.stderr || inst.stdout);

  const pre2 = spawnSync(process.execPath, [installerScript, '--preflight', '--json'], { env: commonEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(pre2.status, 0, pre2.stderr || pre2.stdout);
  const pre2Json = JSON.parse(pre2.stdout);
  assert.equal(pre2Json.checks.existingInstallation.installed, true);
  assert.ok(pre2Json.checks.existingInstallation.versions.superagent);
  assert.ok(pre2Json.checks.existingInstallation.versions.sharedCore);

  const doc = spawnSync(process.execPath, [installerScript, '--doctor', '--json'], { env: commonEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(doc.status, 0, doc.stderr || doc.stdout);
  const docJson = JSON.parse(doc.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.installation.ok, true);
  assert.equal(docJson.installedCore.ok, true);

  const uninst = spawnSync(process.execPath, [installerScript, '--uninstall', '--json'], { env: commonEnv, encoding: 'utf8', windowsHide: true });
  assert.equal(uninst.status, 0, uninst.stderr || uninst.stdout);
});
