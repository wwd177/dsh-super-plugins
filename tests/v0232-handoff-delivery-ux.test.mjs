import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { Engine } from '../packages/super-teams/src/engine/engine.mjs';
import { ContextStore } from '../packages/super-teams/src/engine/context.mjs';
import { buildInspection } from '../packages/super-teams/src/engine/overview.mjs';
import { DshAdapter } from '../packages/super-teams/src/engine/dsh-adapter.mjs';
import { createDshEngineRouter } from '../packages/super-teams/src/engine/dsh-http.mjs';
import { extractTotalTokens } from '../packages/super-teams/src/engine/core/src/budget-guard.mjs';
import {
  extractRequirementSegments,
  buildCriteriaDraft,
  evaluateGoalCriteria,
} from '../packages/super-teams/src/engine/core/src/goal-criteria.mjs';
import {
  parseCriteriaLines,
  formatGovernanceSummary,
  summarizeTaskAttempts,
  buildDeliveryTimeline,
} from '../packages/super-teams/public/delivery-panel-shared.js';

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

function initGitRepo(repoDir, files = { 'README.md': '# DSH Repo\n' }) {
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
      return [{ model: 'deepseek-test', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'] }];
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

const STORE_NORMALIZE_JS = `'use strict';
function normalize(rows) {
  if (!Array.isArray(rows)) return [];
  const winnerById = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.technical === true) continue;
    const id = typeof row.id === 'string' ? row.id : '';
    const shop = typeof row.shop === 'string' ? row.shop : '';
    const kind = row.kind === 'export' || row.kind === 'publish' ? row.kind : '';
    if (!id || !shop || !kind) continue;
    if (!winnerById.has(id)) {
      winnerById.set(id, { id, shop, kind });
    }
  }
  return [...winnerById.values()];
}
module.exports = { normalize };
`;

const STORE_VERIFY_NODE_TEST = `
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const fromBundle = createRequire(path.join(process.cwd(), 'entry.cjs'));
const core = fromBundle('./normalize.cjs');
const { summarize } = fromBundle('./summarize.cjs');
const e = (id, shop, kind, extra = {}) => ({ id, shop, kind, ...extra });
const total = (shops, exports, publishes, both) => ({ shops, exports, publishes, both });
const fixtures = [
  ['empty', [], [], total(0, 0, 0, 0)],
  ['technical and incomplete', [null, e('p', 'solo', 'publish', { technical: true }), e('', 'solo', 'export'), e('p', '', 'publish'), e('p', 'solo', 'preview')], [], total(0, 0, 0, 0)],
  ['valid after invalid', [e('1', 'north', 'publish', { technical: true }), e('1', 'south', 'export', { price: 42 }), e('1', 'east', 'publish'), e('2', 'south', 'publish')], [e('1', 'south', 'export'), e('2', 'south', 'publish')], total(1, 1, 1, 1)],
  ['identifier names', [e('__proto__', 'toString', 'publish'), e('constructor', '__proto__', 'export')], [e('__proto__', 'toString', 'publish'), e('constructor', '__proto__', 'export')], total(2, 1, 1, 0)],
];
for (const [name, rows, normalized, expected] of fixtures) {
  assert.deepEqual(core.normalize(rows), normalized, name + ' norm');
  assert.deepEqual(summarize(rows), expected, name + ' sum');
}
const upstreamPath = fromBundle.resolve('./normalize.cjs');
const summaryPath = fromBundle.resolve('./summarize.cjs');
const original = fromBundle.cache[upstreamPath].exports;
const signal = [e('x', 'sentinel', 'export'), e('y', 'sentinel', 'publish')];
let called = false;
const input = [];
fromBundle.cache[upstreamPath].exports = {
  normalize(rows) { assert.equal(rows, input); called = true; return signal; }
};
delete fromBundle.cache[summaryPath];
assert.deepEqual(fromBundle('./summarize.cjs').summarize(input), total(1, 1, 1, 1));
assert.equal(called, true);
fromBundle.cache[upstreamPath].exports = original;
`;

test('DSH Batch 1A: git-worktree dual-path handoff, nested dirs, multi-parent name collision & isolated contrast', async t => {
  const root = makeTempDir('dsh-v0232-b1a-');
  t.after(() => safeRm(root));
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, {
    'README.md': '# DSH Criteria\n',
    'tests/int.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('lint', () => assert.ok(true));\n",
  });
  const dataDir = path.join(root, 'data');

  const observedPrompts = new Map();
  const observedManifests = new Map();

  const adapter = createScriptedAdapter(async task => {
    observedPrompts.set(task.title, task.prompt);
    const depDir = path.join(task.cwd, 'dependencies');
    if (fs.existsSync(depDir)) {
      const m = {};
      for (const pid of fs.readdirSync(depDir)) {
        const p = path.join(depDir, pid, 'manifest.json');
        if (fs.existsSync(p)) m[pid] = JSON.parse(fs.readFileSync(p, 'utf8'));
      }
      observedManifests.set(task.title, m);
    }

    if (task.title === 'Store Normalize') {
      fs.writeFileSync(path.join(task.cwd, 'normalize.cjs'), STORE_NORMALIZE_JS, 'utf8');
    } else if (task.title === 'Store Summarize') {
      fs.writeFileSync(path.join(task.cwd, 'summarize.cjs'), `'use strict';
const { normalize } = require('./normalize.cjs');
function summarize(rows) {
  const clean = normalize(rows);
  const byShop = new Map();
  let exports = 0, publishes = 0;
  for (const r of clean) {
    let cur = byShop.get(r.shop);
    if (!cur) { cur = { hasExport: false, hasPublish: false }; byShop.set(r.shop, cur); }
    if (r.kind === 'export') { cur.hasExport = true; exports++; }
    if (r.kind === 'publish') { cur.hasPublish = true; publishes++; }
  }
  let both = 0;
  for (const cur of byShop.values()) if (cur.hasExport && cur.hasPublish) both++;
  return { shops: byShop.size, exports, publishes, both };
}
module.exports = { summarize };
`, 'utf8');
    } else if (task.title === 'Core Util') {
      fs.mkdirSync(path.join(task.cwd, 'packages', 'core'), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, 'packages', 'core', 'util.cjs'), `module.exports = { tag: () => 'core-pkg' };\n`, 'utf8');
    } else if (task.title === 'Shared Util') {
      fs.mkdirSync(path.join(task.cwd, 'packages', 'shared'), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, 'packages', 'shared', 'util.cjs'), `module.exports = { tag: () => 'shared-pkg' };\n`, 'utf8');
    } else if (task.title === 'App Report') {
      fs.mkdirSync(path.join(task.cwd, 'packages', 'app'), { recursive: true });
      fs.writeFileSync(path.join(task.cwd, 'packages', 'app', 'report.cjs'), `'use strict';
const coreUtil = require('../core/util.cjs');
const sharedUtil = require('../shared/util.cjs');
module.exports = { render: () => coreUtil.tag() + ':' + sharedUtil.tag() };
`, 'utf8');
    }
    return { status: 'completed', text: 'done' };
  });

  const engine = new Engine({ dataDir, contextStore: new ContextStore(path.join(dataDir, 'context')), adapter, maxConcurrent: 4 });
  await engine.initialize();
  t.after(() => engine.close());

  const team = engine.createTeam({
    requestId: 'dsh-b1a-gt',
    name: 'DSH Dual Path Team',
    goal: 'Dual path store & nested multi-parent modules',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    tasks: [
      { key: 'norm', title: 'Store Normalize', goal: 'Write normalize.cjs', member: 'Dev', writeScopes: ['normalize.cjs'], autoAccept: true, checks: [{ id: 'chk-norm', type: 'node_test', path: 'normalize.cjs', testScript: `require('./normalize.cjs');` }] },
      { key: 'sum', title: 'Store Summarize', goal: 'Write summarize.cjs', member: 'Dev', dependsOn: ['norm'], writeScopes: ['summarize.cjs'], autoAccept: true, checks: [{ id: 'chk-sum', type: 'node_test', path: 'summarize.cjs', testScript: STORE_VERIFY_NODE_TEST }] },
      { key: 'core', title: 'Core Util', goal: 'Write packages/core/util.cjs', member: 'Dev', writeScopes: ['packages/core/util.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'packages/core/util.cjs', testScript: `require('./packages/core/util.cjs');` }] },
      { key: 'shared', title: 'Shared Util', goal: 'Write packages/shared/util.cjs', member: 'Dev', writeScopes: ['packages/shared/util.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'packages/shared/util.cjs', testScript: `require('./packages/shared/util.cjs');` }] },
      {
        key: 'app',
        title: 'App Report',
        goal: 'Write packages/app/report.cjs',
        member: 'Dev',
        dependsOn: ['core', 'shared'],
        writeScopes: ['packages/app/report.cjs'],
        autoAccept: true,
        checks: [{
          type: 'node_test',
          path: 'packages/app/report.cjs',
          testScript: `const assert = require('node:assert/strict'); assert.equal(require('./packages/app/report.cjs').render(), 'core-pkg:shared-pkg');`,
        }],
      },
    ],
  });

  const tasks = team.tasks;
  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => {
    for (const tk of tasks) {
      const live = engine.get(tk.id);
      if (live.state === 'failed' || live.state === 'cancelled' || (live.state === 'blocked' && !['dependency', 'dependency-wait', 'write-scope-lock'].includes(live.blockReason))) {
        throw new Error(`Unexpected state ${live.state} (${live.blockReason}) on ${live.title}: ${live.error || JSON.stringify(live.verification)}`);
      }
    }
    return tasks.every(tk => engine.get(tk.id).state === 'accepted');
  }, 60000, 'dsh dual-path tasks accepted');

  const tNorm = engine.get(tasks[0].id);
  const tSum = engine.get(tasks[1].id);
  assert.equal(tSum.reworkCount ?? 0, 0);
  assert.match(observedPrompts.get('Store Summarize'), /ACCEPTED DEPENDENCY EVIDENCE \(GIT-WORKTREE DUAL PATHS\)/);
  const sumM = observedManifests.get('Store Summarize')[tNorm.id];
  assert.equal(sumM.artifacts[0].inWorktree, true);
  assert.equal(sumM.artifacts[0].repoPath, 'normalize.cjs');
  assert.equal(sumM.artifacts[0].importHint, './normalize.cjs');
  assert.equal(sumM.artifacts[0].snapshotPath, `dependencies/${tNorm.id}/artifacts/normalize.cjs`);
  assert.equal(sumM.artifacts[0].path, `dependencies/${tNorm.id}/artifacts/normalize.cjs`);

  const appM = observedManifests.get('App Report');
  assert.equal(appM[tasks[2].id].artifacts[0].importHint, '../core/util.cjs');
  assert.equal(appM[tasks[3].id].artifacts[0].importHint, '../shared/util.cjs');

  // Contrast with isolated mode
  const isoData = path.join(root, 'iso-data');
  const isoManifests = new Map();
  const isoPrompts = new Map();
  const isoAdapter = createScriptedAdapter(async task => {
    isoPrompts.set(task.title, task.prompt);
    const depDir = path.join(task.cwd, 'dependencies');
    if (fs.existsSync(depDir)) {
      const m = {};
      for (const pid of fs.readdirSync(depDir)) {
        const p = path.join(depDir, pid, 'manifest.json');
        if (fs.existsSync(p)) m[pid] = JSON.parse(fs.readFileSync(p, 'utf8'));
      }
      isoManifests.set(task.title, m);
    }
    if (task.title === 'Iso Up') fs.writeFileSync(path.join(task.cwd, 'mod.cjs'), 'module.exports = 1;\n', 'utf8');
    else fs.writeFileSync(path.join(task.cwd, 'consumer.cjs'), 'module.exports = 2;\n', 'utf8');
    return { status: 'completed', text: 'iso' };
  });
  const isoEngine = new Engine({ dataDir: isoData, contextStore: new ContextStore(path.join(isoData, 'context')), adapter: isoAdapter });
  await isoEngine.initialize();
  t.after(() => isoEngine.close());
  const isoC = isoEngine.createTeam({
    requestId: 'dsh-b1a-iso',
    name: 'DSH Iso',
    goal: 'Iso mode',
    workspaceMode: 'isolated',
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    tasks: [
      { key: 'u', title: 'Iso Up', goal: 'u', member: 'Dev', autoAccept: true, checks: [{ type: 'node_test', path: 'mod.cjs', testScript: `require('./mod.cjs');` }] },
      { key: 'd', title: 'Iso Down', goal: 'd', member: 'Dev', dependsOn: ['u'], autoAccept: true, checks: [{ type: 'node_test', path: 'consumer.cjs', testScript: `require('./consumer.cjs');` }] },
    ],
  });
  await isoEngine.teamControl(isoC.id, 'resume');
  await waitUntil(() => isoC.tasks.every(tk => isoEngine.get(tk.id).state === 'accepted'), 15000, 'dsh iso tasks');
  const isoDn = isoManifests.get('Iso Down')[isoC.tasks[0].id];
  assert.equal(isoDn.artifacts[0].repoPath, undefined);
  assert.equal(isoDn.artifacts[0].snapshotPath, `dependencies/${isoC.tasks[0].id}/artifacts/mod.cjs`);
  assert.ok(!isoPrompts.get('Iso Down').includes('GIT-WORKTREE DUAL PATHS'));
});

test('DSH Batch 1A: snapshot import failure triggers diagnoseSnapshotImportFailure and rework guidance', async t => {
  const root = makeTempDir('dsh-v0232-diag-');
  t.after(() => safeRm(root));
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, {
    'README.md': '# DSH Criteria\n',
    'tests/int.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('lint', () => assert.ok(true));\n",
  });
  const dataDir = path.join(root, 'data');

  let downAttempt = 0;
  let secondAttemptPrompt = '';
  const adapter = createScriptedAdapter(async task => {
    if (task.title === 'Up Mod') {
      fs.writeFileSync(path.join(task.cwd, 'normalize.cjs'), STORE_NORMALIZE_JS, 'utf8');
      return { status: 'completed', text: 'up' };
    }
    downAttempt++;
    if (downAttempt === 1) {
      const pid = fs.readdirSync(path.join(task.cwd, 'dependencies'))[0];
      fs.writeFileSync(path.join(task.cwd, 'summarize.cjs'), `const { normalize } = require('./dependencies/${pid}/artifacts/normalize.cjs');\nmodule.exports = { summarize: normalize };\n`, 'utf8');
    } else {
      secondAttemptPrompt = task.prompt;
      fs.writeFileSync(path.join(task.cwd, 'summarize.cjs'), `const { normalize } = require('./normalize.cjs');\nmodule.exports = { summarize: normalize };\n`, 'utf8');
    }
    return { status: 'completed', text: 'dn' };
  });

  const engine = new Engine({ dataDir, contextStore: new ContextStore(path.join(dataDir, 'context')), adapter, maxConcurrent: 4 });
  await engine.initialize();
  t.after(() => engine.close());

  const team = engine.createTeam({
    requestId: 'dsh-b1a-diag',
    name: 'DSH Snapshot Diag',
    goal: 'Diag snapshot import',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    tasks: [
      { key: 'up', title: 'Up Mod', goal: 'up', member: 'Dev', writeScopes: ['normalize.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'normalize.cjs', testScript: `require('./normalize.cjs');` }] },
      { key: 'dn', title: 'Down Consumer', goal: 'dn', member: 'Dev', dependsOn: ['up'], writeScopes: ['summarize.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'summarize.cjs', testScript: `require('./summarize.cjs').summarize([]);` }] },
    ],
  });

  const tasks = team.tasks;
  await engine.teamControl(team.id, 'resume');
  const [tUp, tDn] = tasks;
  await waitUntil(() => engine.get(tDn.id).state === 'failed', 15000, 'down fails verification');

  const failedDn = engine.get(tDn.id);
  assert.equal(failedDn.snapshotImportDiagnostic?.dependencyTaskId, tUp.id);
  assert.equal(failedDn.snapshotImportDiagnostic?.repoPath, 'normalize.cjs');
  assert.equal(failedDn.snapshotImportDiagnostic?.suggestedImportPath, './normalize.cjs');

  const reworked = engine.rework(tDn.id, { expectedRevision: failedDn.revision, feedback: '改用仓库路径导入' });
  assert.ok(reworked.reworkPriorFailures.some(f => f.type === 'snapshot_import_path' && f.error.includes('./normalize.cjs')));
  const insp = buildInspection(reworked);
  assert.ok(insp && typeof insp === 'object');
  assert.equal(reworked.reworkFeedback, '改用仓库路径导入');

  await waitUntil(() => engine.get(tDn.id).state === 'accepted', 15000, 'down accepted after rework');
  assert.match(secondAttemptPrompt, /normalize\.cjs/);
});

test('DSH Batch 1B P1 & P2: TEAM_CANCELLED guards, itemized criteria, unit/numeric/composite/signoff checks, DshSubagentAdapter write ordering & HTTP restart reset', async t => {
  const root = makeTempDir('dsh-v0232-b1b-');
  t.after(() => safeRm(root));
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, {
    'README.md': '# DSH Criteria\n',
    'tests/int.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('lint', () => assert.ok(true));\n",
  });
  const dataDir = path.join(root, 'data');

  const adapter = createScriptedAdapter(async task => {
    fs.writeFileSync(path.join(task.cwd, task.writeScopes[0]), `module.exports = { ok: true };\n`, 'utf8');
    return { status: 'completed', text: 'ok', usage: { total: { input_tokens: 150, output_tokens: 50 } } };
  });
  const engine = new Engine({ dataDir, contextStore: new ContextStore(path.join(dataDir, 'context')), adapter, maxConcurrent: 4 });
  await engine.initialize();
  t.after(() => engine.close());

  const created = engine.createTeam({
    requestId: 'dsh-b1b-main',
    name: 'DSH B1B Team',
    goal: '支持导出 CSV。支持导出 PDF。',
    workspaceMode: 'git-worktree',
    repoPath: repoDir,
    allowedRemoteRepos: ['org/repo'],
    budget: { maxTeamTokensSoft: 150 },
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    tasks: [{
      key: 'csv',
      title: 'Export CSV',
      goal: 'csv',
      member: 'Dev',
      writeScopes: ['csv.cjs'],
      autoAccept: true,
      checks: [{ id: 'chk-csv', type: 'node_test', path: 'csv.cjs', testScript: `require('./csv.cjs');` }],
    }],
  });
  const team = created;
  const csvTaskId = created.tasks[0].id;
  assert.equal(extractTotalTokens({ total: { input_tokens: 150, output_tokens: 50 } }), 200);
  assert.equal(extractTotalTokens({ total: 120 }), 120);

  await engine.teamControl(team.id, 'resume');
  await waitUntil(() => {
    const cur = engine.get(csvTaskId);
    if (['failed', 'blocked', 'cancelled'].includes(cur.state)) {
      throw new Error(`Unexpected state ${cur.state} on csvTask: ${cur.error}`);
    }
    return cur.state === 'checked';
  }, 20000, 'csv task checked');
  const postRunTeam = engine.getTeam(team.id);
  assert.equal(postRunTeam.budget.softLimitExceeded, true);
  assert.equal(postRunTeam.budget.totalTokens, 200);
  await engine.accept(csvTaskId, { expectedRevision: engine.get(csvTaskId).revision, reason: 'accept after soft budget review' });
  const csvTask = engine.get(csvTaskId);
  assert.equal(csvTask.verification.checks[0].id, 'chk-csv');

  // Freeze criteria first so candidates and approvals share the active criteria revision & gateHash
  const frozen = engine.freezeCriteria(team.id, {
    rawGoal: '支持导出 CSV。支持导出 PDF。',
    criteria: [
      { id: 'c-csv', requirementText: '支持导出 CSV。', verificationMode: 'check', taskId: csvTaskId, checkId: 'chk-csv', checkSpec: { type: 'node_test', path: 'csv.cjs' } },
      { id: 'c-pdf', requirementText: '支持导出 PDF。', verificationMode: 'check', checkId: 'chk-pdf' },
      { id: 'c-sign', requirementText: '人工签认', mandatory: true, verificationMode: 'human_signoff', signoffRole: 'maintainer' },
    ],
    dispositions: [{ segmentId: 'seg-2', action: 'merged_into_criterion', criterionId: 'c-pdf', reason: 'mapped' }],
    confirmedBy: 'qa',
  });

  const { candidate: candPub } = await engine.createCandidate(team.id, { targetRef: 'refs/heads/superagent/dsh-pub' });
  const apprPub = engine.approveCandidate(team.id, { candidateId: candPub.id, purpose: 'local_publish', branchName: 'superagent/dsh-pub' });
  await engine.delivery.publishCandidateLocal(team.id, { candidateId: candPub.id, approvalId: apprPub.id, branchName: 'superagent/dsh-pub' });

  const { candidate: candNamed } = await engine.createCandidate(team.id, {
    targetRef: 'refs/heads/superagent/dsh-named',
    integrationCheck: { id: 'lint-check', type: 'command_test', path: '.', command: 'node', args: ['--test', 'tests/int.test.mjs'] },
  });
  const apprNamedRemote = engine.approveCandidate(team.id, { candidateId: candNamed.id, purpose: 'remote_push', targetRef: 'refs/heads/superagent/dsh-named' });
  const apprNamedLocal = engine.approveCandidate(team.id, { candidateId: candNamed.id, purpose: 'local_publish', branchName: 'superagent/dsh-named' });
  const apprNamedPr = engine.approveCandidate(team.id, { candidateId: candNamed.id, purpose: 'draft_pr', targetRef: 'refs/heads/superagent/dsh-named' });
  const { candidate: candUnapproved } = await engine.createCandidate(team.id, { targetRef: 'refs/heads/superagent/dsh-unappr' });

  // Criteria evaluation checks
  engine.delivery.recordCriterionSignoff(team.id, { criterionId: 'c-sign', candidateId: candNamed.id, signer: 'bob' });

  const evNamed = evaluateGoalCriteria({
    frozenCriteria: frozen,
    candidate: candNamed,
    tasks: [csvTask],
    checkEvidence: engine.delivery._buildCheckEvidence(candNamed.integrationCheck, frozen, null, { candidate: candNamed, tasks: [csvTask] }),
    signoffs: engine.store.criteriaSignoffs(team.id),
  });
  assert.equal(evNamed.goalPassed, false);
  assert.ok(evNamed.itemResults.find(r => r.id === 'c-csv')?.satisfied === true);
  assert.ok(evNamed.missingMandatory.some(m => m.id === 'c-pdf'));
  assert.ok(!evNamed.missingMandatory.some(m => m.id === 'c-sign'));

  const evUnappr = evaluateGoalCriteria({
    frozenCriteria: frozen,
    candidate: candUnapproved,
    tasks: [csvTask],
    checkEvidence: engine.delivery._buildCheckEvidence(candUnapproved.integrationCheck, frozen, null, { candidate: candUnapproved, tasks: [csvTask] }),
    signoffs: engine.store.criteriaSignoffs(team.id),
  });
  assert.ok(evUnappr.missingMandatory.some(m => m.id === 'c-sign'), 'signoff isolated per candidate');

  // Cross-task (A, X) isolation: both A and B accepted, only B passed chk-only-b -> criterion (A, chk-only-b) MUST fail
  const taskOnlyB = {
    id: 'task-only-b', title: 'Task B', state: 'accepted',
    acceptance: { snapshotId: 'snap-b' },
    verification: { passed: true, status: 'passed', checks: [{ id: 'chk-only-b', type: 'node_test', path: 'b.cjs', passed: true }] },
  };
  const crossCand = { id: 'cand-cross', teamId: team.id, entries: [{ taskId: csvTaskId, snapshotId: csvTask.acceptance?.snapshotId ?? null }, { taskId: 'task-only-b', snapshotId: 'snap-b' }] };
  const crossCrit = { revision: 97, gateHash: 'g97', criteria: [{ id: 'c-ax', requirementText: 'A passes chk-only-b', mandatory: true, verificationMode: 'check', taskId: csvTaskId, checkId: 'chk-only-b' }], unmappedSegments: [] };
  const crossEval = evaluateGoalCriteria({
    frozenCriteria: crossCrit,
    candidate: crossCand,
    tasks: [csvTask, taskOnlyB],
    checkEvidence: engine.delivery._buildCheckEvidence(null, crossCrit, null, { candidate: crossCand, tasks: [csvTask, taskOnlyB] }),
    signoffs: [],
  });
  assert.equal(crossEval.goalPassed, false, 'Task B passing chk-only-b must NOT satisfy criterion (A, chk-only-b)');

  assert.equal(buildCriteriaDraft({ rawGoal: '延迟 30s 后提醒。', criteria: [{ id: 'c', requirementText: '延迟 130s 后提醒。', verificationMode: 'human_signoff' }] }).unmappedSegments.length, 1);
  assert.equal(buildCriteriaDraft({ rawGoal: '延迟 30s 后提醒', criteria: [{ id: 'c', requirementText: '延迟 30 秒后提醒', verificationMode: 'human_signoff' }] }).unmappedSegments.length, 0);
  const lines = parseCriteriaLines('导出 CSV 与 PDF\n工具栏改蓝', [{ id: 'tb', title: '工具栏改蓝', state: 'accepted' }]);
  assert.equal(lines[0].verificationMode, 'human_signoff');
  assert.equal(lines[1].taskId, 'tb');

  // Cancel & test TEAM_CANCELLED across endpoints + published idempotent replay
  const cancelledTeam = await engine.teamControl(team.id, 'cancel');
  assert.equal(cancelledTeam.team.control, 'cancel');
  const replay = await engine.delivery.publishCandidateLocal(team.id, { candidateId: candPub.id, approvalId: apprPub.id, branchName: 'superagent/dsh-pub' });
  assert.equal(replay.idempotentReplay, true);
  await assert.rejects(() => engine.mergeTeam(team.id, { apply: true, allowPartial: true, branchName: 'superagent/after-c' }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  await assert.rejects(() => engine.createCandidate(team.id, { targetRef: 'refs/heads/superagent/after-c2' }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  assert.throws(() => engine.approveCandidate(team.id, { candidateId: candUnapproved.id, purpose: 'local_publish', branchName: 'superagent/dsh-unappr' }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  await assert.rejects(() => engine.delivery.publishCandidateLocal(team.id, { candidateId: candNamed.id, approvalId: apprNamedLocal.id, branchName: 'superagent/dsh-named' }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  await assert.rejects(() => engine.pushCandidateRemote(team.id, { candidateId: candNamed.id, approvalId: apprNamedRemote.id, repo: 'org/repo', remoteUrl: 'https://github.com/org/repo.git', stableBranch: 'superagent/dsh-named' }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  await assert.rejects(() => engine.createPullRequestIdempotent(team.id, {
    deliveryStreamId: 's1', candidateId: candNamed.id, approvalId: apprNamedPr.id, repo: 'org/repo', headBranch: 'superagent/dsh-named', baseBranch: 'main', title: 'PR', draft: true,
    transport: { async createPullRequest() { throw new Error('must not execute'); } },
  }), e => e.code === 'TEAM_CANCELLED' && e.status === 409);
  const ing = engine.ingestRemoteFailureEvent(team.id, {
    deliveryStreamId: 's1', candidateId: candNamed.id, repo: 'org/repo', prNumber: 1, headSha: 'deadbeef', checkSignature: 'ci', failureSummary: 'err',
  });
  assert.equal(ing.teamCancelled, true);
  assert.equal(ing.createdNewRevision, false);

  // DshAdapter P2 #15: write tool event emitted before usage update within the same poll batch
  const observedOrder = [];
  let releaseChild;
  const mockRootAgent = {
    id: 'root-order-1',
    options: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
    session: { header: { cwd: root, origin: 'user' }, snapshotEvents: () => [] },
  };
  const mockEvents = [
    {
      type: 'tool/result',
      data: {
        name: 'write_file',
        usage: { inputTokens: 300, outputTokens: 100 },
      },
    },
  ];
  const agentMap = new Map([['root-order-1', mockRootAgent]]);
  const dshServices = {
    agents: {
      get: id => agentMap.get(id),
      list: () => [...agentMap.values()],
    },
    workingDirectory: { get: s => s?.header?.cwd ?? root },
    llm: {
      resolveModelInfo: async () => ({ reasoningEfforts: ['medium'], supportsReasoningEffort: true }),
      resolveCallConfig: async cfg => cfg,
      listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-reasoner'] }],
    },
    subagents: {
      getProvider: () => ({ name: 'spawn' }),
      rootOf: () => mockRootAgent,
      resolveMaxDepth: () => 2,
      interrupt: () => {},
      startActivation: async spec => {
        const cid = 'child-order-1';
        agentMap.set(cid, { id: cid, root: mockRootAgent, session: { header: { cwd: spec.cwd }, snapshotEvents: () => mockEvents } });
        return {
          childId: cid,
          messageId: 'msg-order-1',
          name: 'worker',
          result: new Promise(resolve => { releaseChild = resolve; })
            .then(() => ({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] })),
          dispose: async () => { agentMap.delete(cid); },
        };
      },
    },
    sessionQuery: { observeSession: async () => ({ events: mockEvents }) },
  };
  const dshAdapter = new DshAdapter({ ctx: { get: k => dshServices[k], ...dshServices } });
  const runHandle = await dshAdapter.start(
    { id: 't-ord', title: 'Order Test', prompt: 'test', cwd: root },
    {
      beforeExecute: async () => {},
      onIdentity: async () => {},
      onEvent: ev => observedOrder.push(ev.method),
    },
  );
  setTimeout(() => releaseChild(), 30);
  await runHandle.completion;
  await dshAdapter.close();
  const itemIdx = observedOrder.indexOf('item/completed');
  const usageIdx = observedOrder.indexOf('thread/tokenUsage/updated');
  assert.ok(itemIdx !== -1 && usageIdx !== -1 && itemIdx < usageIdx, `expected item/completed before tokenUsage, got ${JSON.stringify(observedOrder)}`);

  // DshHttp /api/changes returns new instanceId and reset: true on restart
  const r1 = createDshEngineRouter({ engine, contextStore: engine.contextStore, adapter });
  const s1 = http.createServer(r1.handler);
  await new Promise(ok => s1.listen(0, '127.0.0.1', ok));
  const c1 = await httpJson(`http://127.0.0.1:${s1.address().port}`, '/superagent-engine/api/changes?since=-1', { token: r1.token });
  s1.close();
  r1.dispose();
  assert.equal(c1.status, 200);
  const firstInstanceId = c1.body.instanceId;
  assert.ok(firstInstanceId);

  const r2 = createDshEngineRouter({ engine, contextStore: engine.contextStore, adapter });
  const s2 = http.createServer(r2.handler);
  await new Promise(ok => s2.listen(0, '127.0.0.1', ok));
  t.after(() => { r2.dispose(); s2.close(); });
  const c2 = await httpJson(`http://127.0.0.1:${s2.address().port}`, `/superagent-engine/api/changes?since=5&instanceId=${encodeURIComponent(firstInstanceId)}`, { token: r2.token });
  assert.equal(c2.status, 200);
  assert.notEqual(c2.body.instanceId, firstInstanceId);
  assert.equal(c2.body.reset, true);
});

test('DSH Batch 2: early goalCriteria in /api/teams/plan, mid-flight add preserves work & telemetry/budget separation (096274cf shape)', async t => {
  const root = makeTempDir('dsh-v0232-b2-');
  t.after(() => safeRm(root));
  const repoDir = path.join(root, 'repo');
  initGitRepo(repoDir, {
    'README.md': '# DSH Criteria\n',
    'tests/int.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('lint', () => assert.ok(true));\n",
  });
  const dataDir = path.join(root, 'data');

  let rwAttempt = 0;
  const adapter = createScriptedAdapter(async task => {
    const file = task.writeScopes[0];
    if (task.title === 'Worker One') {
      rwAttempt++;
      if (rwAttempt === 1) {
        fs.writeFileSync(path.join(task.cwd, file), 'module.exports = { v: 1 };\n', 'utf8');
        return { status: 'completed', text: 'first fail', usage: { inputTokens: 80000, cachedInputTokens: 10000, outputTokens: 10000, totalTokens: 90000 } };
      }
      fs.writeFileSync(path.join(task.cwd, file), 'module.exports = { v: 2 };\n', 'utf8');
      return { status: 'completed', text: 'second pass', usage: { inputTokens: 90000, cachedInputTokens: 30000, outputTokens: 20000, totalTokens: 110000 } };
    }
    fs.writeFileSync(path.join(task.cwd, file), 'module.exports = { ok: true };\n', 'utf8');
    return { status: 'completed', text: 'ok', usage: { inputTokens: 75000, cachedInputTokens: 25000, outputTokens: 14524, totalTokens: 89524 } };
  });

  const engine = new Engine({ dataDir, contextStore: new ContextStore(path.join(dataDir, 'context')), adapter, maxConcurrent: 4 });
  await engine.initialize();
  t.after(() => engine.close());

  const router = createDshEngineRouter({ engine, contextStore: engine.contextStore, adapter });
  const server = http.createServer(router.handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(() => { router.dispose(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const planRes = await httpJson(baseUrl, '/superagent-engine/api/teams/plan', {
    method: 'POST',
    token: router.token,
    body: {
      requestId: 'dsh-b2-early',
      name: 'DSH Early Plan',
      goal: '核心功能。集成验证。',
      workspaceMode: 'git-worktree',
      repoPath: repoDir,
      members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
      tasks: [
        { key: 'k1', title: 'Core', goal: 'core', member: 'Dev', writeScopes: ['core.cjs'], autoAccept: true, checks: [{ id: 'chk-1', type: 'node_test', path: 'core.cjs', testScript: `require('./core.cjs');` }] },
        { key: 'k2', title: 'Integration', goal: 'int', member: 'Dev', dependsOn: ['k1'], writeScopes: ['int.cjs'], autoAccept: true, checks: [{ id: 'chk-2', type: 'node_test', path: 'int.cjs', testScript: `require('./int.cjs');` }] },
      ],
      goalCriteria: {
        rawGoal: '核心功能。集成验证。',
        criteria: [
          { id: 'c1', requirementText: '核心功能。', verificationMode: 'check', taskKey: 'k1', checkId: 'chk-1' },
          { id: 'c2', requirementText: '集成验证。', verificationMode: 'check', taskKey: 'k2', checkId: 'chk-2' },
        ],
        confirmedBy: 'planner',
      },
    },
  });
  assert.equal(planRes.status, 201, JSON.stringify(planRes.body));
  assert.equal(planRes.body.goalCriteria.revision, 1);
  const dshEarlyTaskIds = planRes.body.planTasks.map(p => p.taskId);
  assert.equal(planRes.body.goalCriteria.criteria[0].taskId, dshEarlyTaskIds[0]);

  await engine.teamControl(planRes.body.id, 'resume');
  await waitUntil(() => dshEarlyTaskIds.every(id => engine.get(id).state === 'accepted'), 25000, 'dsh early tasks accepted');
  const c1 = await engine.createCandidate(planRes.body.id, { targetRef: 'refs/heads/superagent/dsh-early' });
  assert.equal(c1.candidate.goalEvaluation.goalPassed, true);

  engine.freezeCriteria(planRes.body.id, {
    rawGoal: '核心功能。集成验证。追加签认。',
    criteria: [...planRes.body.goalCriteria.criteria, { id: 'c3-late', requirementText: '追加签认。', mandatory: true, verificationMode: 'human_signoff' }],
    confirmedBy: 'user',
  });
  assert.equal(engine.get(dshEarlyTaskIds[0]).state, 'accepted');
  const c2 = await engine.createCandidate(planRes.body.id, { targetRef: 'refs/heads/superagent/dsh-mid' });
  assert.equal(c2.candidate.goalEvaluation.goalPassed, false);
  assert.deepEqual(c2.candidate.goalEvaluation.missingMandatory.map(m => m.id), ['c3-late']);

  // 096274cf telemetry shape
  const uxCreated = engine.createTeam({
    requestId: 'dsh-b2-096274cf',
    name: 'DSH 096274cf Shape',
    goal: 'Telemetry UX',
    members: [{ name: 'Dev', role: 'Dev', responsibility: 'Code' }],
    tasks: [
      { key: 'w1', title: 'Worker One', goal: 'v2', member: 'Dev', writeScopes: ['w1.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'w1.cjs', testScript: `if (require('./w1.cjs').v !== 2) throw new Error('need v2');` }] },
      { key: 'w2', title: 'Worker Two', goal: 'depends', member: 'Dev', dependsOn: ['w1'], writeScopes: ['w2.cjs'], autoAccept: true, checks: [{ type: 'node_test', path: 'w2.cjs', testScript: `require('./w2.cjs');` }] },
    ],
  });
  await engine.teamControl(uxCreated.id, 'resume');
  const [w1, w2] = uxCreated.tasks;
  await waitUntil(() => engine.get(w1.id).state === 'failed', 15000, 'w1 fails first');
  await new Promise(r => setTimeout(r, 60));
  engine.rework(w1.id, { expectedRevision: engine.get(w1.id).revision, feedback: 'Upgrade v2' });
  await waitUntil(() => engine.get(w1.id).state === 'accepted' && engine.get(w2.id).state === 'accepted', 15000, 'ux tasks accepted');

  const rawW1 = engine.store.get(w1.id);
  rawW1.startedAt = '2026-12-04T00:00:00.000Z';
  rawW1.durationMs = 30000;
  rawW1.finishedAt = '2026-12-04T00:01:38.000Z';
  rawW1.acceptance = { ...rawW1.acceptance, at: '2026-12-04T00:01:40.000Z' };
  rawW1.attemptTelemetryLedger[0].startedAt = '2026-12-04T00:00:00.000Z';
  rawW1.attemptTelemetryLedger[0].finishedAt = '2026-12-04T00:00:38.000Z';
  rawW1.attemptTelemetryLedger[0].durationMs = 38000;
  rawW1.reworkHistory[0].at = '2026-12-04T00:01:08.000Z';
  rawW1.attemptTelemetryLedger[1].startedAt = '2026-12-04T00:01:08.000Z';
  rawW1.attemptTelemetryLedger[1].finishedAt = '2026-12-04T00:01:38.000Z';
  rawW1.attemptTelemetryLedger[1].durationMs = 30000;
  engine.store.save(rawW1);

  const rawW2 = engine.store.get(w2.id);
  rawW2.startedAt = '2026-12-04T00:01:40.000Z';
  rawW2.durationMs = 20000;
  rawW2.finishedAt = '2026-12-04T00:02:00.000Z';
  rawW2.acceptance = { ...rawW2.acceptance, at: '2026-12-04T00:02:08.000Z' };
  rawW2.attemptTelemetryLedger[0].startedAt = '2026-12-04T00:01:40.000Z';
  rawW2.attemptTelemetryLedger[0].finishedAt = '2026-12-04T00:02:00.000Z';
  rawW2.attemptTelemetryLedger[0].durationMs = 20000;
  engine.store.save(rawW2);

  const telemRes = await httpJson(baseUrl, `/superagent-engine/api/teams/${encodeURIComponent(uxCreated.id)}/telemetry`, { token: router.token });
  assert.equal(telemRes.status, 200);
  assert.equal(telemRes.body.taskCount, 2);
  assert.equal(telemRes.body.totalAttempts, 3);
  assert.equal(telemRes.body.tokens.allTasks.totalTokens, 289524);
  assert.equal(telemRes.body.phaseTimings.workerCriticalPathMs, 50000);
  assert.equal(telemRes.body.actualDeliveryTiming.actualWallToAcceptanceMs, 128000);
  assert.ok(telemRes.body.actualDeliveryTiming.decisionWaitMs >= 50, `expected real event decisionWaitMs >= 50, got ${telemRes.body.actualDeliveryTiming.decisionWaitMs}`);

  const enriched = engine.getTeam(uxCreated.id);
  assert.equal(enriched.tasks[0].attemptHistory.length, 2);
  assert.equal(enriched.tasks[0].attemptHistory[0].decisionWaitMs, 30000);
  const gov = formatGovernanceSummary(enriched.budget || {}, enriched.telemetry);
  assert.equal(gov.budgetConfigured, false);
  assert.equal(gov.actualTokens, 289524);
  assert.ok(gov.summaryParts.some(s => s.includes('289,524')));
  assert.ok(gov.summaryParts.some(s => s.includes('关键路径估算 50s') && s.includes('128s')));
  assert.ok(gov.summaryParts.some(s => s.includes('预算：未设置')));

  const att = summarizeTaskAttempts(enriched.tasks[0]);
  assert.equal(att.totalAttempts, 2);
  assert.equal(att.totalTokens, 200000);

  const tl = buildDeliveryTimeline({
    team: planRes.body,
    tasks: dshEarlyTaskIds.map(id => engine.get(id)),
    goalCriteria: engine.getLatestCriteria(planRes.body.id),
    candidates: [c2.candidate],
  });
  assert.equal(tl.length, 4);
  assert.equal(tl[0].done, true);
  assert.equal(tl[1].done, true);
  assert.equal(tl[2].done, false);
});
