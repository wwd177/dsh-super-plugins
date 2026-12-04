import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Store } from './store.mjs';
import { ContextStore } from './context.mjs';
import { artifactFiles, commandTestSelfModificationConflict, hashArtifact, isBehavioralCheck, runStandaloneCheck, secureFile, validateCheck, validateTestSource, verifyArtifacts } from './verification.mjs';
import { freezeSnapshot, readSnapshot, verifySnapshot, copySnapshot, readSnapshotResult, readVerifiedFilePage } from './artifact-snapshots.mjs';
import { VALID_PRIORITIES, analyzeTaskGraph, rankReadyCandidates, serializeTaskGraph, taskScopesOverlap } from './scheduler.mjs';
import {
  exportCandidateForTesting,
  listCommitFiles,
  prepareAttemptWorktree,
  readVerifiedGitPatch,
  removeAttemptWorktree,
  runTeamMerge,
  storeGitPatch,
  treeContainsTopLevelPath,
  validateGitRepoSync,
} from './git-worktree.mjs';
import { CORE_VERSION } from './core/src/core-version.mjs';
import { buildRepoMap } from './core/src/repo-map.mjs';
import { createStallWatchdog } from './core/src/stall-watchdog.mjs';
import { normalizeTokenUsage, summarizeTeamTelemetry } from './core/src/telemetry.mjs';
import { DeliveryService } from './core/src/delivery-service.mjs';
import { freezeGoalCriteria } from './core/src/goal-criteria.mjs';
import { BudgetGuard, normalizeBudgetConfig } from './core/src/budget-guard.mjs';
import { killProcessTree, redactSecretsInText } from './core/src/process-isolation.mjs';
import { compileContractPacket, validateContractSpec, validateTeamContracts } from './core/src/contract-spec.mjs';
import { assessTaskTopology } from './core/src/topology-router.mjs';
import {
  assertFencingMatch,
  buildSafeCheckpointRecord,
  classifyAttemptFailure,
  computeArtifactDigest,
  computeAttemptPreimageHash,
  diagnoseSnapshotImportFailure,
  extractMinimalFailureDigest,
  verifySafeCheckpointRecord,
} from './core/src/attempt-fencing.mjs';
import { normalizeModelPolicy, resolveTaskRole, selectModelForAttempt } from './core/src/model-routing.mjs';
import {
  buildPolyglotCacheEnv,
  ensureNodeAncestorPool,
  inspectNodeAccelerationEligibility,
  prepareWorkspaceOverlayEnv,
} from './core/src/worktree-accel.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const clone = value => structuredClone(value);
const cleanSessionId = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const errorText = value => typeof value === 'string' ? value : value instanceof Error ? value.message : JSON.stringify(value);
const executing = new Set(['dispatching', 'running', 'pausing', 'cancelling']);
const MAX_AUTO_RECOVERY_TRIES = 12;
const teamPreserved = new Set(['accepted', 'checked', 'submitted', 'failed', 'cancelled', 'abandoned']);
const memberStatePriority = ['unknown', 'paused-unconfirmed', 'cancelled-unconfirmed', 'failed', 'running', 'dispatching', 'pausing', 'cancelling', 'submitted', 'checked', 'blocked', 'queued', 'paused', 'cancelled', 'accepted'];
const countsOf = tasks => tasks.reduce((counts, task) => { counts[task.state] = (counts[task.state] ?? 0) + 1; return counts; }, {});
const taskSummaryFields = ['id', 'title', 'teamId', 'memberId', 'sessionId', 'teamPauseOrigin', 'revision', 'state', 'blockReason', 'control', 'dependsOn', 'difficulty', 'priority', 'writeScopes', 'autoAccept', 'maxRetries', 'retryCount', 'nextRetryAt', 'workspaceMode', 'attemptStartCommit', 'revisionOfCandidateId', 'affectedTaskIds', 'cwd', 'threadId', 'turnId', 'attemptId', 'attemptGeneration', 'attemptPreimageHash', 'artifactDigest', 'escalatableFailureCount', 'escalationCount', 'lastFailureCategory', 'model', 'effort', 'modelReason', 'modelRouting', 'executionRole', 'checkpointResume', 'retryOnVerificationFailure', 'worktreeAcceleration', 'accelerationStatus', 'summary', 'error', 'runtimeError', 'completionStatus', 'executionUnresolved', 'reworkCount', 'reworkFeedback', 'attemptTelemetryLedger', 'reworkHistory', 'normalizedUsage', 'phaseTimings', 'acceptance', 'snapshotImportDiagnostic', 'startedAt', 'finishedAt', 'durationMs', 'usage', 'createdAt', 'updatedAt'];
const taskSummary = (task, liveActivity = null) => ({
  ...Object.fromEntries(taskSummaryFields.map(key => [key, task[key]])),
  ...(liveActivity ? { lastActivity: liveActivity } : {}),
});
function normalizePosixRelPath(value) {
  return String(value ?? '').trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}
function computeRepoImportHint(repoRelPath, writeScopes = []) {
  const cleanRepo = normalizePosixRelPath(repoRelPath);
  if (!cleanRepo) return null;
  if (Array.isArray(writeScopes) && writeScopes.length === 1) {
    const scope = normalizePosixRelPath(writeScopes[0]);
    if (scope && !scope.includes('*') && /\.[A-Za-z0-9]+$/.test(scope) && scope.includes('/')) {
      let rel = path.posix.relative(path.posix.dirname(scope), cleanRepo);
      if (!rel.startsWith('.')) rel = `./${rel}`;
      return rel;
    }
  }
  return `./${cleanRepo}`;
}
function buildDependencySections(manifests, { workspaceMode = 'isolated' } = {}) {
  if (!manifests.length) return [];
  const hasWorktreeRepoPaths = workspaceMode === 'git-worktree'
    && manifests.some(m => (m.artifacts ?? []).some(a => a.repoPath));
  const instructions = hasWorktreeRepoPaths
    ? '\n\nACCEPTED DEPENDENCY EVIDENCE (GIT-WORKTREE DUAL PATHS)\nEach following JSON line is one complete accepted upstream dependency record. Notice the two distinct path roles:\n1) PRODUCTION CODE IMPORTS: For any upstream module already committed in your Git worktree (`inWorktree: true` with `repoPath` / `importHint`), import/require it directly by its repository path relative to your code (e.g., `importHint`, resolving paths relative to `.` / your file inside this repo worktree). Clean export verification deletes `dependencies/`, so NEVER import or require `dependencies/<id>/artifacts/...` in product code or tests.\n2) VERIFICATION SNAPSHOT ONLY: `snapshotPath` (`dependencies/<id>/artifacts/...`, mirrored at `path` for compatibility) points to the read-only hash-verified evidence snapshot materialized only for your pre-run inspection and SHA-256 verification. Never import those snapshot paths in code.\n'
    : '\n\nACCEPTED DEPENDENCY EVIDENCE\nEach following JSON line is one complete dependency record. Read the complete files at these paths relative to this attempt workspace, verifying their SHA-256 against each record. The engine validates these same copied bytes before execution. These copies remain writable and are not a strong sandbox or an immutable store. Never fall back to parent live paths. Full results are also available through engine_evidence kind=result or CLI result using the referenced parent id; the bounded summary is not a semantic equivalence guarantee.\n';
  return [
    { id: 'dependencies:instructions', text: instructions },
    ...manifests.map(manifest => ({ id: `dependency:${manifest.id}`, text: JSON.stringify(manifest) + '\n' })),
  ];
}
function normalizeGoalCriteriaInput(rawInput, { teamGoal, plan = undefined } = {}) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('goalCriteria must be an object');
  }
  const rawGoal = rawInput.rawGoal !== undefined && rawInput.rawGoal !== null
    ? String(rawInput.rawGoal)
    : teamGoal;
  if (typeof rawGoal !== 'string' || !rawGoal.trim()) {
    throw new Error('goalCriteria.rawGoal must be a non-empty string');
  }
  const criteria = rawInput.criteria === undefined ? [] : rawInput.criteria;
  const dispositions = rawInput.dispositions === undefined ? [] : rawInput.dispositions;
  if (!Array.isArray(criteria) || criteria.length > 32) {
    throw new Error('goalCriteria.criteria must be an array of at most 32 items');
  }
  if (!Array.isArray(dispositions) || dispositions.length > 32) {
    throw new Error('goalCriteria.dispositions must be an array of at most 32 items');
  }
  const validKeys = plan ? new Set(plan.map(p => p.key)) : null;
  for (const item of criteria) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Each item in goalCriteria.criteria must be an object');
    }
    if (item.taskKey !== undefined && item.taskKey !== null) {
      if (typeof item.taskKey !== 'string' || !item.taskKey.trim()) {
        throw new Error('goalCriteria criterion taskKey must be a non-empty string');
      }
      if (!validKeys) {
        throw new Error('goalCriteria criterion taskKey requires tasks plan (use action=prepare)');
      }
      if (!validKeys.has(item.taskKey.trim())) {
        throw new Error(`Unknown taskKey "${item.taskKey}" in goalCriteria`);
      }
    }
  }
  const confirmedBy = typeof rawInput.confirmedBy === 'string' && rawInput.confirmedBy.trim()
    ? rawInput.confirmedBy.trim()
    : 'team-prepare';
  return { rawGoal, criteria, dispositions, confirmedBy };
}
function summarizeHostEvent(raw) {
  const method = raw?.method;
  const params = raw?.params ?? {};
  if (!method) return null;
  if (method === 'turn/started') return { text: '已启动执行回合', persist: true };
  if (method === 'turn/completed') return { text: `回合结束（${params.turn?.status ?? 'unknown'}）`, persist: true };
  if (method === 'adapter/interactiveRequestApproved') return { text: `已人工允许：${params.requestMethod ?? '审批请求'}`, persist: true };
  if (method === 'adapter/interactiveRequestDenied') return { text: `已拒绝交互请求：${params.requestMethod ?? '审批请求'}`, persist: true };
  if (method === 'thread/tokenUsage/updated') return { text: '已更新模型用量统计', persist: true };
  if (method === 'item/started' || method === 'item/completed') {
    const item = params.item ?? {};
    const type = item.type ?? 'step';
    const done = method === 'item/completed';
    if (type === 'commandExecution' || type === 'local_shell_call') {
      const cmd = Array.isArray(item.command) ? item.command.join(' ') : typeof item.command === 'string' ? item.command : '';
      return { text: `${done ? '完成命令' : '正在执行命令'}${cmd ? `：${cmd.slice(0, 120)}` : ''}`, persist: true };
    }
    if (type === 'fileChange' || type === 'patch') {
      return { text: done ? '已完成文件修改' : '正在修改文件', persist: true };
    }
    if (type === 'mcpToolCall' || type === 'toolCall') {
      const tool = item.tool ?? item.name ?? '';
      return { text: `${done ? '完成工具调用' : '正在调用工具'}${tool ? `：${tool}` : ''}`, persist: true };
    }
    if (type === 'agentMessage') {
      return { text: done ? '已输出阶段回复' : '正在撰写回复…', persist: done };
    }
    if (type === 'reasoning') {
      return { text: done ? '完成阶段思考' : '正在分析与推理…', persist: false };
    }
    return { text: `${done ? '完成步骤' : '进行中'}：${type}`, persist: true };
  }
  if (/Delta$|\/delta$/i.test(method)) return { text: null, persist: false };
  return { text: `宿主事件：${method}`, persist: true };
}
function bounded(text, maxBytes) {
  const bytes = Buffer.from(String(text));
  let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString('utf8'), bytes: bytes.length, truncated: end < bytes.length };
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function normalizeWorktreeAcceleration(raw) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { enabled: true, ecosystems: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('worktreeAcceleration must be boolean or an object');
  }
  const enabled = raw.enabled !== false;
  const ecosystems = Array.isArray(raw.ecosystems)
    ? [...new Set(raw.ecosystems.map(e => String(e ?? '').trim().toLowerCase()).filter(Boolean))]
    : [];
  for (const eco of ecosystems) {
    if (!['node', 'python', 'rust', 'go'].includes(eco)) {
      throw new Error(`Unsupported worktreeAcceleration ecosystem: ${eco}`);
    }
  }
  return enabled || ecosystems.length ? { enabled, ecosystems } : null;
}

function taskInput({ title, goal, dependsOn = [], sourceIds = [], difficulty = 'medium', checks = [], priority, writeScopes, autoAccept, maxRetries, revisionOfCandidateId, affectedTaskIds, contract, contextSliceMode, modelPolicy, executionRole, checkpointResume, retryOnVerificationFailure, worktreeAcceleration }) {
  if ([goal, title].some(value => typeof value !== 'string' || !value.trim())) throw new Error('requestId, title and goal are required');
  if (!['low', 'easy', 'medium', 'high', 'hard'].includes(difficulty)) throw new Error('Unsupported difficulty');
  if (!Array.isArray(dependsOn) || !Array.isArray(sourceIds) || !Array.isArray(checks)) throw new Error('Invalid task arrays');
  checks.forEach(validateCheck);
  const input = { title, goal, dependsOn, sourceIds, difficulty, checks };
  if (revisionOfCandidateId !== undefined && revisionOfCandidateId !== null) {
    if (typeof revisionOfCandidateId !== 'string' || !revisionOfCandidateId.trim() || revisionOfCandidateId.length > 100) {
      throw new Error('revisionOfCandidateId must be a non-empty string');
    }
    input.revisionOfCandidateId = revisionOfCandidateId.trim();
  }
  if (affectedTaskIds !== undefined && affectedTaskIds !== null) {
    if (!Array.isArray(affectedTaskIds) || affectedTaskIds.length > 32 || affectedTaskIds.some(id => typeof id !== 'string' || !id.trim())) {
      throw new Error('affectedTaskIds must be an array of up to 32 non-empty task IDs');
    }
    input.affectedTaskIds = [...new Set(affectedTaskIds.map(id => id.trim()))];
  }
  if (priority !== undefined) {
    if (!VALID_PRIORITIES.includes(priority)) throw new Error('Unsupported priority');
    input.priority = priority;
  }
  if (writeScopes !== undefined) {
    if (!Array.isArray(writeScopes) || writeScopes.length > 16 || writeScopes.some(scope => typeof scope !== 'string' || !scope.trim() || scope.length > 240 || scope.includes('\0') || scope.split(/[\\/]/).includes('..'))) {
      throw new Error('writeScopes must be an array of up to 16 safe non-empty relative path strings');
    }
    input.writeScopes = writeScopes.map(scope => scope.trim());
  }
  if (autoAccept !== undefined) {
    if (typeof autoAccept !== 'boolean') throw new Error('autoAccept must be boolean');
    if (autoAccept === true && !checks.some(check => check?.type === 'node_test')) {
      throw new Error('autoAccept=true requires at least one behavioral node_test check frozen in engine ContextStore; command_test and structural checks reach "checked" state and require explicit review/accept');
    }
    input.autoAccept = autoAccept;
  }
  if (maxRetries !== undefined) {
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) throw new Error('maxRetries must be an integer between 0 and 3');
    input.maxRetries = maxRetries;
  }
  if (contextSliceMode !== undefined && contextSliceMode !== null) {
    if (!['default', 'contract-first'].includes(contextSliceMode)) throw new Error('contextSliceMode must be "default" or "contract-first"');
    input.contextSliceMode = contextSliceMode;
  }
  if (modelPolicy !== undefined && modelPolicy !== null) {
    input.modelPolicy = normalizeModelPolicy(modelPolicy);
  }
  if (executionRole !== undefined && executionRole !== null) {
    if (!['planner', 'reviewer', 'integrator', 'worker'].includes(executionRole)) throw new Error('Unsupported executionRole');
    input.executionRole = executionRole;
  }
  if (checkpointResume !== undefined && checkpointResume !== null) {
    if (typeof checkpointResume !== 'boolean') throw new Error('checkpointResume must be boolean');
    input.checkpointResume = checkpointResume;
  }
  if (retryOnVerificationFailure !== undefined && retryOnVerificationFailure !== null) {
    if (typeof retryOnVerificationFailure !== 'boolean') throw new Error('retryOnVerificationFailure must be boolean');
    input.retryOnVerificationFailure = retryOnVerificationFailure;
  }
  const normalizedAccel = normalizeWorktreeAcceleration(worktreeAcceleration);
  if (normalizedAccel) input.worktreeAcceleration = normalizedAccel;
  if (contract !== undefined && contract !== null) {
    input.contract = validateContractSpec(contract, { writeScopes: input.writeScopes, checks: input.checks });
  }
  return input;
}
function materializeInlineChecks(checks, contextStore) {
  return checks.map(check => {
    if (check.type !== 'node_test' || typeof check.testScript !== 'string' || !check.testScript.trim()) return check;
    const saved = contextStore.addSource({
      text: check.testScript,
      kind: 'trusted-acceptance-test',
      label: `inline-node-test:${check.path}`.slice(0, 120),
    });
    const out = { type: 'node_test', path: check.path, sourceId: saved.id, sha256: saved.sha256 };
    if (check.id !== undefined) out.id = String(check.id).trim();
    if (check.timeoutMs !== undefined) out.timeoutMs = check.timeoutMs;
    return out;
  });
}
function validateSources({ sourceIds, checks }, contextStore, { allowInlineScript = false } = {}) {
  const known = new Set(contextStore?.listSources().map(source => source.id));
  if (sourceIds.some(id => !known.has(id))) throw new Error('Unknown source');
  for (const check of checks.filter(check => check.type === 'node_test')) {
    if (allowInlineScript && typeof check.testScript === 'string' && check.testScript.trim()) continue;
    if (!known.has(check.sourceId)) throw new Error('Unknown node_test source in task scope');
    validateTestSource(contextStore, check);
  }
}
function newTask(input, team, id = randomUUID()) {
  const task = {
    id,
    ...clone(input),
    ...(team?.workspaceMode === 'git-worktree' ? { workspaceMode: 'git-worktree' } : {}),
    revision: 0,
    state: 'queued',
    control: 'run',
    cwd: null,
    threadId: null,
    turnId: null,
    attemptId: null,
    attemptGeneration: 0,
    attemptPreimageHash: null,
    artifactDigest: null,
    escalatableFailureCount: 0,
    escalationCount: 0,
    lastFailureCategory: null,
    lastRetryDigest: null,
    lastSafeCheckpoint: null,
    model: null,
    effort: null,
    modelRouting: null,
    summary: null,
    verification: null,
    error: null,
    runtimeError: null,
    executionUnresolved: false,
    phaseTimings: null,
    normalizedUsage: null,
    eventLogStats: null,
    watchdogAlerts: [],
    attemptTelemetryLedger: [],
    reworkHistory: [],
    snapshotImportDiagnostic: null,
    createdAt: now(),
    updatedAt: now(),
  };
  if (team && team.control !== 'run') {
    task.control = team.control; task.state = team.control === 'pause' ? 'paused' : 'cancelled';
    if (team.control === 'pause') task.teamPauseOrigin = { teamId: team.id, priorControl: 'run' };
  }
  return task;
}
function teamPlan(tasks, members, globalContextStore = null, { strictContracts = false } = {}) {
  if (!Array.isArray(tasks) || tasks.length > 24) throw new Error('Plan tasks must be an array of up to 24 tasks');
  const names = new Set(members.map(member => member.name));
  if (tasks.length && names.size !== members.length) throw new Error('Plan member names must be unique');
  const allowed = new Set(['key', 'member', 'title', 'goal', 'dependsOn', 'difficulty', 'checks', 'priority', 'writeScopes', 'autoAccept', 'maxRetries', 'contract', 'contextSliceMode', 'modelPolicy', 'executionRole', 'checkpointResume', 'retryOnVerificationFailure', 'worktreeAcceleration']);
  const dependencies = new Map();
  const plan = Array.from(tasks, entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !allowed.has(key))) throw new Error('Invalid plan task fields');
    const { key, member } = entry;
    if (typeof key !== 'string' || !key.trim() || key.length > 100) throw new Error('Plan task key must have 1..100 characters');
    if (dependencies.has(key)) throw new Error(`Duplicate plan task key: ${key}`);
    if (!names.has(member)) throw new Error(`Unknown plan task member for ${key}`);
    const input = taskInput(entry);
    if (strictContracts) {
      validateContractSpec(input.contract ?? null, { writeScopes: input.writeScopes, checks: input.checks, strictBehavioral: true });
    }
    validateSources(input, globalContextStore, { allowInlineScript: true });
    if (new Set(input.dependsOn).size !== input.dependsOn.length) throw new Error(`Duplicate plan dependency for ${key}`);
    dependencies.set(key, input.dependsOn);
    return { key, member, ...input };
  });
  const visiting = new Set(), done = new Set();
  function visit(key) {
    if (done.has(key)) return;
    if (!dependencies.has(key)) throw new Error('Unknown plan task dependency');
    if (visiting.has(key)) throw new Error(`Cyclic plan dependency at ${key}`);
    visiting.add(key);
    for (const dependency of dependencies.get(key)) visit(dependency);
    visiting.delete(key); done.add(key);
  }
  for (const key of dependencies.keys()) visit(key);
  if (plan.some(item => item.contract)) {
    validateTeamContracts(plan);
  }
  return plan;
}

export class Engine extends EventEmitter {
  constructor({ dataDir, adapter, contextStore, maxConcurrent = 2, packetBudgetBytes = 16384, resultBudgetBytes = 4096, retryBaseDelayMs = 1500, allowedRemoteRepos = null, nodePoolPopulator = null }) {
    super();
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error('maxConcurrent must be a positive integer');
    this.dataDir = path.resolve(dataDir); this.adapter = adapter; this.contextStore = contextStore;
    this.maxConcurrent = maxConcurrent; this.packetBudgetBytes = packetBudgetBytes; this.resultBudgetBytes = resultBudgetBytes;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.nodePoolPopulator = typeof nodePoolPopulator === 'function' ? nodePoolPopulator : null;
    this.handles = new Map(); this.closed = false; this.closingPromise = null;
    this.recoveryInFlight = new Map();
    this.teamContexts = new Map();
    this.verifying = new Map();
    this.finishing = new Map();
    this.liveActivity = new Map();
    this.attemptExecutionEnvs = new Map();
    this.attemptTelemetry = new Map();
    this.deliveryPublishLocks = new Map();
    this.budgetGuard = null;
    this.delivery = new DeliveryService({
      engine: this,
      runStandaloneCheck,
      validateCheck,
      isBehavioralCheck,
      allowedRepos: allowedRemoteRepos,
    });
  }
  registerNodePoolPopulator(fn) {
    this.nodePoolPopulator = typeof fn === 'function' ? fn : null;
  }
  async provisionNodePool({ repoPath, pmName = null, pmVersion = 'unknown', populatePoolFn = null, readOnly = true } = {}) {
    this._ready();
    const elig = inspectNodeAccelerationEligibility(repoPath);
    if (!elig.supported) return elig;
    const poolKeyInfo = pmName ? { ...elig.poolKey, pmName, pmVersion } : elig.poolKey;
    return ensureNodeAncestorPool({
      dataDir: this.dataDir,
      repoPath,
      poolKeyInfo,
      workspaces: elig.workspaces,
      populatePoolFn: populatePoolFn ?? this.nodePoolPopulator,
      readOnly,
    });
  }
  setMaxConcurrent(value) {
    this._ready();
    if (!Number.isInteger(value) || value < 1 || value > 8) throw new Error('maxConcurrent must be an integer between 1 and 8');
    this.maxConcurrent = value;
    const file = path.join(this.dataDir, 'engine-settings.json');
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, maxConcurrent: value, updatedAt: now() }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    this.emit('change', { type: 'settings-updated', maxConcurrent: value });
    this.runDue().catch(() => {});
    return { maxConcurrent: value };
  }
  archiveTeam(id, archived = true) {
    if (typeof archived !== 'boolean') throw new Error('archived must be boolean');
    const team = this._team(id);
    team.archived = archived;
    this._saveTeam(team, archived ? 'team-archived' : 'team-unarchived');
    return this.getTeam(id);
  }
  bindTeamSession(id, sessionId, { onlyIfUnbound = false, verifyOnline = false, actor = 'unknown' } = {}) {
    const cleanTarget = cleanSessionId(sessionId);
    if (!cleanTarget || cleanTarget.length > 180) throw new Error('Valid sessionId is required');
    if (verifyOnline && this.adapter && !this.adapter.mockRunner && typeof this.adapter.resolveRootAgent === 'function') {
      const onlineRoot = this.adapter.resolveRootAgent(cleanTarget);
      if (!onlineRoot) {
        throw Object.assign(
          new Error(`目标聊天会话（${cleanTarget}）当前不在线，拒绝将团队重绑到离线或不存在的会话`),
          { code: 'SESSION_UNAVAILABLE', requestedSessionId: cleanTarget }
        );
      }
    }

    let previousSessionId = null;
    let rebound = false;
    const wokenTaskIds = [];
    const preservedExplicitTaskIds = [];
    const wokenChanges = [];
    const blockingStates = new Set(['dispatching', 'running', 'pausing', 'cancelling', 'unknown', 'paused-unconfirmed', 'cancelled-unconfirmed']);
    const terminalWakeExcluded = new Set(['accepted', 'cancelled', 'abandoned', 'failed', 'submitted', 'checked']);

    this.store.transaction(() => {
      const team = this._team(id);
      previousSessionId = cleanSessionId(team.sessionId);
      if (onlyIfUnbound && previousSessionId && previousSessionId !== cleanTarget) {
        return;
      }
      const teamTasks = this.store.teamTasks(id);
      const sameTarget = previousSessionId === cleanTarget;
      if (!sameTarget) {
        const blocking = teamTasks.filter(t => executing.has(t.state) || t.executionUnresolved || blockingStates.has(t.state));
        if (blocking.length > 0) {
          throw Object.assign(
            new Error(`存在 ${blocking.length} 项执行中或未决任务，拒绝切换团队会话绑定（冲突任务：${blocking.map(t => t.id).join(', ')}）`),
            { code: 'REBIND_CONFLICT', blockingTaskIds: blocking.map(t => t.id) }
          );
        }
        team.sessionId = cleanTarget;
        team.revision = (team.revision ?? 0) + 1;
        team.updatedAt = now();
        this.store.saveTeam(team);
        rebound = true;
      }

      for (const task of teamTasks) {
        if (terminalWakeExcluded.has(task.state)) continue;
        const cleanTaskSid = cleanSessionId(task.sessionId);
        const isExplicit = task.sessionBinding === 'explicit' || (!task.sessionBinding && cleanTaskSid && cleanTaskSid !== previousSessionId);
        if (isExplicit && cleanTaskSid !== cleanTarget) {
          preservedExplicitTaskIds.push(task.id);
          continue;
        }
        let mutated = false;
        if (task.sessionId !== null || task.sessionBinding !== 'inherit') {
          task.sessionId = null;
          task.sessionBinding = 'inherit';
          mutated = true;
        }
        const isSessionBlocked = task.state === 'blocked' && (task.blockReason === 'session-unavailable' || task.blockCode === 'SESSION_UNAVAILABLE');
        if (isSessionBlocked && task.control === 'run' && !task.executionUnresolved) {
          task.state = 'queued';
          task.blockReason = null;
          delete task.blockCode;
          task.error = null;
          task.runtimeError = null;
          wokenTaskIds.push(task.id);
          mutated = true;
        }
        if (mutated) {
          wokenChanges.push(this._writeChange(task, isSessionBlocked ? 'session-rebound-woken' : 'session-binding-normalized', {
            actor,
            previousSessionId,
            sessionId: cleanTarget,
          }));
        }
      }
    });

    if (rebound) {
      const afterTeam = this._team(id);
      this.emit('change', { teamId: afterTeam.id, revision: afterTeam.revision, type: 'team-session-bound', control: afterTeam.control, previousSessionId, sessionId: cleanTarget });
    }
    for (const change of wokenChanges) this.emit('change', change);
    if (wokenTaskIds.length > 0) this.runDue().catch(() => {});

    return {
      ...this.getTeam(id),
      rebound,
      previousSessionId,
      wokenTaskIds,
      preservedExplicitTaskIds,
    };
  }
  async initialize({ connectInBackground = false } = {}) {
    if (this.store) return this;
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dataDir = fs.realpathSync(this.dataDir);
    this.store = new Store(this.dataDir);
    this.budgetGuard = new BudgetGuard({ store: this.store });
    try {
      for (const task of this.store.tasks()) {
        if (task.threadId && task.executionKind !== 'native') this.adapter.authorizeThread?.(task.threadId);
        if (executing.has(task.state)) {
          task.state = 'unknown'; task.executionUnresolved = true;
          task.error = 'Engine restarted with unresolved execution; inspect before any retry';
          this._save(task, 'restart-unknown');
        }
      }
      await this._syncTeamIntents();
      // Local state and the dashboard remain available while the host handshakes.
      this.initialConnection = (async () => {
        try { await this.adapter.connect(); this.connectionError = null; }
        catch (error) { this.connectionError = error.message; }
      })();
      if (!connectInBackground) await this.initialConnection;
      this.timer = setInterval(() => { this.runDue().catch(error => this.emit('diagnostic', { error: error.message })); }, 250);
      this.timer.unref();
      return this;
    } catch (error) { this.store.close(); this.store = null; throw error; }
  }
  _ready() { if (!this.store || this.closed) throw new Error('Engine is not open'); }
  _task(id) { this._ready(); const task = this.store.get(id); if (!task) throw new Error('Task not found'); return task; }
  _team(id) { this._ready(); const team = this.store.team(id); if (!team) throw new Error('Team not found'); return team; }
  _assertNoActiveDeliveryPublish(teamId, actionLabel = 'modify team scope') {
    if (!teamId || !this.deliveryPublishLocks.has(teamId)) return;
    const holder = this.deliveryPublishLocks.get(teamId);
    throw Object.assign(
      new Error(`Team ${teamId} has a delivery publish (${holder?.label ?? 'publish'}) currently committing to Git; retry ${actionLabel} after publish completes`),
      { code: 'TEAM_DELIVERY_IN_PROGRESS', status: 409, teamId, holder },
    );
  }
  acquireDeliveryPublishLock(teamId, { mode = 'full', label = 'publish' } = {}) {
    if (!teamId) throw new Error('teamId is required to acquire delivery publish lock');
    if (this.deliveryPublishLocks.has(teamId)) {
      const holder = this.deliveryPublishLocks.get(teamId);
      throw Object.assign(
        new Error(`Team ${teamId} already has an active delivery publish in progress (concurrent branch publish already exists: ${holder?.label ?? 'publish'})`),
        { code: 'TEAM_DELIVERY_IN_PROGRESS', status: 409, teamId, holder },
      );
    }
    const token = randomUUID();
    this.deliveryPublishLocks.set(teamId, { token, mode, label, at: now() });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cur = this.deliveryPublishLocks.get(teamId);
      if (cur?.token === token) this.deliveryPublishLocks.delete(teamId);
    };
  }
  contextForTeam(teamId) {
    this._team(teamId);
    if (!this.teamContexts.has(teamId)) this.teamContexts.set(teamId, new ContextStore(path.join(this.contextStore.rootDir, 'teams', teamId)));
    return this.teamContexts.get(teamId);
  }
  _contextForTask(task) { return task.teamId ? this.contextForTeam(task.teamId) : this.contextStore; }
  _mayRun(task) { return task.control === 'run' && (!task.teamId || this.store.team(task.teamId)?.control === 'run'); }
  _saveTeam(team, type) {
    team.revision++; team.updatedAt = now(); this.store.saveTeam(team);
    this.emit('change', { teamId: team.id, revision: team.revision, type, control: team.control });
  }
  assessTopology(input = {}) {
    this._ready();
    const payload = input && typeof input === 'object' ? input : {};
    return assessTaskTopology({
      ...payload,
      maxConcurrent: payload.maxConcurrent ?? payload.maxInFlight ?? this.maxConcurrent,
    });
  }
  createTeam({ requestId, name, goal, members, tasks, sessionId, workspaceMode = 'isolated', repoPath, budget, allowedRemoteRepos, contextSliceMode, prefixCacheMode, autoRepoMap, strictContracts, modelPolicy, checkpointResume, retryOnVerificationFailure, worktreeAcceleration, goalCriteria }) {
    this._ready();
    if ([requestId, name, goal].some(value => typeof value !== 'string' || !value.trim())) throw new Error('Team requestId, name and goal are required');
    if (name.length > 200 || goal.length > 16000) throw new Error('Team name or goal exceeds the supported length');
    if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 180)) throw new Error('Invalid sessionId');
    if (!['isolated', 'git-worktree'].includes(workspaceMode)) throw new Error('workspaceMode must be "isolated" or "git-worktree"');
    if (contextSliceMode !== undefined && contextSliceMode !== null && !['default', 'contract-first'].includes(contextSliceMode)) {
      throw new Error('contextSliceMode must be "default" or "contract-first"');
    }
    if (prefixCacheMode !== undefined && prefixCacheMode !== null && !['legacy', 'stable-first'].includes(prefixCacheMode)) {
      throw new Error('prefixCacheMode must be "legacy" or "stable-first"');
    }
    if (autoRepoMap !== undefined && autoRepoMap !== null && typeof autoRepoMap !== 'boolean') {
      throw new Error('autoRepoMap must be boolean');
    }
    if (strictContracts !== undefined && strictContracts !== null && typeof strictContracts !== 'boolean') {
      throw new Error('strictContracts must be boolean');
    }
    if (checkpointResume !== undefined && checkpointResume !== null && typeof checkpointResume !== 'boolean') {
      throw new Error('checkpointResume must be boolean');
    }
    if (retryOnVerificationFailure !== undefined && retryOnVerificationFailure !== null && typeof retryOnVerificationFailure !== 'boolean') {
      throw new Error('retryOnVerificationFailure must be boolean');
    }
    const normalizedModelPolicy = modelPolicy !== undefined && modelPolicy !== null ? normalizeModelPolicy(modelPolicy) : null;
    const normalizedAccel = normalizeWorktreeAcceleration(worktreeAcceleration);
    let normalizedBudget = null;
    if (budget !== undefined && budget !== null) normalizedBudget = normalizeBudgetConfig(budget);
    let cleanAllowedRepos = null;
    if (allowedRemoteRepos !== undefined && allowedRemoteRepos !== null) {
      if (!Array.isArray(allowedRemoteRepos)) throw new Error('allowedRemoteRepos must be an array');
      cleanAllowedRepos = allowedRemoteRepos.map(r => String(r).trim()).filter(Boolean);
    }
    let gitRepo = null;
    if (workspaceMode === 'git-worktree') {
      gitRepo = validateGitRepoSync(repoPath, this.dataDir);
    } else if (repoPath !== undefined && repoPath !== null && String(repoPath).trim() !== '') {
      throw new Error('repoPath is only supported when workspaceMode="git-worktree"');
    }
    if (!Array.isArray(members) || members.length < 1 || members.length > 12 || members.some(member => !member || ['name', 'role', 'responsibility'].some(key => typeof member[key] !== 'string' || !member[key].trim()) || member.name.length > 100 || member.role.length > 200 || member.responsibility.length > 8000)) throw new Error('Team requires 1..12 members with bounded name, role and responsibility');
    const input = {
      name,
      goal,
      members: members.map(({ name, role, responsibility }) => ({ name, role, responsibility })),
      ...(workspaceMode === 'git-worktree' ? { workspaceMode, repoPath: gitRepo.repoPath } : {}),
    };
    const plan = tasks === undefined ? undefined : teamPlan(tasks, input.members, this.contextStore, { strictContracts: strictContracts === true });
    const normalizedGoalCriteria = goalCriteria !== undefined && goalCriteria !== null
      ? normalizeGoalCriteriaInput(goalCriteria, { teamGoal: goal, plan })
      : null;
    const fingerprint = hash(JSON.stringify(canonical({
      ...(plan === undefined ? input : { ...input, tasks: plan }),
      ...(normalizedBudget ? { budget: normalizedBudget } : {}),
      ...(cleanAllowedRepos ? { allowedRemoteRepos: cleanAllowedRepos } : {}),
      ...(contextSliceMode !== undefined && contextSliceMode !== null ? { contextSliceMode } : {}),
      ...(prefixCacheMode !== undefined && prefixCacheMode !== null ? { prefixCacheMode } : {}),
      ...(autoRepoMap !== undefined && autoRepoMap !== null ? { autoRepoMap } : {}),
      ...(strictContracts !== undefined && strictContracts !== null ? { strictContracts } : {}),
      ...(normalizedModelPolicy ? { modelPolicy: normalizedModelPolicy } : {}),
      ...(checkpointResume !== undefined && checkpointResume !== null ? { checkpointResume } : {}),
      ...(retryOnVerificationFailure !== undefined && retryOnVerificationFailure !== null ? { retryOnVerificationFailure } : {}),
      ...(normalizedAccel ? { worktreeAcceleration: normalizedAccel } : {}),
      ...(normalizedGoalCriteria ? { goalCriteria: normalizedGoalCriteria } : {}),
    })));
    const prior = this.store.teamRequest(requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error('Team requestId already used with different parameters');
      return this.getTeam(prior.teamId);
    }
    const cleanSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const initialRepoMap = autoRepoMap === true && gitRepo
      ? buildRepoMap({ repoPath: gitRepo.repoPath, baseCommit: gitRepo.baseCommit })
      : null;
    const team = {
      id: randomUUID(),
      requestId,
      ...clone(input),
      ...(gitRepo ? { workspaceMode: 'git-worktree', repoPath: gitRepo.repoPath, baseCommit: gitRepo.baseCommit, baseBranch: gitRepo.baseBranch } : { workspaceMode: 'isolated' }),
      ...(cleanAllowedRepos ? { allowedRemoteRepos: cleanAllowedRepos } : {}),
      ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
      ...(contextSliceMode !== undefined && contextSliceMode !== null ? { contextSliceMode } : {}),
      ...(prefixCacheMode !== undefined && prefixCacheMode !== null ? { prefixCacheMode } : {}),
      ...(autoRepoMap !== undefined && autoRepoMap !== null ? { autoRepoMap } : {}),
      ...(initialRepoMap ? { repoMap: initialRepoMap } : {}),
      ...(strictContracts !== undefined && strictContracts !== null ? { strictContracts } : {}),
      ...(normalizedModelPolicy ? { modelPolicy: normalizedModelPolicy } : {}),
      ...(checkpointResume !== undefined && checkpointResume !== null ? { checkpointResume } : {}),
      ...(retryOnVerificationFailure !== undefined && retryOnVerificationFailure !== null ? { retryOnVerificationFailure } : {}),
      ...(normalizedAccel ? { worktreeAcceleration: normalizedAccel } : {}),
      members: input.members.map(member => ({ id: randomUUID(), ...member })),
      control: 'pause',
      revision: 1,
      createdAt: now(),
      updatedAt: now(),
    };
    let planned = [];
    let teamStore = null;
    let taskIds = new Map();
    if (plan !== undefined) {
      taskIds = new Map(plan.map(({ key }) => [key, randomUUID()]));
      const memberIds = new Map(team.members.map(({ name, id }) => [name, id]));
      const ensureTeamStore = () => {
        if (!teamStore) {
          teamStore = new ContextStore(path.join(this.contextStore.rootDir, 'teams', team.id));
          this.teamContexts.set(team.id, teamStore);
        }
        return teamStore;
      };
      team.planTasks = plan.map(({ key, member }) => ({ key, taskId: taskIds.get(key), memberId: memberIds.get(member) }));
      planned = plan.map(({ key, member, dependsOn, ...fields }) => {
        const hasNodeTests = fields.checks?.some(c => c.type === 'node_test');
        let resolvedChecks = fields.checks;
        if (hasNodeTests) {
          const store = ensureTeamStore();
          resolvedChecks = materializeInlineChecks(fields.checks, store);
          for (const c of resolvedChecks) {
            if (c.type === 'node_test' && c.sourceId) {
              const teamKnown = new Set(store.listSources().map(s => s.id));
              if (!teamKnown.has(c.sourceId)) {
                const globalMeta = this.contextStore.listSources().find(s => s.id === c.sourceId);
                const full = this.contextStore.readSource(c.sourceId, { limit: 16385 });
                store.addSource({ text: full.text, label: globalMeta.label, kind: globalMeta.kind, critical: globalMeta.critical });
              }
            }
          }
        }
        const resolvedFields = { ...fields, checks: resolvedChecks };
        if (hasNodeTests) validateSources(resolvedFields, ensureTeamStore());
        const created = newTask({
          ...resolvedFields, teamId: team.id, memberId: memberIds.get(member), dependsOn: dependsOn.map(key => taskIds.get(key)),
        }, team, taskIds.get(key));
        created.sessionId = null;
        created.sessionBinding = 'inherit';
        return created;
      });
    }
    let frozenGoalCriteria = null;
    if (normalizedGoalCriteria) {
      const resolvedCriteria = normalizedGoalCriteria.criteria.map(crit => {
        const { taskKey, ...rest } = crit;
        if (taskKey !== undefined && taskKey !== null) {
          const mappedId = taskIds.get(taskKey.trim());
          if (!mappedId) throw new Error(`Unknown taskKey "${taskKey}" in goalCriteria`);
          if (rest.taskId && rest.taskId !== mappedId) {
            throw new Error(`goalCriteria criterion specifies conflicting taskKey "${taskKey}" and taskId "${rest.taskId}"`);
          }
          return { ...rest, taskId: mappedId };
        }
        return rest;
      });
      frozenGoalCriteria = freezeGoalCriteria({
        teamId: team.id,
        rawGoal: normalizedGoalCriteria.rawGoal,
        criteria: resolvedCriteria,
        dispositions: normalizedGoalCriteria.dispositions,
        confirmedBy: normalizedGoalCriteria.confirmedBy,
        priorRevision: 0,
      });
      team.criteriaRevision = frozenGoalCriteria.revision;
      team.criteriaGateHash = frozenGoalCriteria.gateHash;
    }
    let changes;
    try {
      changes = this.store.transaction(() => {
        this.store.saveTeam(team);
        if (frozenGoalCriteria) this.store.saveGoalCriteria(frozenGoalCriteria);
        if (normalizedBudget) this.budgetGuard.configureTeamBudget(team.id, normalizedBudget);
        this.store.addTeamRequest(requestId, fingerprint, team.id);
        return planned.map(task => this._writeChange(task, 'submitted-to-queue'));
      });
    } catch (error) {
      if (teamStore) {
        this.teamContexts.delete(team.id);
        try {
          fs.rmSync(teamStore.rootDir, { recursive: true, force: true });
          const teamsParent = path.join(this.contextStore.rootDir, 'teams');
          if (fs.existsSync(teamsParent) && fs.readdirSync(teamsParent).length === 0) fs.rmdirSync(teamsParent);
        } catch {}
      }
      throw error;
    }
    this.emit('change', { teamId: team.id, revision: team.revision, type: 'team-created', control: team.control });
    for (const change of changes) this.emit('change', change);
    return this.getTeam(team.id);
  }
  getTeam(id) {
    const team = this._team(id);
    const rawTasks = this.store.teamTasks(id);
    const nonHostEventsById = this._collectTeamNonHostEvents(rawTasks);
    const tasks = rawTasks.map(task => {
      const attemptHistory = this._buildTaskAttemptHistory(task, nonHostEventsById.get(task.id) ?? []);
      return {
        ...taskSummary(task, this.liveActivity.get(task.id) ?? null),
        ...(attemptHistory.length > 0 ? { attemptHistory } : {}),
      };
    });
    const graph = serializeTaskGraph(analyzeTaskGraph(rawTasks));
    const members = team.members.map(member => {
      const assigned = tasks.filter(task => task.memberId === member.id);
      const state = memberStatePriority.find(state => assigned.some(task => task.state === state)) ?? assigned[0]?.state ?? 'unassigned';
      const active = assigned.filter(task => executing.has(task.state) || task.executionUnresolved);
      const representative = active.length === 1 ? active[0] : active.length > 1 ? null : assigned.filter(task => task.state === state).at(-1);
      return { ...member, taskIds: assigned.map(task => task.id), activeTaskIds: active.map(task => task.id), tasks: assigned, state, model: representative?.model ?? null, effort: representative?.effort ?? null };
    });
    return {
      ...team,
      coreVersion: CORE_VERSION,
      archived: Boolean(team.archived),
      members,
      tasks,
      counts: countsOf(tasks),
      graph,
      goalCriteria: this.store.latestGoalCriteria(id),
      candidates: this.store.teamCandidates(id),
      approvals: this.store.teamApprovals(id),
      publishIntents: this.store.teamPublishIntents(id),
      prLinks: this.store.teamPrLinks(id),
      remotePushIntents: this.store.teamRemotePushIntents(id),
      prCreateIntents: this.store.teamPrCreateIntents(id),
      deliveryStreams: this.store.teamDeliveryStreams(id),
      envRecipes: this.store.teamEnvRecipes(id),
      budget: this.budgetGuard ? this.budgetGuard.getLedger(id) : null,
      telemetry: this._buildTeamTelemetry(team, rawTasks, nonHostEventsById),
    };
  }
  getTeamGraph(id) {
    this._team(id);
    return serializeTaskGraph(analyzeTaskGraph(this.store.teamTasks(id)));
  }
  listTeams() {
    this._ready(); const counts = this.store.teamStateCounts();
    return this.store.teams().map(({ id, name, control, archived, workspaceMode, baseCommit, lastMerge, revision, createdAt, updatedAt, members }) => ({ id, name, control, archived: Boolean(archived), workspaceMode: workspaceMode ?? 'isolated', ...(baseCommit ? { baseCommit } : {}), ...(lastMerge ? { lastMerge } : {}), revision, createdAt, updatedAt, memberCount: members.length, counts: counts.get(id) ?? {} }));
  }
  async teamControl(id, action) {
    let team = this._team(id);
    if (!['pause', 'resume', 'cancel'].includes(action)) throw new Error('Unsupported team control action');
    if (team.control === 'cancel' && action !== 'cancel') throw new Error('Cancelled teams cannot be resumed or paused');
    if (action === 'cancel') {
      const releaseCancelLock = this.acquireDeliveryPublishLock(id, { mode: 'cancel', label: 'team_control_cancel' });
      try {
        team = this._team(id);
        if (team.control !== 'cancel') {
          team.control = 'cancel';
          this._saveTeam(team, `team-control-${action}`);
        }
      } finally {
        releaseCancelLock();
      }
    } else if (team.control !== 'cancel') {
      team.control = action === 'resume' ? 'run' : action;
      this._saveTeam(team, `team-control-${action}`);
    }
    const outcomes = await this._applyTeamIntent(id, false);
    if (action === 'resume') this.runDue().catch(() => {});
    return { team: this.getTeam(id), outcomes };
  }
  async _applyTeamIntent(id, background) {
    const outcomes = [];
    let team = this._team(id);
    for (const original of this.store.teamTasks(id)) {
      let quickAction;
      if (!teamPreserved.has(original.state)) {
        if (team.control === 'pause' && original.control === 'run') quickAction = 'pause';
        if (team.control === 'cancel' && original.control !== 'cancel') quickAction = 'cancel';
        if (team.control === 'run' && original.control === 'pause' && original.teamPauseOrigin?.teamId === id && !(background && original.executionUnresolved)) quickAction = 'resume';
      }
      if (!quickAction) { outcomes.push({ taskId: original.id, status: 'skipped' }); continue; }
      const task = this.store.get(original.id);
      team = this._team(id);
      let action;
      if (!teamPreserved.has(task.state)) {
        if (team.control === 'pause' && task.control === 'run') action = 'pause';
        if (team.control === 'cancel' && task.control !== 'cancel') action = 'cancel';
        if (team.control === 'run' && task.control === 'pause' && task.teamPauseOrigin?.teamId === id && !(background && task.executionUnresolved)) action = 'resume';
      }
      if (!action) { outcomes.push({ taskId: task.id, status: 'skipped' }); continue; }
      try { await this.control(task.id, action, { teamId: id }); outcomes.push({ taskId: task.id, status: 'applied' }); }
      catch (error) { outcomes.push({ taskId: task.id, status: 'failed', error: error.message }); }
    }
    return outcomes;
  }
  async _syncTeamIntents() { for (const team of this.store.teams()) await this._applyTeamIntent(team.id, true); }
  _writeChange(task, type, detail) {
    if (task.state !== 'blocked' && !(task.state === 'paused' && task.blockReason === 'same_error_breaker')) task.blockReason = null;
    if (task.state !== 'blocked') delete task.blockCode;
    task.updatedAt = now(); task.revision++;
    this.store.save(task);
    const event = this.store.event(task.id, { type, at: task.updatedAt, state: task.state, blockReason: task.blockReason ?? null, error: task.error ?? null, attemptId: task.attemptId, ...detail });
    return { taskId: task.id, revision: task.revision, seq: event.seq, type, state: task.state };
  }
  _save(task, type, detail = {}) {
    const change = this.store.transaction(() => this._writeChange(task, type, detail));
    this.emit('change', change);
    return clone(task);
  }
  submit({ requestId, teamId, memberId, sessionId, ...fields }) {
    this._ready();
    if (typeof requestId !== 'string' || !requestId.trim()) throw new Error('requestId, title and goal are required');
    if (sessionId !== undefined && sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 180)) throw new Error('Invalid sessionId');
    const input = taskInput(fields);
    let team;
    if (teamId !== undefined || memberId !== undefined) {
      if (typeof teamId !== 'string' || typeof memberId !== 'string') throw new Error('teamId and memberId must be supplied together');
      team = this._team(teamId);
      if (!team.members.some(member => member.id === memberId)) throw new Error('Member does not belong to team');
      Object.assign(input, { teamId, memberId });
    }
    const fingerprint = hash(JSON.stringify(canonical(input)));
    const quickPrior = this.store.request(requestId);
    if (quickPrior) {
      if (quickPrior.fingerprint !== fingerprint) throw new Error('requestId already used with different parameters');
      return this.get(quickPrior.taskId);
    }
    const targetContext = this._contextForTask(input);
    if (input.checks.some(c => c.type === 'node_test' && typeof c.testScript === 'string')) {
      input.checks = materializeInlineChecks(input.checks, targetContext);
    }
    validateSources(input, targetContext);

    const outcome = this.store.transaction(() => {
      const prior = this.store.request(requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error('requestId already used with different parameters');
        return { existingTaskId: prior.taskId };
      }
      const liveTeam = teamId !== undefined ? this._team(teamId) : null;
      if (liveTeam?.control === 'cancel') throw new Error('Cancelled teams cannot accept new tasks');
      if (teamId) this._assertNoActiveDeliveryPublish(teamId, 'submit a new team task');
      if (liveTeam?.strictContracts) {
        validateContractSpec(input.contract ?? null, { writeScopes: input.writeScopes, checks: input.checks, strictBehavioral: true });
      }
      if (input.revisionOfCandidateId) {
        if (!liveTeam || liveTeam.workspaceMode !== 'git-worktree') throw new Error('revisionOfCandidateId requires a workspaceMode="git-worktree" team');
        const parentCand = this.store.candidate(input.revisionOfCandidateId);
        if (!parentCand || parentCand.teamId !== liveTeam.id) throw new Error(`Parent candidate not found in team: ${input.revisionOfCandidateId}`);
      }
      for (const id of input.dependsOn) if (this._task(id).teamId !== teamId) throw new Error('Dependencies must belong to the same team or legacy scope');
      const task = newTask(input, liveTeam);
      const cleanTaskSession = cleanSessionId(sessionId);
      const cleanTeamSession = cleanSessionId(liveTeam?.sessionId);
      if (liveTeam) {
        if (cleanTaskSession && cleanTaskSession !== cleanTeamSession) {
          task.sessionId = cleanTaskSession;
          task.sessionBinding = 'explicit';
        } else {
          task.sessionId = null;
          task.sessionBinding = 'inherit';
        }
        const activeTeamTasks = this.store.teamTasks(teamId).filter(t => !['cancelled', 'abandoned'].includes(t.state));
        if (task.contract || activeTeamTasks.some(t => t.contract)) {
          validateTeamContracts([...activeTeamTasks, task]);
        }
        if (this.nativeCoordinator?.list(teamId).some(binding => binding.role === 'member' && binding.memberId === memberId)) {
          task.executionKind = 'native';
        }
      } else if (cleanTaskSession) {
        task.sessionId = cleanTaskSession;
        task.sessionBinding = 'explicit';
      } else {
        task.sessionBinding = 'unbound';
      }
      this.store.addRequest(requestId, fingerprint, task.id);
      const change = this._writeChange(task, 'submitted-to-queue');
      return { task, change };
    });

    if (outcome.existingTaskId) return this.get(outcome.existingTaskId);
    this.emit('change', outcome.change);
    return clone(outcome.task);
  }
  list() {
    this._ready();
    return this.store.tasks().map(task => taskSummary(task, this.liveActivity.get(task.id) ?? null));
  }
  get(id) {
    const task = this._task(id);
    const live = this.liveActivity.get(id);
    const attemptHistory = this._buildTaskAttemptHistory(task, this._collectNonHostEventsForTask(id));
    return {
      ...task,
      attemptHistory,
      ...(live ? { lastActivity: live } : {}),
    };
  }
  unresolvedTasks() { this._ready(); return this.store.unresolvedTasks(); }
  status(unresolved = this.unresolvedTasks()) {
    this._ready();
    const pending = unresolved.filter(task => task.executionUnresolved && !executing.has(task.state));
    const isStopped = task =>
      Boolean(task.attemptId && task.recoveryTerminal?.attemptId === task.attemptId) ||
      Boolean(task.attemptId && task.recovery?.attemptId === task.attemptId && (task.recovery.exhausted === true || (task.recovery.tries ?? 0) >= MAX_AUTO_RECOVERY_TRIES));
    const hasIdentity = task => Boolean(task.threadId && (task.turnId || (task.executionKind === 'native' && task.nativeMarker)));
    const uninspectable = pending.filter(task => !hasIdentity(task));
    const exhausted = pending.filter(task => hasIdentity(task) && isStopped(task));
    const eligible = pending.filter(task => hasIdentity(task) && !isStopped(task));
    const errors = pending.filter(task => task.recovery?.error).sort((a, b) => b.recovery.at.localeCompare(a.recovery.at));
    return {
      maxConcurrent: this.maxConcurrent,
      activeSlots: unresolved.length,
      pendingReconciliations: pending.length,
      uninspectableReconciliations: uninspectable.length,
      exhaustedReconciliations: exhausted.length,
      recovering: this.recoveryInFlight.size,
      nextRecoveryAt: eligible.length ? new Date(Math.min(...eligible.map(task => task.recovery?.nextAt ?? Date.now()))).toISOString() : null,
      lastRecoveryError: errors[0]?.recovery.error ?? null,
      recoveryErrorCount: errors.length,
      connectionError: this.connectionError ?? null,
    };
  }
  events(id, { after = 0, limit = 100 } = {}) {
    this._task(id);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('Invalid event page');
    const items = this.store.events(id, after, limit);
    return { items, nextAfter: items.at(-1)?.seq ?? after };
  }
  async result(id, { offset = 0, limit = 8192 } = {}) {
    const task = this._task(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 4 || limit > 65536) throw new Error('Invalid result page');
    if (!task.resultFile) return { text: '', offset, nextOffset: null, totalBytes: 0 };
    const page = task.acceptance?.snapshotId
      ? await readSnapshotResult({ root: path.join(this.dataDir, 'artifact-snapshots'), id: task.acceptance.snapshotId, offset, limit })
      : await readVerifiedFilePage({ filename: secureFile(this.dataDir, task.resultFile), sha256: task.resultSha256, offset, limit });
    if (page.sha256 !== task.resultSha256) throw new Error('Stored result hash mismatch');
    return page;
  }
  async runDue() {
    this._ready();
    if (this.pumping) { this.pumpAgain = true; return this.pumping; }
    this.pumping = (async () => {
      do {
        this.pumpAgain = false;
        await this._syncTeamIntents(); if (this.closed) return;
        this._recoverDue(); await this._pump();
      } while (this.pumpAgain && !this.closed);
    })();
    try { await this.pumping; }
    finally {
      this.pumping = null;
      if (this.pumpAgain && !this.closed) { this.pumpAgain = false; this.runDue().catch(() => {}); }
    }
  }
  async _pump() {
    const allTasks = this.store.tasks();
    const byId = new Map(allTasks.map(task => [task.id, task]));
    const teamControlMap = new Map(this.store.teams().map(team => [team.id, team.control]));
    const mayRunSnap = task => task.control === 'run' && (!task.teamId || teamControlMap.get(task.teamId) === 'run');
    const nowMs = Date.now();
    for (const task of allTasks) {
      if (!['queued', 'blocked'].includes(task.state) || !mayRunSnap(task)) continue;
      if (task.dependsOn.every(id => byId.get(id)?.state === 'accepted')) continue;
      const dependencyReason = task.dependsOn.some(id => byId.get(id)?.state === 'abandoned') ? 'dependency-abandoned' : 'dependency';
      if (task.state !== 'blocked' || task.blockReason !== dependencyReason) {
        task.state = 'blocked'; task.blockReason = dependencyReason; task.error = null;
        byId.set(task.id, this._save(task, 'dependency-wait'));
      }
    }
    const candidates = allTasks.filter(task => {
      if (!['queued', 'blocked'].includes(task.state) || !mayRunSnap(task)) return false;
      if (!task.dependsOn.every(id => byId.get(id)?.state === 'accepted')) return false;
      if (task.nextRetryAt && task.nextRetryAt > nowMs) return false;
      if (task.state === 'blocked' && task.blockReason === 'preflight' && task.conflictDependencyVersions) {
        const currentDeps = task.dependsOn.map(id => ({ id, snapshotId: byId.get(id)?.acceptance?.snapshotId ?? null }));
        if (JSON.stringify(canonical(currentDeps)) === JSON.stringify(canonical(task.conflictDependencyVersions))) return false;
      }
      return true;
    });
    if (!candidates.length) return;
    if (allTasks.filter(task => executing.has(task.state) || task.executionUnresolved).length >= this.maxConcurrent) return;
    const ordered = rankReadyCandidates(candidates, allTasks);
    let defaultModels;
    try { defaultModels = await this.adapter.models(); this.connectionError = null; }
    catch (error) { defaultModels = []; this.connectionError = error.message; }
    if (this.closed) return;
    const sessionModelsCache = new Map();
    const scopedTeams = new Set(
      allTasks
        .filter(item => !['cancelled', 'abandoned'].includes(item.state) && item.writeScopes?.length)
        .map(item => item.teamId ?? '__legacy__')
    );
    const effectiveMutexScopes = item => {
      if (item.writeScopes?.length) return item.writeScopes;
      return scopedTeams.has(item.teamId ?? '__legacy__') ? ['*'] : null;
    };
    const activeScopeHolders = allTasks.filter(item => (executing.has(item.state) || item.executionUnresolved) && effectiveMutexScopes(item));
    for (const candidate of ordered) {
      let task = this.store.get(candidate.id);
      if (!['queued', 'blocked'].includes(task.state) || !this._mayRun(task)) continue;
      if (task.nextRetryAt && task.nextRetryAt > Date.now()) continue;
      if (!task.dependsOn.every(id => this.store.get(id)?.state === 'accepted')) continue;
      const occupied = this.store.tasks().filter(item => executing.has(item.state) || item.executionUnresolved).length;
      if (occupied >= this.maxConcurrent) break;
      const candScopes = effectiveMutexScopes(task);
      if (candScopes) {
        const teamScopeKey = task.teamId ?? '__legacy__';
        const conflictHolder = activeScopeHolders.find(holder => holder.id !== task.id && (holder.teamId ?? '__legacy__') === teamScopeKey && taskScopesOverlap(effectiveMutexScopes(holder), candScopes));
        if (conflictHolder) {
          if (task.state !== 'blocked' || task.blockReason !== 'write-scope-lock') {
            task.state = 'blocked'; task.blockReason = 'write-scope-lock'; task.error = null;
            this._save(task, 'write-scope-wait', { lockedByTaskId: conflictHolder.id });
          }
          continue;
        }
      }
      const team = task.teamId ? this.store.team(task.teamId) : null;
      if (task.teamId && !team) {
        if (task.state !== 'blocked' || task.blockReason !== 'preflight' || task.error !== 'Team record missing; cannot dispatch task') {
          task.state = 'blocked'; task.blockReason = 'preflight'; task.error = 'Team record missing; cannot dispatch task';
          this._save(task, 'team-missing-blocked');
        }
        continue;
      }
      const cleanTaskSession = cleanSessionId(task.sessionId);
      const cleanTeamSession = cleanSessionId(team?.sessionId);
      const effectiveSessionId = cleanTaskSession ?? cleanTeamSession;
      const preparationTeamRevision = team?.revision ?? null;
      if (typeof this.adapter.preflightSession === 'function') {
        try {
          this.adapter.preflightSession(effectiveSessionId);
        } catch (sessionErr) {
          const blockReason = sessionErr.blockReason ?? 'session-unavailable';
          const blockCode = sessionErr.code ?? 'SESSION_UNAVAILABLE';
          if (task.state !== 'blocked' || task.blockReason !== blockReason || task.error !== sessionErr.message || task.blockCode !== blockCode) {
            task.state = 'blocked';
            task.blockReason = blockReason;
            task.blockCode = blockCode;
            task.error = sessionErr.message;
            task.runtimeError = null;
            this._save(task, 'session-blocked');
          }
          continue;
        }
      }
      let models = defaultModels;
      if (effectiveSessionId) {
        if (!sessionModelsCache.has(effectiveSessionId)) {
          try { sessionModelsCache.set(effectiveSessionId, await this.adapter.models({ sessionId: effectiveSessionId })); }
          catch { sessionModelsCache.set(effectiveSessionId, defaultModels); }
        }
        models = sessionModelsCache.get(effectiveSessionId) ?? defaultModels;
      }
      let native = null;
      try {
        const bound = task.teamId && task.memberId && this.nativeCoordinator?.list(task.teamId).some(binding => binding.role === 'member' && binding.memberId === task.memberId);
        if (bound || task.executionKind === 'native') {
          if (task.executionKind !== 'native') { task.executionKind = 'native'; this._save(task, 'native-routing-selected'); }
          if (!this.nativeAdapter) throw new Error('Native execution adapter is unavailable; no independent execution fallback');
          native = await this.nativeAdapter.preflight(task);
          if (this.store.tasks().some(other => other.id !== task.id && other.executionUnresolved && other.executionKind === 'native' && (other.nativeBindingId === native.binding.id || other.nativeThreadId === native.binding.threadId && (other.nativeHostId ?? 'local') === (native.binding.hostId ?? 'local')))) throw Object.assign(new Error('Native binding still has an unresolved execution'), { blockReason: 'preflight' });
          task = this.store.get(task.id);
          if (!['queued', 'blocked'].includes(task.state) || !this._mayRun(task)) continue;
        }
      } catch (error) {
        task = this.store.get(task.id);
        if (!['queued', 'blocked'].includes(task.state) || !this._mayRun(task)) continue;
        const blockReason = error.blockReason ?? 'preflight';
        if (task.state !== 'blocked' || task.error !== error.message || task.blockReason !== blockReason) { task.state = 'blocked'; task.blockReason = blockReason; task.error = error.message; this._save(task, 'native-blocked'); }
        continue;
      }
      const teamForRouting = team;
      const effectivePolicy = task.modelPolicy ?? teamForRouting?.modelPolicy ?? null;
      const taskRole = resolveTaskRole(task, teamForRouting);
      const nextGeneration = (task.attemptGeneration ?? 0) + 1;
      const selection = this._chooseModel(models, task.difficulty, {
        attemptGeneration: nextGeneration,
        escalatableFailureCount: task.escalatableFailureCount ?? 0,
        escalationCount: task.escalationCount ?? 0,
        taskId: task.id,
        role: taskRole,
        policy: effectivePolicy,
        budgetLedger: task.teamId && this.budgetGuard ? this.budgetGuard.getLedger(task.teamId) : null,
      });
      if (!selection) { if (task.error !== 'No usable model and reasoning effort returned by adapter.models' || task.blockReason !== 'preflight') { task.state = 'blocked'; task.blockReason = 'preflight'; task.error = 'No usable model and reasoning effort returned by adapter.models'; this._save(task, 'model-blocked'); } continue; }
      const reserveBlock = task.teamId && this.budgetGuard
        ? this.budgetGuard.peekReserveBlock(task.teamId, {
            isEscalation: Boolean(selection.modelRouting?.escalated),
            taskId: task.id,
            maxTaskEscalations: effectivePolicy?.maxEscalations ?? null,
          })
        : null;
      if (reserveBlock?.blocked) {
        if (reserveBlock.code === 'BUDGET_EXCEEDED_CONCURRENCY') continue;
        try {
          this.budgetGuard.reserveAttempt(task.teamId, randomUUID(), {
            taskId: task.id,
            isEscalation: Boolean(selection.modelRouting?.escalated),
            maxTaskEscalations: effectivePolicy?.maxEscalations ?? null,
          });
        } catch (error) {
          const cur = this.store.get(task.id);
          if (cur && (cur.state !== 'blocked' || cur.error !== error.message || cur.blockReason !== 'budget')) {
            cur.state = 'blocked'; cur.blockReason = 'budget'; cur.error = error.message;
            this._save(cur, 'budget-blocked');
          }
          continue;
        }
      }
      const preparationRevision = task.revision;
      const attemptId = randomUUID();
      const prepStartedAtMs = Date.now();
      let preparedWorkspace = null, preserveWorkspace = false;
      let preparedOverlayDir = null;
      let preparedPolyglotCache = null;
      try {
        const dependencyContext = await this._dependencyContext(task);
        if (this.closed || this.store.get(task.id)?.revision !== preparationRevision || !this._mayRun(this.store.get(task.id))) continue;
        const context = this._contextForTask(task);
        const registeredSources = context.listSources();
        const sourceIds = [...new Set([...task.sourceIds, ...dependencyContext.sourceIds, ...registeredSources.filter(source => source.critical || source.kind === 'ruling').map(source => source.id)])];
        context.verifySources(sourceIds);
        const acceptance = task.checks.length ? `\n\nREQUIRED ARTIFACT ACCEPTANCE CHECKS\nProduce these files within this attempt workspace and satisfy every exact check below. These checks are required and are not excerpts.\n${JSON.stringify(task.checks)}\nEND REQUIRED ARTIFACT ACCEPTANCE CHECKS\n` : '';
        const team = task.teamId ? this._team(task.teamId) : null;
        const isWorktree = team?.workspaceMode === 'git-worktree';
        if (isWorktree && native) throw new Error('git-worktree workspaceMode does not support native chat bindings');
        const assignment = team ? `\n\nTEAM ASSIGNMENT\n${JSON.stringify({ id: team.id, name: team.name, goal: team.goal, workspaceMode: team.workspaceMode ?? 'isolated', member: team.members.find(member => member.id === task.memberId) })}\nEND TEAM ASSIGNMENT\n` : '';
        const scopeSection = task.writeScopes?.length
          ? `\n\nWRITE SCOPE OWNERSHIP\n${isWorktree ? 'This workspace is a detached Git worktree checked out at the team baseCommit with accepted ancestor patches replayed. ' : ''}Strictly restrict all created and modified files within this attempt workspace (.) to your declared relative write scopes: ${JSON.stringify(task.writeScopes)}. Never write outside this attempt workspace via absolute paths or '..'${isWorktree ? ', and never modify or commit out-of-scope files (audited by full two-tree diff against attemptStartCommit)' : ''}; undeclared workspace files fail verification.\nEND WRITE SCOPE OWNERSHIP\n`
          : `\n\nWORKSPACE ISOLATION\n${isWorktree ? 'This workspace is a detached Git worktree checked out at the team baseCommit with accepted ancestor patches replayed. ' : ''}Keep all created and modified files strictly inside this attempt workspace (.) using relative paths. Never modify external absolute paths.\nEND WORKSPACE ISOLATION\n`;
        const goal = task.goal;
        const priorFailureItems = (task.reworkPriorFailures ?? []).slice(0, 6).map(item => `- [${item.type}] ${item.path}: ${redactSecretsInText(String(item.error ?? 'failed')).slice(0, 180)}`);
        const priorFailureBlock = priorFailureItems.length ? `\nPrior verification failures to fix:\n${bounded(priorFailureItems.join('\n'), 1200).text}` : '';
        const safeReworkFeedback = task.reworkFeedback ? redactSecretsInText(task.reworkFeedback) : '';
        const reworkSection = safeReworkFeedback ? `\n\nREWORK FEEDBACK FROM REVIEWER (Revision #${task.reworkCount ?? 1})\nAddress every item below carefully in this new attempt workspace:\n${safeReworkFeedback}${priorFailureBlock}\nEND REWORK FEEDBACK\n` : '';
        const retryDigestSection = task.lastRetryDigest
          ? `\n\nPRIOR ATTEMPT FAILURE DIGEST\nFix these failing checks cleanly before finishing:\n${redactSecretsInText(task.lastRetryDigest)}\nEND PRIOR ATTEMPT FAILURE DIGEST\n`
          : '';
        const requiredSections = [
          { id: 'team', text: assignment },
          { id: 'write-scopes', text: scopeSection },
          ...(task.contract ? [{ id: 'contract', text: compileContractPacket(task.contract, { checks: task.checks }) }] : []),
          ...dependencyContext.sections,
          { id: 'retry-digest', text: retryDigestSection },
          { id: 'rework', text: reworkSection },
          { id: 'checks', text: acceptance },
        ].filter(section => section.text);
        const sliceMode = task.contextSliceMode ?? team?.contextSliceMode ?? 'default';
        const slicePrefixMode = task.prefixCacheMode ?? team?.prefixCacheMode ?? 'legacy';
        const sharedPrefixSections = slicePrefixMode === 'stable-first' && team
          ? [{
              id: 'team-shared',
              text: `\n\nTEAM SHARED CONTEXT\n${JSON.stringify({ teamId: team.id, name: team.name, goal: team.goal, workspaceMode: team.workspaceMode ?? 'isolated' })}\nEND TEAM SHARED CONTEXT\n`,
            }]
          : [];
        const optionalDocumentCapBytes = sliceMode === 'contract-first' && task.contract ? 512 : null;
        // The fixed materialization schema permits an exact budget preflight
        // before creating directories. Budget failures must not create a new
        // orphan workspace on every scheduler poll.
        const plannedManifest = sourceIds.length ? { version: 1, root: 'context-sources', sources: sourceIds.map(id => ({ ...registeredSources.find(source => source.id === id), path: `context-sources/${id}.txt` })) } : undefined;
        const plannedPacket = context.buildPacket({ goal, requiredSections, sharedPrefixSections, prefixCacheMode: slicePrefixMode, sourceIds, budgetBytes: this.packetBudgetBytes, manifest: plannedManifest, optionalDocumentCapBytes });

        const accelConfig = normalizeWorktreeAcceleration(task.worktreeAcceleration ?? team?.worktreeAcceleration ?? null);
        const attemptShortId = attemptId.replace(/-/g, '').slice(0, 8);
        let accelerationStatus = null;
        let relative = path.join('workspaces', task.id, attemptId);
        let cwd = path.join(this.dataDir, relative);
        let poolWorktreeParent = null;

        if (isWorktree && accelConfig?.enabled) {
          const elig = inspectNodeAccelerationEligibility(team.repoPath);
          if (!elig.supported) {
            accelerationStatus = {
              mode: 'fallback',
              accelerationUnsupportedReason: elig.accelerationUnsupportedReason,
              polyglotEcosystems: accelConfig.ecosystems,
            };
          } else {
            try {
              const pool = await ensureNodeAncestorPool({
                dataDir: this.dataDir,
                repoPath: team.repoPath,
                poolKeyInfo: elig.poolKey,
                workspaces: elig.workspaces,
                populatePoolFn: this.nodePoolPopulator,
              });
              poolWorktreeParent = pool.poolDir;
              cwd = path.join(pool.poolDir, `w-${attemptShortId}`);
              relative = path.relative(this.dataDir, cwd);
              accelerationStatus = {
                mode: 'ancestor-pool',
                poolDir: pool.poolDir,
                poolHash: pool.poolHash,
                workspaces: elig.workspaces,
                polyglotEcosystems: accelConfig.ecosystems,
              };
            } catch (poolErr) {
              if (poolErr.code === 'POOL_NOT_PROVISIONED') {
                accelerationStatus = {
                  mode: 'fallback',
                  accelerationUnsupportedReason: 'POOL_NOT_PROVISIONED',
                  polyglotEcosystems: accelConfig.ecosystems,
                };
              } else {
                throw poolErr;
              }
            }
          }
        } else if (accelConfig?.ecosystems?.length) {
          accelerationStatus = {
            mode: 'polyglot-cache-only',
            polyglotEcosystems: accelConfig.ecosystems,
          };
        }

        let attemptStartCommit = null;
        let appliedGitDependencies = null;
        let appliedCheckpointId = null;
        let checkpointDiscardedReason = null;
        const engineMaterializedDirs = [];
        const allowedWorktreeDirs = [path.join(this.dataDir, 'workspaces'), path.join(this.dataDir, 'wt-pools')];
        // Reject a replaced ancestor before creating an attempt directory.
        let current = this.dataDir;
        const segments = relative.split(path.sep);
        for (let idx = 0; idx < segments.length; idx++) {
          current = path.join(current, segments[idx]);
          if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new Error('Workspace ancestor is a symbolic link');
          if (idx === segments.length - 1) {
            if (isWorktree) {
              let wtBaseCommit = team.baseCommit;
              let depPatches = [];
              if (task.revisionOfCandidateId) {
                const parentCand = this.store.candidate(task.revisionOfCandidateId);
                if (!parentCand || parentCand.teamId !== team.id || !parentCand.commitOid) {
                  throw new Error(`Parent candidate ${task.revisionOfCandidateId} is missing or invalid`);
                }
                wtBaseCommit = parentCand.commitOid;
              } else {
                const gitDeps = this._collectTransitiveGitDependencies(task);
                depPatches = gitDeps.dependencyPatches;
              }
              const checkpointEnabled = Boolean(task.checkpointResume ?? team?.checkpointResume ?? false);
              const checkpointResolver = checkpointEnabled && task.lastSafeCheckpoint
                ? ({ attemptStartCommit: resolvedStart }) => {
                    const cp = task.lastSafeCheckpoint;
                    const cpCheck = verifySafeCheckpointRecord(cp, {
                      taskId: task.id,
                      baseCommit: resolvedStart,
                      writeScopes: task.writeScopes ?? null,
                    });
                    if (!cpCheck.valid) return { discardedReason: cpCheck.reason };
                    const patchBytes = readVerifiedGitPatch({
                      dataDir: this.dataDir,
                      patchFile: cp.patchFile,
                      patchSha256: cp.patchSha256,
                    });
                    return {
                      checkpointId: cp.checkpointId,
                      patchBytes,
                      expectedCandidateTree: cp.candidateTree,
                    };
                  }
                : null;
              const wt = await prepareAttemptWorktree({
                repoPath: team.repoPath,
                baseCommit: wtBaseCommit,
                cwd,
                dependencyPatches: depPatches,
                checkpointResolver,
                allowedBaseDir: allowedWorktreeDirs,
              });
              attemptStartCommit = wt.attemptStartCommit;
              appliedGitDependencies = wt.appliedDependencies;
              if (wt.checkpointApplied) appliedCheckpointId = wt.checkpointId;
              if (wt.checkpointDiscardedReason) checkpointDiscardedReason = wt.checkpointDiscardedReason;
              preparedWorkspace = { cwd, relative, isWorktree: true, repoPath: team.repoPath };
            } else {
              fs.mkdirSync(current);
              const info = fs.lstatSync(current);
              preparedWorkspace = { cwd, relative, dev: info.dev, ino: info.ino, isWorktree: false };
            }
          } else {
            fs.mkdirSync(current, { recursive: true });
          }
        }
        if (isWorktree && sourceIds.length && await treeContainsTopLevelPath({ cwd, commit: attemptStartCommit, name: 'context-sources' })) {
          throw new Error('Git repository already contains a tracked top-level "context-sources" directory; cannot materialize task context-sources');
        }
        if (isWorktree && dependencyContext.snapshots.length && await treeContainsTopLevelPath({ cwd, commit: attemptStartCommit, name: 'dependencies' })) {
          throw new Error('Git repository already contains a tracked top-level "dependencies" directory; cannot materialize dependency evidence');
        }
        if (isWorktree && dependencyContext.snapshots.length > 0 && attemptStartCommit) {
          const worktreeFiles = await listCommitFiles({ cwd, commit: attemptStartCommit });
          this._enrichDependencyContextForWorktree(dependencyContext, task, worktreeFiles);
        }
        const contextManifest = sourceIds.length ? context.materializeSources(sourceIds, cwd) : null;
        if (contextManifest) engineMaterializedDirs.push('context-sources');
        const dependencyManifest = await this._materializeDependencies(dependencyContext, cwd);
        if (dependencyContext.snapshots.length) engineMaterializedDirs.push('dependencies');
        this._assertDependencyBindings(task, dependencyContext.versions);
        const needsPacketRebuild = Boolean(contextManifest) || (isWorktree && dependencyContext.snapshots.length > 0);
        const packet = needsPacketRebuild
          ? context.buildPacket({
              goal,
              requiredSections: [
                { id: 'team', text: assignment },
                { id: 'write-scopes', text: scopeSection },
                ...(task.contract ? [{ id: 'contract', text: compileContractPacket(task.contract, { checks: task.checks }) }] : []),
                ...dependencyContext.sections,
                { id: 'retry-digest', text: retryDigestSection },
                { id: 'rework', text: reworkSection },
                { id: 'checks', text: acceptance },
              ].filter(section => section.text),
              sharedPrefixSections,
              prefixCacheMode: slicePrefixMode,
              sourceIds,
              budgetBytes: this.packetBudgetBytes,
              manifest: contextManifest ?? undefined,
              optionalDocumentCapBytes,
            })
          : plannedPacket;

        let execEnvBundle = null;
        if (accelerationStatus?.mode === 'ancestor-pool' && poolWorktreeParent) {
          preparedOverlayDir = path.join(poolWorktreeParent, `e-${attemptShortId}`);
          const overlay = prepareWorkspaceOverlayEnv({
            poolDir: poolWorktreeParent,
            targetRootDir: cwd,
            overlayDir: preparedOverlayDir,
            workspaces: accelerationStatus.workspaces ?? [],
          });
          accelerationStatus.overlayDir = preparedOverlayDir;
          execEnvBundle = { extraEnv: { ...overlay.extraEnv }, prependPathDirs: [...overlay.prependPathDirs] };
        }
        if (accelerationStatus?.polyglotEcosystems?.length) {
          preparedPolyglotCache = buildPolyglotCacheEnv({
            dataDir: this.dataDir,
            attemptShortId: `w-${attemptShortId}`,
            ecosystems: accelerationStatus.polyglotEcosystems,
          });
          accelerationStatus.attemptCacheDir = preparedPolyglotCache.attemptCacheDir;
          execEnvBundle = {
            extraEnv: { ...(execEnvBundle?.extraEnv ?? {}), ...(preparedPolyglotCache.env ?? {}) },
            prependPathDirs: execEnvBundle?.prependPathDirs ?? [],
          };
        }

        let sessionStillReady = true;
        let sessionErr = null;
        if (typeof this.adapter.preflightSession === 'function') {
          try { this.adapter.preflightSession(effectiveSessionId); }
          catch (err) { sessionStillReady = false; sessionErr = err; }
        }

        const claimed = this.store.transaction(() => {
          const fresh = this.store.get(task.id);
          const latestTeam = fresh?.teamId ? this.store.team(fresh.teamId) : null;
          const latestEffectiveSid = fresh ? (cleanSessionId(fresh.sessionId) ?? cleanSessionId(latestTeam?.sessionId)) : null;
          const teamBindingIntact = !fresh?.teamId || (latestTeam && latestTeam.revision === preparationTeamRevision && latestEffectiveSid === effectiveSessionId);
          if (this.closed || !fresh || fresh.revision !== preparationRevision || fresh.executionUnresolved || !teamBindingIntact || !sessionStillReady || !this._mayRun(fresh) || !['queued', 'blocked'].includes(fresh.state)) {
            if (!this.closed && !sessionStillReady && fresh && fresh.revision === preparationRevision && teamBindingIntact && !fresh.executionUnresolved && this._mayRun(fresh) && ['queued', 'blocked'].includes(fresh.state)) {
              const blockReason = sessionErr?.blockReason ?? 'session-unavailable';
              const blockCode = sessionErr?.code ?? 'SESSION_UNAVAILABLE';
              const errMsg = sessionErr?.message ?? 'Session unavailable';
              if (fresh.state !== 'blocked' || fresh.blockReason !== blockReason || fresh.error !== errMsg || fresh.blockCode !== blockCode) {
                fresh.state = 'blocked';
                fresh.blockReason = blockReason;
                fresh.blockCode = blockCode;
                fresh.error = errMsg;
                fresh.runtimeError = null;
                return { ok: false, change: this._writeChange(fresh, 'session-blocked') };
              }
            }
            return { ok: false };
          }
          const txTeam = fresh.teamId ? latestTeam : null;
          const txPolicy = fresh.modelPolicy ?? txTeam?.modelPolicy ?? null;
          const txRole = resolveTaskRole(fresh, txTeam);
          const claimedGen = (fresh.attemptGeneration ?? 0) + 1;
          const txSelection = this._chooseModel(models, fresh.difficulty, {
            attemptGeneration: claimedGen,
            escalatableFailureCount: fresh.escalatableFailureCount ?? 0,
            escalationCount: fresh.escalationCount ?? 0,
            taskId: fresh.id,
            role: txRole,
            policy: txPolicy,
            budgetLedger: fresh.teamId && this.budgetGuard ? this.budgetGuard.getLedger(fresh.teamId) : null,
          }) ?? selection;
          const escalatedNow = Boolean(txSelection.modelRouting?.escalated);
          let reservation = null;
          if (fresh.teamId && this.budgetGuard) {
            reservation = this.budgetGuard.reserveAttemptInTx(fresh.teamId, attemptId, {
              taskId: fresh.id,
              isEscalation: escalatedNow,
              maxTaskEscalations: txPolicy?.maxEscalations ?? null,
              returnBlock: true,
            });
            if (reservation?.blockedError) {
              const bErr = reservation.blockedError;
              if (bErr.code === 'BUDGET_EXCEEDED_CONCURRENCY') return { ok: false };
              if (fresh.state !== 'blocked' || fresh.error !== bErr.message || fresh.blockReason !== 'budget') {
                fresh.state = 'blocked';
                fresh.blockReason = 'budget';
                fresh.error = bErr.message;
                return { ok: false, change: this._writeChange(fresh, 'budget-blocked') };
              }
              return { ok: false };
            }
          }
          const preimageHash = computeAttemptPreimageHash({
            taskId: fresh.id,
            baseCommit: isWorktree ? team.baseCommit : null,
            attemptStartCommit,
            dependencyVersions: dependencyContext.versions,
            checkpointId: appliedCheckpointId,
          });
          Object.assign(fresh, {
            state: 'dispatching',
            attemptId,
            attemptGeneration: claimedGen,
            attemptPreimageHash: preimageHash,
            artifactDigest: null,
            cwd,
            ...(isWorktree ? { workspaceMode: 'git-worktree', attemptStartCommit, appliedGitDependencies, engineMaterializedDirs } : {}),
            ...(accelerationStatus ? { accelerationStatus } : {}),
            appliedCheckpointId,
            checkpointDiscardedReason,
            dispatchedSessionId: effectiveSessionId,
            expectedTeamRevision: preparationTeamRevision,
            threadId: null,
            turnId: null,
            ...txSelection,
            escalationCount: (fresh.escalationCount ?? 0) + (escalatedNow ? 1 : 0),
            dependencyVersions: dependencyContext.versions,
            dependencyManifest,
            contextManifest,
            packetBytes: packet.bytes,
            packetRequiredBytes: packet.requiredBytes,
            budgetBreakdown: packet.budgetBreakdown,
            budgetDetails: null,
            error: null,
            runtimeError: null,
            executionUnresolved: true,
            verification: null,
            summary: null,
            resultFile: null,
            resultSha256: null,
            completionStatus: null,
            recovery: null,
            recoveryTerminal: null,
            nextRetryAt: null,
            phaseTimings: {
              queueMs: fresh.createdAt ? Math.max(0, prepStartedAtMs - Date.parse(fresh.createdAt)) : 0,
              prepMs: Math.max(0, Date.now() - prepStartedAtMs),
              turnMs: null,
              verifyMs: null,
            },
            normalizedUsage: null,
            eventLogStats: null,
            watchdogAlerts: [],
            startedAt: now(),
            finishedAt: null,
            durationMs: null,
          });
          if (native) {
            Object.assign(fresh, {
              executionKind: 'native',
              nativeBindingId: native.binding.id,
              nativeBindingRevision: native.binding.revision,
              nativeThreadId: native.binding.threadId,
              nativeHostId: native.binding.hostId ?? 'local',
              nativeOriginThreadId: native.binding.originThreadId,
              nativeMarker: `[SUPERAGENT_NATIVE_TASK:${fresh.id}:${attemptId}]`,
              nativeAfterCursor: native.snapshot.cursor ?? null,
              threadId: native.binding.threadId,
              modelReason: txSelection.modelReason + '; requested native settings only, effective chat configuration unverified',
            });
          }
          const change = this._writeChange(fresh, 'dispatch-intent', {
            attemptGeneration: claimedGen,
            preimageHash,
            escalated: escalatedNow,
            ...(appliedCheckpointId ? { appliedCheckpointId } : {}),
            ...(checkpointDiscardedReason ? { checkpointDiscardedReason } : {}),
            packetBytes: packet.bytes,
            sourceIds,
          });
          return { ok: true, task: clone(fresh), change, reservation };
        });

        if (claimed.change) this.emit('change', claimed.change);
        if (!claimed.ok) continue;
        preserveWorkspace = true;
        if (execEnvBundle) this.attemptExecutionEnvs.set(attemptId, execEnvBundle);
        task = claimed.task;
        if (candScopes) activeScopeHolders.push(task);
        // This call immediately invokes adapter.start; no awaited gap after permission.
        this._dispatch(task, packet.text, claimed.reservation);
      } catch (error) {
        if (this.closed || this.store.get(task.id)?.revision !== preparationRevision) continue;
        task = this.store.get(task.id);
        const isBudgetBlock = String(error.code || '').startsWith('BUDGET_');
        const isSessionBlock = error.code === 'SESSION_UNAVAILABLE';
        const nextBlockReason = isBudgetBlock ? 'budget' : isSessionBlock ? (error.blockReason ?? 'session-unavailable') : 'preflight';
        const nextBlockCode = isSessionBlock ? 'SESSION_UNAVAILABLE' : null;
        const blockEventType = isBudgetBlock ? 'budget-blocked' : isSessionBlock ? 'session-blocked' : 'preflight-blocked';
        if (task.state !== 'blocked' || task.error !== error.message || task.blockReason !== nextBlockReason || (task.blockCode ?? null) !== nextBlockCode) {
          task.state = 'blocked'; task.blockReason = nextBlockReason; task.error = error.message;
          if (nextBlockCode) task.blockCode = nextBlockCode;
          else delete task.blockCode;
          task.budgetDetails = error.code === 'CONTEXT_BUDGET_EXCEEDED' ? Object.fromEntries(['code', 'budgetBytes', 'requiredBytes', 'overByBytes', 'budgetBreakdown'].map(key => [key, error[key]])) : null;
          if (error.code === 'WORKTREE_DEPENDENCY_CONFLICT') {
            task.conflictDependencyVersions = task.dependsOn.map(id => ({ id, snapshotId: this.store.get(id)?.acceptance?.snapshotId ?? null }));
          }
          this._save(task, blockEventType);
        }
      } finally {
        if (!preserveWorkspace) {
          this.attemptExecutionEnvs.delete(attemptId);
          if (preparedOverlayDir && fs.existsSync(preparedOverlayDir)) {
            try { fs.rmSync(preparedOverlayDir, { recursive: true, force: true }); } catch {}
          }
          if (preparedPolyglotCache?.attemptCacheDir && fs.existsSync(preparedPolyglotCache.attemptCacheDir)) {
            try { fs.rmSync(preparedPolyglotCache.attemptCacheDir, { recursive: true, force: true }); } catch {}
          }
        }
        if (preparedWorkspace && !preserveWorkspace && fs.existsSync(preparedWorkspace.cwd)) {
          try {
            if (preparedWorkspace.isWorktree) {
              await removeAttemptWorktree({ repoPath: preparedWorkspace.repoPath, cwd: preparedWorkspace.cwd, allowedBaseDir: [path.join(this.dataDir, 'workspaces'), path.join(this.dataDir, 'wt-pools')] });
            } else {
              const expected = path.resolve(this.dataDir, preparedWorkspace.relative);
              if (expected !== preparedWorkspace.cwd || path.relative(this.dataDir, expected) !== preparedWorkspace.relative) throw new Error('Unsafe prepared workspace cleanup path');
              let current = this.dataDir;
              for (const segment of preparedWorkspace.relative.split(path.sep)) {
                current = path.join(current, segment);
                const info = fs.lstatSync(current);
                if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Prepared workspace cleanup path was replaced');
              }
              if (fs.realpathSync(expected) !== expected) throw new Error('Prepared workspace cleanup path was linked');
              const info = fs.lstatSync(expected);
              if (info.dev !== preparedWorkspace.dev || info.ino !== preparedWorkspace.ino) throw new Error('Prepared workspace cleanup identity changed');
              fs.rmSync(expected, { recursive: true });
            }
          } catch (error) { this.emit('diagnostic', { error: `Unused prepared workspace retained: ${error.message}` }); }
        }
      }
    }
  }
  _chooseModel(models, difficulty, opts = {}) {
    return selectModelForAttempt({ models, difficulty, ...opts });
  }
  _topoSortTasks(tasks, { includeRevisionEdges = false } = {}) {
    const byId = new Map(tasks.map(t => [t.id, t]));
    const depthMemo = new Map();
    const depthOf = (id, stack = new Set()) => {
      if (depthMemo.has(id)) return depthMemo.get(id);
      if (stack.has(id)) throw new Error(`Cyclic task dependency detected at ${id}`);
      const item = byId.get(id);
      if (!item) return 0;
      stack.add(id);
      let d = 0;
      const deps = new Set(item.dependsOn ?? []);
      if (includeRevisionEdges && item.revisionOfCandidateId) {
        const parentCand = this.store.candidate(item.revisionOfCandidateId);
        for (const cid of parentCand?.taskIds ?? []) deps.add(cid);
        for (const aid of item.affectedTaskIds ?? []) deps.add(aid);
        deps.delete(id);
      }
      for (const dep of deps) {
        if (byId.has(dep)) d = Math.max(d, depthOf(dep, stack) + 1);
      }
      stack.delete(id);
      depthMemo.set(id, d);
      return d;
    };
    return [...tasks].sort((a, b) => {
      const da = depthOf(a.id), db = depthOf(b.id);
      if (da !== db) return da - db;
      const ra = a.revisionOfCandidateId ? 1 : 0, rb = b.revisionOfCandidateId ? 1 : 0;
      if (ra !== rb) return ra - rb;
      const ca = String(a.createdAt ?? ''), cb = String(b.createdAt ?? '');
      if (ca !== cb) return ca.localeCompare(cb);
      return String(a.id).localeCompare(String(b.id));
    });
  }
  _collectTransitiveGitDependencies(task) {
    const ancestors = new Map();
    const queue = [...(task.dependsOn ?? [])];
    while (queue.length) {
      const id = queue.shift();
      if (ancestors.has(id)) continue;
      const parent = this.store.get(id);
      if (!parent || parent.state !== 'accepted') throw new Error(`Git worktree dependency is not accepted: ${id}`);
      if (parent.teamId !== task.teamId) throw new Error('Dependency team scope changed');
      if (!parent.acceptance?.snapshotId) throw new Error(`Accepted dependency requires frozen snapshot before use: ${id}`);
      if (!parent.acceptance?.git?.patchFile || !parent.acceptance?.git?.patchSha256) {
        throw new Error(`Accepted dependency is missing frozen git patch metadata: ${id}`);
      }
      ancestors.set(id, parent);
      for (const grandParentId of parent.dependsOn ?? []) {
        if (!ancestors.has(grandParentId)) queue.push(grandParentId);
      }
    }
    const ordered = this._topoSortTasks([...ancestors.values()]);
    // Enforce snapshot version consistency across diamond dependency edges.
    for (const parent of ordered) {
      for (const depVer of parent.acceptance?.dependencyVersions ?? []) {
        const ancestor = ancestors.get(depVer.id);
        if (ancestor && ancestor.acceptance?.snapshotId !== depVer.snapshotId) {
          throw Object.assign(
            new Error(`Diamond dependency snapshot version mismatch for ${depVer.id}: task ${parent.id} was accepted against ${depVer.snapshotId}, but current accepted snapshot is ${ancestor.acceptance?.snapshotId}`),
            { code: 'WORKTREE_DEPENDENCY_CONFLICT' },
          );
        }
      }
    }
    const seen = new Set();
    const dependencyPatches = [];
    for (const parent of ordered) {
      const key = `${parent.id}:${parent.acceptance.snapshotId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const patchBytes = readVerifiedGitPatch({
        dataDir: this.dataDir,
        patchFile: parent.acceptance.git.patchFile,
        patchSha256: parent.acceptance.git.patchSha256,
      });
      dependencyPatches.push({
        taskId: parent.id,
        snapshotId: parent.acceptance.snapshotId,
        patchSha256: parent.acceptance.git.patchSha256,
        patchBytes,
      });
    }
    return { orderedDeps: ordered, dependencyPatches };
  }
  _analyzeTeamDeliveryCompleteness(teamId) {
    const rawTasks = this.store.teamTasks(teamId);
    const acceptedTasks = rawTasks.filter(t => t.state === 'accepted');
    const inFlightTasks = rawTasks
      .filter(t => executing.has(t.state) || Boolean(t.executionUnresolved))
      .map(t => ({
        taskId: t.id,
        title: t.title,
        state: t.state,
        executionUnresolved: Boolean(t.executionUnresolved),
      }));
    const unacceptedTasks = rawTasks
      .filter(t => t.state !== 'accepted')
      .map(t => ({
        taskId: t.id,
        title: t.title,
        state: t.state,
        blockReason: t.blockReason ?? null,
        executionUnresolved: Boolean(t.executionUnresolved),
        dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
      }));
    const acceptedIdSet = new Set(acceptedTasks.map(t => t.id));
    const missingDownstreamTasks = unacceptedTasks.filter(t =>
      t.dependsOn.some(depId => acceptedIdSet.has(depId)),
    );
    const deliveryBlockReason = inFlightTasks.length > 0
      ? 'TEAM_EXECUTION_IN_FLIGHT'
      : (unacceptedTasks.length > 0 ? 'INCOMPLETE_TEAM_DELIVERY' : null);
    return {
      totalTaskCount: rawTasks.length,
      acceptedTasks,
      inFlightTasks,
      unacceptedTasks,
      missingDownstreamTasks,
      isPartial: unacceptedTasks.length > 0,
      deliveryBlockReason,
    };
  }
  _analyzeMergeScope(teamId, selectedTaskIds, selectedExpectations, { enforceForApply = false, allowPartial = false } = {}) {
    if (this._team(teamId).control === 'cancel') {
      throw Object.assign(new Error(`Team ${teamId} was cancelled before delivery commit`), { code: 'TEAM_CANCELLED', status: 409, teamId });
    }
    const latest = this._analyzeTeamDeliveryCompleteness(teamId);
    const liveById = new Map(this.store.teamTasks(teamId).map(t => [t.id, t]));
    for (const exp of selectedExpectations) {
      const cur = liveById.get(exp.id);
      if (
        !cur
        || cur.state !== 'accepted'
        || (cur.acceptance?.snapshotId ?? null) !== exp.snapshotId
        || (cur.attemptId ?? null) !== exp.attemptId
        || (cur.acceptance?.attemptGeneration ?? cur.attemptGeneration ?? 0) !== (exp.attemptGeneration ?? 0)
        || (cur.attemptGeneration ?? 0) !== (exp.attemptGeneration ?? 0)
        || (cur.acceptance?.artifactDigest ?? null) !== exp.artifactDigest
      ) {
        throw Object.assign(
          new Error(`Accepted task ${exp.id} changed or was superseded during merge`),
          { code: 'MERGE_FENCING_STALE', status: 409, taskId: exp.id },
        );
      }
    }
    const seenUnaccepted = new Set(latest.unacceptedTasks.map(u => u.taskId));
    const omitted = [...liveById.values()]
      .filter(t => !selectedTaskIds.has(t.id) && !seenUnaccepted.has(t.id))
      .map(t => ({
        taskId: t.id,
        title: t.title,
        state: t.state,
        blockReason: t.blockReason ?? null,
        executionUnresolved: Boolean(t.executionUnresolved),
        dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
      }));
    const unacceptedTasks = [...latest.unacceptedTasks, ...omitted];
    const isPartial = unacceptedTasks.length > 0;
    const deliveryBlockReason = latest.inFlightTasks.length > 0
      ? 'TEAM_EXECUTION_IN_FLIGHT'
      : (isPartial ? 'INCOMPLETE_TEAM_DELIVERY' : null);

    if (enforceForApply) {
      if (latest.inFlightTasks.length > 0) {
        throw Object.assign(
          new Error(`Refusing merge_apply: ${latest.inFlightTasks.length} team task(s) are still executing or unresolved (${latest.inFlightTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')})`),
          {
            code: 'TEAM_EXECUTION_IN_FLIGHT',
            status: 409,
            details: {
              teamId,
              totalTaskCount: latest.totalTaskCount,
              acceptedCount: latest.acceptedTasks.length,
              inFlightTasks: latest.inFlightTasks,
              unacceptedTasks,
              missingDownstreamTasks: latest.missingDownstreamTasks,
            },
          },
        );
      }
      if (isPartial && allowPartial !== true) {
        throw Object.assign(
          new Error(`Refusing merge_apply: ${unacceptedTasks.length} of ${latest.totalTaskCount} team task(s) are not included (${unacceptedTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')}). Complete and accept all required tasks before delivery, or pass allowPartial: true explicitly for an intentional partial branch.`),
          {
            code: 'INCOMPLETE_TEAM_DELIVERY',
            status: 409,
            details: {
              teamId,
              totalTaskCount: latest.totalTaskCount,
              acceptedCount: latest.acceptedTasks.length,
              unacceptedTaskCount: unacceptedTasks.length,
              unacceptedTasks,
              missingDownstreamTasks: latest.missingDownstreamTasks,
            },
          },
        );
      }
    }

    return {
      ...latest,
      unacceptedTasks,
      isPartial,
      deliveryBlockReason,
    };
  }
  async mergeTeam(teamId, { apply = false, branchName = null, integrationCheck = null, candidateId = null, approvalId = null, allowPartial = false } = {}) {
    if (typeof allowPartial !== 'boolean') throw new Error('allowPartial must be a boolean');
    const team = this._team(teamId);
    if (team.control === 'cancel') {
      throw Object.assign(new Error(`Team ${team.id} is cancelled and cannot merge or publish`), { code: 'TEAM_CANCELLED', status: 409, teamId: team.id });
    }
    if (candidateId && apply === true) {
      return this.delivery.publishCandidateLocal(teamId, { candidateId, approvalId, branchName });
    }
    if (team.workspaceMode !== 'git-worktree' || !team.repoPath || !team.baseCommit) {
      throw new Error('merge_preview and merge_apply are only available for workspaceMode="git-worktree" teams');
    }
    if (integrationCheck !== undefined && integrationCheck !== null) {
      validateCheck(integrationCheck);
      if (!isBehavioralCheck(integrationCheck)) {
        throw new Error('integrationCheck must be a behavioral command_test or node_test');
      }
    }
    const completeness = this._analyzeTeamDeliveryCompleteness(team.id);
    if (apply === true) {
      if (completeness.inFlightTasks.length > 0) {
        throw Object.assign(
          new Error(`Refusing merge_apply: ${completeness.inFlightTasks.length} team task(s) are still executing or unresolved (${completeness.inFlightTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')})`),
          {
            code: 'TEAM_EXECUTION_IN_FLIGHT',
            status: 409,
            details: {
              teamId: team.id,
              totalTaskCount: completeness.totalTaskCount,
              acceptedCount: completeness.acceptedTasks.length,
              inFlightTasks: completeness.inFlightTasks,
              unacceptedTasks: completeness.unacceptedTasks,
              missingDownstreamTasks: completeness.missingDownstreamTasks,
            },
          },
        );
      }
      if (completeness.unacceptedTasks.length > 0 && allowPartial !== true) {
        throw Object.assign(
          new Error(`Refusing merge_apply: ${completeness.unacceptedTasks.length} of ${completeness.totalTaskCount} team task(s) are not accepted (${completeness.unacceptedTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')}). Complete and accept all required tasks before delivery, or pass allowPartial: true explicitly for an intentional partial branch.`),
          {
            code: 'INCOMPLETE_TEAM_DELIVERY',
            status: 409,
            details: {
              teamId: team.id,
              totalTaskCount: completeness.totalTaskCount,
              acceptedCount: completeness.acceptedTasks.length,
              unacceptedTaskCount: completeness.unacceptedTasks.length,
              unacceptedTasks: completeness.unacceptedTasks,
              missingDownstreamTasks: completeness.missingDownstreamTasks,
            },
          },
        );
      }
    }
    const accepted = this._topoSortTasks(completeness.acceptedTasks, { includeRevisionEdges: true });
    if (!accepted.length) throw new Error('No accepted git-worktree tasks are ready to merge');
    const selectedTaskIds = new Set(accepted.map(t => t.id));
    const selectedExpectations = accepted.map(t => ({
      id: t.id,
      snapshotId: t.acceptance?.snapshotId ?? null,
      attemptId: t.attemptId ?? null,
      attemptGeneration: t.acceptance?.attemptGeneration ?? t.attemptGeneration ?? 0,
      artifactDigest: t.acceptance?.artifactDigest ?? null,
    }));
    const evidenceDir = path.join(this.dataDir, 'merge-evidence', team.id);
    fs.mkdirSync(evidenceDir, { recursive: true });
    let releasePublishLock = null;
    try {
      const result = await runTeamMerge({
        repoPath: team.repoPath,
        baseCommit: team.baseCommit,
        teamId: team.id,
        orderedAcceptedTasks: accepted,
        dataDir: this.dataDir,
        integrationCheck: integrationCheck ?? null,
        sourceStore: integrationCheck?.type === 'node_test' && integrationCheck.sourceId ? this.contextForTeam(team.id) : null,
        evidenceDir,
        apply: apply === true,
        branchName: branchName ?? null,
        runIntegrationCheck: runStandaloneCheck,
        beforePublish: apply === true
          ? () => {
              const lockRelease = this.acquireDeliveryPublishLock(team.id, {
                mode: allowPartial ? 'partial' : 'full',
                label: 'merge_apply',
              });
              try {
                const scope = this._analyzeMergeScope(team.id, selectedTaskIds, selectedExpectations, { enforceForApply: true, allowPartial });
                releasePublishLock = lockRelease;
                return scope;
              } catch (scopeErr) {
                lockRelease();
                throw scopeErr;
              }
            }
          : null,
      });
      const finalCompleteness = this._analyzeMergeScope(team.id, selectedTaskIds, selectedExpectations, { enforceForApply: false, allowPartial });
      const unaccepted = finalCompleteness.unacceptedTasks;
      if (apply === true && result.ok === true) {
        const freshTeam = this._team(team.id);
        freshTeam.lastMerge = {
          at: now(),
          branch: result.branch,
          ref: result.ref,
          mergedCommit: result.mergedCommit,
          baseCommit: result.baseCommit,
          taskIds: result.appliedTasks.map(t => t.taskId),
          partial: finalCompleteness.isPartial,
          localBranchOnly: true,
        };
        this._saveTeam(freshTeam, 'team-merged');
      }
      return {
        ...result,
        scope: 'local_branch_only',
        remoteMerged: false,
        isPartial: finalCompleteness.isPartial,
        readyForDelivery: result.ok === true && !finalCompleteness.isPartial && finalCompleteness.inFlightTasks.length === 0,
        deliveryBlockReason: finalCompleteness.deliveryBlockReason,
        unacceptedTaskCount: unaccepted.length,
        unacceptedTasks: unaccepted,
        missingDownstreamTasks: finalCompleteness.missingDownstreamTasks,
      };
    } finally {
      releasePublishLock?.();
    }
  }
  // v0.18 共享交付候选、目标门禁、本地发布恢复、基线漂移与只读 PR 对账入口
  previewGoalCriteria(teamId, opts) { return this.delivery.previewGoalCriteria(teamId, opts); }
  freezeCriteria(teamId, opts) { return this.delivery.freezeCriteria(teamId, opts); }
  getLatestCriteria(teamId) { return this.delivery.getLatestCriteria(teamId); }
  recordCriterionSignoff(teamId, opts) { return this.delivery.recordCriterionSignoff(teamId, opts); }
  async createCandidate(teamId, opts = {}) {
    if (opts?.allowPartial !== undefined && typeof opts.allowPartial !== 'boolean') {
      throw new Error('allowPartial must be a boolean');
    }
    const team = this._team(teamId);
    if (team.control === 'cancel') {
      throw Object.assign(new Error(`Team ${team.id} is cancelled and cannot create delivery candidate`), { code: 'TEAM_CANCELLED', status: 409, teamId: team.id });
    }
    if (opts?.taskIds !== undefined && opts?.taskIds !== null) {
      if (!Array.isArray(opts.taskIds)) {
        throw Object.assign(new Error('taskIds must be an array of task IDs when provided'), { code: 'INVALID_TASK_IDS' });
      }
      if (opts.taskIds.length === 0) {
        throw Object.assign(
          new Error('Explicit taskIds cannot be empty; omit taskIds to select all accepted tasks'),
          { code: 'EMPTY_TASK_SELECTION' },
        );
      }
      for (let i = 0; i < opts.taskIds.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(opts.taskIds, i) || typeof opts.taskIds[i] !== 'string' || !opts.taskIds[i].trim()) {
          throw Object.assign(new Error('taskIds must contain only non-empty task ID strings'), { code: 'INVALID_TASK_IDS' });
        }
      }
    }
    const explicitSelection = Array.isArray(opts?.taskIds) && opts.taskIds.length > 0;
    if (!explicitSelection) {
      const completeness = this._analyzeTeamDeliveryCompleteness(teamId);
      if (completeness.inFlightTasks.length > 0) {
        throw Object.assign(
          new Error(`Refusing candidate creation: ${completeness.inFlightTasks.length} team task(s) are still executing or unresolved (${completeness.inFlightTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')})`),
          {
            code: 'TEAM_EXECUTION_IN_FLIGHT',
            status: 409,
            details: {
              teamId,
              totalTaskCount: completeness.totalTaskCount,
              acceptedCount: completeness.acceptedTasks.length,
              inFlightTasks: completeness.inFlightTasks,
              unacceptedTasks: completeness.unacceptedTasks,
              missingDownstreamTasks: completeness.missingDownstreamTasks,
            },
          },
        );
      }
      if (completeness.unacceptedTasks.length > 0 && opts?.allowPartial !== true) {
        throw Object.assign(
          new Error(`Refusing candidate creation: ${completeness.unacceptedTasks.length} of ${completeness.totalTaskCount} team task(s) are not accepted (${completeness.unacceptedTasks.slice(0, 4).map(t => `${t.title}[${t.state}]`).join(', ')}). Pass explicit taskIds or allowPartial: true to freeze an intentional partial candidate.`),
          {
            code: 'INCOMPLETE_TEAM_DELIVERY',
            status: 409,
            details: {
              teamId,
              totalTaskCount: completeness.totalTaskCount,
              acceptedCount: completeness.acceptedTasks.length,
              unacceptedTaskCount: completeness.unacceptedTasks.length,
              unacceptedTasks: completeness.unacceptedTasks,
              missingDownstreamTasks: completeness.missingDownstreamTasks,
            },
          },
        );
      }
    }
    return this.delivery.createCandidate(teamId, opts);
  }
  getCandidate(teamId, candidateId) { return this.delivery.getCandidate(teamId, candidateId); }
  listCandidates(teamId) { return this.delivery.listCandidates(teamId); }
  approveCandidate(teamId, opts) { return this.delivery.approveCandidate(teamId, opts); }
  revokeApproval(teamId, opts) { return this.delivery.revokeApproval(teamId, opts); }
  publishCandidateLocal(teamId, opts) { return this.delivery.publishCandidateLocal(teamId, opts); }
  reconcilePublishIntents(teamId) { return this.delivery.reconcilePublishIntents(teamId); }
  checkCandidateBaseDrift(teamId, opts) { return this.delivery.checkCandidateBaseDrift(teamId, opts); }
  reconcileGitHubPr(teamId, opts) { return this.delivery.reconcileGitHubPr(teamId, opts); }
  setTeamBudget(teamId, budget) { this._team(teamId); return this.budgetGuard.configureTeamBudget(teamId, budget); }
  getTeamBudget(teamId) { this._team(teamId); return this.budgetGuard.getLedger(teamId); }
  recordRefusal(surface, action, reason, payload = {}) {
    if (!this.store || this.closed) return null;
    try {
      let safePayload = payload;
      try {
        const json = JSON.stringify(payload ?? {});
        if (json.length > 4096) safePayload = { truncated: true, bytes: json.length, preview: json.slice(0, 2048) };
      } catch {
        safePayload = { unserializable: true };
      }
      const rec = { id: randomUUID(), surface: String(surface || 'unknown').slice(0, 64), action: String(action || '').slice(0, 200), reason: String(reason || '').slice(0, 1000), payload: safePayload, at: now() };
      this.store.addRefusal(rec);
      return rec;
    } catch { return null; }
  }
  listRefusals(limit = 50) { this._ready(); return this.store.listRefusals(limit); }
  pushCandidateRemote(teamId, opts) { return this.delivery.pushCandidateRemote(teamId, opts); }
  createPullRequestIdempotent(teamId, opts) { return this.delivery.createPullRequestIdempotent(teamId, opts); }
  reconcileRemoteIntents(teamId, opts) { return this.delivery.reconcileRemoteIntents(teamId, opts); }
  resolveUnknownPrIntent(teamId, opts) { return this.delivery.resolveUnknownPrIntent(teamId, opts); }
  ingestRemoteFailureEvent(teamId, opts) { return this.delivery.ingestRemoteFailureEvent(teamId, opts); }
  resolveExternalDrift(teamId, opts) { return this.delivery.resolveExternalDrift(teamId, opts); }
  probeRepoEnvironment(repoPath) { return this.delivery.probeRepoEnvironment(repoPath); }
  approveEnvRecipe(teamId, opts) { return this.delivery.approveEnvRecipe(teamId, opts); }
  listEnvRecipes(teamId) { return this.delivery.listEnvRecipes(teamId); }
  getIsolationPosture() { return this.delivery.getIsolationPosture(); }
  async _dependencyContext(task) {
    const team = task.teamId ? this._team(task.teamId) : null;
    const workspaceMode = team?.workspaceMode ?? 'isolated';
    const versions = [], sourceIds = [], manifests = [], snapshots = [];
    const rawFilePathsByDep = new Map();
    for (const id of task.dependsOn) {
      const parent = this.store.get(id);
      if (parent?.state !== 'accepted') throw new Error('Dependency acceptance changed before dispatch');
      if (parent.teamId !== task.teamId) throw new Error('Dependency team scope changed');
      if (!parent.acceptance?.snapshotId) throw new Error(`Accepted dependency requires explicit freeze before use: ${id}`);
      const snapshot = await readSnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: parent.acceptance.snapshotId });
      snapshots.push({ id, snapshot });
      const version = { id, snapshotId: parent.acceptance.snapshotId };
      versions.push(version);
      const prefix = `dependencies/${id}`;
      rawFilePathsByDep.set(id, snapshot.manifest.files.map(file => normalizePosixRelPath(file.path)));
      manifests.push({
        ...version,
        attemptId: parent.attemptId,
        ...(parent.title ? { title: parent.title } : {}),
        result: snapshot.manifest.result ? { path: `${prefix}/result.txt`, ...snapshot.manifest.result, evidence: { kind: 'result', id } } : null,
        artifacts: snapshot.manifest.files.map(file => ({
          ...file,
          snapshotPath: `${prefix}/artifacts/${file.path}`,
          path: `${prefix}/artifacts/${file.path}`,
        })),
        hostCompletionStatus: parent.acceptance.hostCompletionStatus ?? parent.completionStatus ?? null,
        acknowledgeHostFailure: parent.acceptance.acknowledgeHostFailure === true,
        reason: parent.acceptance.reason ?? null,
        versionPinned: typeof parent.acceptance.versionPinned === 'boolean' ? parent.acceptance.versionPinned : null,
        acceptedAt: parent.acceptance.at,
        summary: bounded(parent.summary?.text ?? '', 1024),
      });
    }
    this._assertDependencyBindings(task, versions);
    const sections = buildDependencySections(manifests, { workspaceMode });
    return {
      versions,
      sourceIds,
      snapshots,
      manifests,
      rawFilePathsByDep,
      repoMappings: [],
      sections,
      text: sections.map(section => section.text).join(''),
    };
  }
  _enrichDependencyContextForWorktree(dependencyContext, task, worktreeFiles) {
    const fileSet = worktreeFiles instanceof Set ? worktreeFiles : new Set(worktreeFiles ?? []);
    const repoMappings = [];
    for (const manifest of dependencyContext.manifests ?? []) {
      const rawPaths = dependencyContext.rawFilePathsByDep?.get(manifest.id) ?? [];
      manifest.artifacts = (manifest.artifacts ?? []).map((artifact, idx) => {
        const rawRel = rawPaths[idx] ?? normalizePosixRelPath(String(artifact.snapshotPath ?? artifact.path ?? '').replace(/^dependencies\/[^/]+\/artifacts\//, ''));
        const inWorktree = Boolean(rawRel && fileSet.has(rawRel));
        const snapPath = artifact.snapshotPath ?? artifact.path;
        if (!inWorktree) {
          return {
            ...artifact,
            snapshotPath: snapPath,
            inWorktree: false,
          };
        }
        const importHint = computeRepoImportHint(rawRel, task?.writeScopes);
        repoMappings.push({
          dependencyTaskId: manifest.id,
          snapshotPath: snapPath,
          repoPath: rawRel,
          importHint,
        });
        return {
          ...artifact,
          snapshotPath: snapPath,
          repoPath: rawRel,
          inWorktree: true,
          importHint,
        };
      });
    }
    dependencyContext.repoMappings = repoMappings;
    dependencyContext.sections = buildDependencySections(dependencyContext.manifests, { workspaceMode: 'git-worktree' });
    dependencyContext.text = dependencyContext.sections.map(section => section.text).join('');
    return dependencyContext;
  }
  async _materializeDependencies(context, cwd) {
    const files = [];
    for (const { id, snapshot } of context.snapshots) {
      await copySnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: snapshot.id, destination: path.join(cwd, 'dependencies', id) });
      files.push(...snapshot.manifest.files.map(file => ({ ...file, path: `dependencies/${id}/artifacts/${file.path}` })));
      if (snapshot.manifest.result) files.push({ ...snapshot.manifest.result, path: `dependencies/${id}/result.txt` });
      const entries = [{ path: `dependencies/${id}/manifest.json`, data: Buffer.from(JSON.stringify(context.manifests.find(item => item.id === id))) }];
      for (const entry of entries) {
        fs.mkdirSync(path.dirname(path.join(cwd, entry.path)), { recursive: true });
        fs.writeFileSync(path.join(cwd, entry.path), entry.data, { flag: 'wx' });
        files.push({ path: entry.path, sha256: hash(entry.data), bytes: entry.data.length });
      }
    }
    const manifest = {
      files,
      ...(context.repoMappings?.length ? { repoMappings: clone(context.repoMappings) } : {}),
    };
    await this._assertDependencyCopies({ cwd, dependencyManifest: manifest });
    return manifest;
  }
  async _assertDependencyCopies(task) {
    for (const file of task.dependencyManifest?.files ?? []) {
      const actual = await hashArtifact(secureFile(task.cwd, file.path));
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) throw new Error('Dependency materialized copy hash mismatch');
    }
  }
  _assertDependencyBindings(task, versions = task.dependencyVersions ?? []) {
    const bound = task.dependsOn.map(id => ({ id, snapshotId: this.store.get(id)?.acceptance?.snapshotId }));
    if (JSON.stringify(canonical(bound)) !== JSON.stringify(canonical(versions))) throw new Error('Dependency versions changed since dispatch; a new attempt is required');
    for (const id of task.dependsOn) {
      const parent = this.store.get(id);
      if (parent?.state !== 'accepted' || parent.teamId !== task.teamId) throw new Error('Dependency acceptance or team scope changed');
    }
  }
  async _assertDependencyVersions(task) {
    this._assertDependencyBindings(task);
    for (const version of task.dependencyVersions ?? []) await verifySnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: version.snapshotId });
    await this._assertDependencyCopies(task);
    this._assertDependencyBindings(task);
  }
  async _assertResultVersion(task) {
    if (task.resultFile && (await hashArtifact(secureFile(this.dataDir, task.resultFile))).sha256 !== task.resultSha256) throw new Error('Stored result hash mismatch');
  }
  _current(id, attemptId) {
    if (this.closed || !this.store) return null;
    const task = this.store.get(id);
    return task?.attemptId === attemptId && task.executionUnresolved && (executing.has(task.state) || task.state === 'abandoned' || ['unknown', 'paused-unconfirmed', 'cancelled-unconfirmed'].includes(task.state)) ? task : null;
  }
  async _dispatch(task, prompt, budgetReservation = null) {
    const { id, attemptId } = task;
    let durationTimer = null;
    let graceTimer = null;
    let watchdogTimer = null;
    let durationTimedOut = false;
    const turnStartedAtMs = Date.now();
    const ioStats = { count: 0, syncWriteMs: 0, maxSyncWriteMs: 0 };
    const watchdogAlerts = [];
    const watchdog = createStallWatchdog({
      idleThresholdMs: task.stallIdleThresholdMs ?? 120_000,
      repeatErrorThreshold: 3,
      maxTokenBurnWithoutWrite: 400_000,
      startNowMs: turnStartedAtMs,
    });
    const recordWatchdogAlert = alert => {
      if (!alert) return;
      if (watchdogAlerts.length < 10) watchdogAlerts.push(alert);
      try {
        this.store?.event(id, { at: now(), type: 'stall-watchdog-alert', attemptId, ...alert });
      } catch {}
      try {
        this.emit('watchdog-alert', { taskId: id, teamId: task.teamId ?? null, attemptId, ...alert });
      } catch {}
    };
    const buildTelemetrySnapshot = () => ({
      turnMs: Math.max(0, Date.now() - turnStartedAtMs),
      queueMs: task.phaseTimings?.queueMs ?? 0,
      prepMs: task.phaseTimings?.prepMs ?? 0,
      ioStats: {
        count: ioStats.count,
        syncWriteMs: Math.round(ioStats.syncWriteMs * 1000) / 1000,
        maxSyncWriteMs: Math.round(ioStats.maxSyncWriteMs * 1000) / 1000,
      },
      watchdogAlerts: [...watchdogAlerts],
    });
    watchdogTimer = setInterval(() => {
      try {
        if (this.closed || !this._current(id, attemptId)) return;
        for (const alert of watchdog.check(Date.now())) recordWatchdogAlert(alert);
      } catch {}
    }, 30_000);
    watchdogTimer.unref?.();
    try {
      const permission = this._current(id, attemptId);
      if (!permission) {
        if (budgetReservation?.enforced && task.teamId && this.budgetGuard) this.budgetGuard.releaseAttempt(task.teamId, attemptId);
        return;
      }
      if (!this._mayRun(permission)) {
        this._inheritTeamControl(permission);
        permission.executionUnresolved = false;
        permission.attemptId = null; permission.cwd = null;
        permission.state = permission.control === 'pause' ? 'paused' : 'cancelled';
        this._save(permission, 'dispatch-permission-withdrawn');
        if (budgetReservation?.enforced && task.teamId && this.budgetGuard) this.budgetGuard.releaseAttempt(task.teamId, attemptId);
        return;
      }
      const executionAdapter = task.executionKind === 'native' ? this.nativeAdapter : this.adapter;
      if (!executionAdapter) throw Object.assign(new Error('Native execution adapter is unavailable'), { executionNotStarted: true, nativeBlocked: true });
      const dispatchSessionId = task.dispatchedSessionId ?? cleanSessionId(task.sessionId) ?? cleanSessionId(task.teamId ? this.store.team(task.teamId)?.sessionId : null);
      const executionEnv = this.attemptExecutionEnvs.get(attemptId) ?? null;
      const handle = await executionAdapter.start({ ...task, sessionId: dispatchSessionId, ...(executionEnv ? { executionEnv } : {}), prompt }, {
        assertNativePermission: () => {
          const current = this._current(id, attemptId);
          if (current?.state !== 'dispatching' || !this._mayRun(current)) throw new Error('Native execution permission withdrawn before send');
        },
        beforeExecute: async () => {
          if (task.executionKind === 'native') await this.nativeAdapter.preflight(task, { bindingId: task.nativeBindingId, bindingRevision: task.nativeBindingRevision });
          const current = this._current(id, attemptId);
          if (!current || !this._mayRun(current)) throw new Error('Execution permission withdrawn before turn start');
          if (current.teamId) {
            const liveTeam = this.store.team(current.teamId);
            const liveEffectiveSid = cleanSessionId(current.sessionId) ?? cleanSessionId(liveTeam?.sessionId);
            if (!liveTeam || liveEffectiveSid !== (current.dispatchedSessionId ?? null) || (current.expectedTeamRevision != null && liveTeam.revision !== current.expectedTeamRevision && liveEffectiveSid !== (current.dispatchedSessionId ?? null))) {
              throw Object.assign(
                new Error('Team session binding changed before execution start; aborting stale dispatch'),
                { executionNotStarted: true, blocked: true, blockReason: 'preflight', code: 'SESSION_REBOUND' }
              );
            }
          }
          await this._assertDependencyVersions(current);
          const checked = this._current(id, attemptId);
          if (!checked || checked.revision !== current.revision || !this._mayRun(checked)) throw new Error('Execution permission withdrawn during dependency verification');
          if (current.contextManifest) this._contextForTask(current).verifyMaterializedSources(current.contextManifest, current.cwd);
          // Persist the final permission point independently of thread creation.
          this._save(current, 'execution-permitted');
          const stillCurrent = this._current(id, attemptId);
          if (!stillCurrent || !this._mayRun(stillCurrent)) throw new Error('Execution permission withdrawn before turn start');
        },
        onIdentity: async identity => {
          const current = this._current(id, attemptId);
          if (!current) return;
          if (identity.threadId) current.threadId = identity.threadId;
          if (identity.turnId) current.turnId = identity.turnId;
          this._save(current, 'host-identity');
        },
        onEvent: raw => {
          const current = this._current(id, attemptId); if (!current) return;
          const full = JSON.stringify(raw);
          // A worker may create links; never follow them when persisting host data, and cap raw log at 32 MiB per attempt.
          const logDir = this._attemptMetadata(id, attemptId);
          const logFile = path.join(logDir, 'host-events.jsonl');
          const maxHostLogBytes = 32 * 1024 * 1024;
          let appendAllowed = true;
          if (fs.existsSync(logFile)) {
            const logStat = fs.lstatSync(logFile, { bigint: true });
            if (logStat.isSymbolicLink() || !logStat.isFile() || logStat.nlink !== 1n) throw new Error('Host log was linked');
            if (logStat.size >= BigInt(maxHostLogBytes)) appendAllowed = false;
          }
          if (appendAllowed) {
            const line = `${full}\n`;
            const ioStartMs = performance.now();
            fs.appendFileSync(logFile, line);
            const afterStat = fs.lstatSync(logFile, { bigint: true });
            if (afterStat.size >= BigInt(maxHostLogBytes)) {
              fs.appendFileSync(logFile, `${JSON.stringify({ truncated: true, reason: 'host-events log capped at 32 MiB' })}\n`);
            }
            const ioDtMs = performance.now() - ioStartMs;
            ioStats.count += 1;
            ioStats.syncWriteMs += ioDtMs;
            if (ioDtMs > ioStats.maxSyncWriteMs) ioStats.maxSyncWriteMs = ioDtMs;
          }
          try {
            for (const alert of watchdog.onEvent(raw)) recordWatchdogAlert(alert);
          } catch {}
          const parsed = summarizeHostEvent(raw);
          if (raw?.method === 'thread/tokenUsage/updated') {
            const u = raw.params?.tokenUsage ?? raw.params?.usage ?? raw.params;
            try {
              for (const alert of watchdog.onUsage(u)) recordWatchdogAlert(alert);
            } catch {}
            if (current.teamId && this.budgetGuard) {
              const usageUpdate = this.budgetGuard.recordUsageSnapshot(current.teamId, attemptId, current.threadId, u);
              if (usageUpdate?.justBreached) {
                const t = this.store.team(current.teamId);
                if (t && t.control !== 'cancel') {
                  t.control = 'pause';
                  this._saveTeam(t, 'budget-soft-limit-paused');
                  this._applyTeamIntent(t.id, false).catch(() => {});
                }
              }
            }
          }
          if (parsed?.text) {
            this.liveActivity.set(id, { text: parsed.text, at: now() });
            this.emit('activity', { taskId: id, teamId: current.teamId ?? null, text: parsed.text, at: now() });
          }
          if (parsed && parsed.persist === false) return;
          const preview = bounded(full, 2048);
          this.store.event(id, { at: now(), type: 'host-event', attemptId, ...(parsed?.text ? { message: parsed.text } : {}), preview: preview.text, bytes: preview.bytes, truncated: preview.truncated, rawFile: path.relative(this.dataDir, path.join(logDir, 'host-events.jsonl')) });
        }
      });
      let current = this._current(id, attemptId);
      if (!current) { await handle.interrupt().catch(() => {}); return; }
      this.handles.set(id, { attemptId, handle });
      this._inheritTeamControl(current);
      current.threadId ||= handle.threadId ?? null; current.turnId ||= handle.turnId ?? null;
      if (current.control === 'run' && current.state !== 'abandoned') current.state = 'running';
      this._save(current, 'host-started');
      if (current.control !== 'run' && current.state !== 'abandoned') this._interrupt(current);
      let result;
      const isPidAlive = pid => {
        try { process.kill(Number(pid), 0); return true; }
        catch (err) { return err?.code === 'EPERM'; }
      };
      const trackedPids = Array.isArray(handle.pids) ? handle.pids.filter(Boolean) : (handle.pid ? [handle.pid] : []);
      const durationMsLimit = budgetReservation?.maxTaskDurationMs ?? null;
      if (durationMsLimit) {
        let resolveTimeout;
        const timeoutPromise = new Promise(r => { resolveTimeout = r; });
        durationTimer = setTimeout(async () => {
          durationTimedOut = true;
          try { await handle.interrupt?.(); } catch {}
          if (Array.isArray(handle.pids)) {
            for (const pid of handle.pids) killProcessTree(pid);
          } else if (handle.pid) {
            killProcessTree(handle.pid);
          }
          graceTimer = setTimeout(() => {
            const stopConfirmed = trackedPids.length > 0 && trackedPids.every(pid => !isPidAlive(pid));
            resolveTimeout({
              status: stopConfirmed ? 'failed' : 'unknown',
              stopCertified: stopConfirmed,
              durationTimedOut: true,
              text: '',
              error: `budget_exceeded:duration (${durationMsLimit}ms)`,
            });
          }, 300);
          graceTimer.unref?.();
        }, durationMsLimit);
        durationTimer.unref?.();
        result = await Promise.race([handle.completion, timeoutPromise]);
        if (durationTimedOut) {
          const stopConfirmed = trackedPids.length > 0 && trackedPids.every(pid => !isPidAlive(pid));
          result = {
            ...(result && typeof result === 'object' ? result : {}),
            durationTimedOut: true,
            stopCertified: result?.stopCertified ?? stopConfirmed,
            error: `budget_exceeded:duration (${durationMsLimit}ms)`,
            status: stopConfirmed ? 'failed' : (result?.status === 'failed' ? 'failed' : 'unknown'),
          };
        }
      } else {
        result = await handle.completion;
      }
      current = this._current(id, attemptId); if (!current) return;
      if (result?.usage) {
        try {
          for (const alert of watchdog.onUsage(result.usage)) recordWatchdogAlert(alert);
        } catch {}
      }
      this.attemptTelemetry.set(attemptId, buildTelemetrySnapshot());
      await this._finish(current, result);
    } catch (error) {
      const current = this._current(id, attemptId); if (!current) return;
      this._inheritTeamControl(current);
      const telemSnapshot = buildTelemetrySnapshot();
      current.phaseTimings = { queueMs: telemSnapshot.queueMs, prepMs: telemSnapshot.prepMs, turnMs: telemSnapshot.turnMs, verifyMs: 0 };
      current.eventLogStats = telemSnapshot.ioStats;
      current.watchdogAlerts = telemSnapshot.watchdogAlerts;
      if (current.attemptId) {
        const ledger = Array.isArray(current.attemptTelemetryLedger) ? current.attemptTelemetryLedger.filter(e => e?.attemptId !== current.attemptId) : [];
        ledger.push({
          attemptId: current.attemptId,
          attemptGeneration: current.attemptGeneration ?? 0,
          outcome: error.executionNotStarted ? 'not-started' : 'error',
          startedAt: current.startedAt ?? null,
          finishedAt: now(),
          error: error.message ?? null,
          completionStatus: error.executionNotStarted ? 'not-started' : null,
          verificationPassed: null,
          verificationStatus: null,
          failedChecks: [],
          reworkNumber: current.reworkCount ?? 0,
          snapshotImportDiagnostic: null,
          normalizedUsage: normalizeTokenUsage(current.usage ?? null),
          durationMs: telemSnapshot.turnMs,
        });
        current.attemptTelemetryLedger = ledger.slice(-20);
      }
      current.executionUnresolved = !error.executionNotStarted;
      current.completionStatus = error.executionNotStarted ? 'not-started' : null;
      if (current.state !== 'abandoned') {
        if ((error.nativeBlocked || error.blocked) && current.control === 'run') {
          current.state = 'blocked';
          current.blockReason = error.blockReason ?? 'preflight';
          if (error.code) current.blockCode = error.code;
        } else {
          current.state = current.control === 'pause'
            ? (error.executionNotStarted ? 'paused' : 'paused-unconfirmed')
            : current.control === 'cancel'
              ? (error.executionNotStarted ? 'cancelled' : 'cancelled-unconfirmed')
              : error.executionNotStarted ? 'failed' : 'unknown';
        }
      }
      if (error.executionNotStarted && current.state === 'blocked' && (error.code === 'SESSION_UNAVAILABLE' || error.code === 'SESSION_REBOUND' || error.blockReason === 'session-unavailable') && current.cwd) {
        try {
          const liveTeam = current.teamId ? this.store.team(current.teamId) : null;
          if (current.workspaceMode === 'git-worktree' && liveTeam?.repoPath) {
            await removeAttemptWorktree({ repoPath: liveTeam.repoPath, cwd: current.cwd, allowedBaseDir: [path.join(this.dataDir, 'workspaces'), path.join(this.dataDir, 'wt-pools')] });
          } else {
            const wsRoot = path.resolve(this.dataDir, 'workspaces');
            const targetCwd = path.resolve(current.cwd);
            const rel = path.relative(wsRoot, targetCwd);
            if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(targetCwd) && !fs.lstatSync(targetCwd).isSymbolicLink()) {
              fs.rmSync(targetCwd, { recursive: true, force: true });
            }
          }
          current.cwd = null;
          current.attemptId = null;
        } catch {}
      }
      current.error = `${error.executionNotStarted ? 'Execution did not start' : 'Execution outcome unknown'}: ${error.message}`;
      current.runtimeError = current.error;
      this._save(current, error.executionNotStarted ? (current.state === 'blocked' ? 'session-blocked' : 'execution-not-started') : 'execution-unknown');
    } finally {
      clearTimeout(durationTimer);
      clearTimeout(graceTimer);
      clearInterval(watchdogTimer);
      this.attemptExecutionEnvs.delete(attemptId);
      this.attemptTelemetry.delete(attemptId);
      try { this._cleanupAttemptTempDirs(task); } catch {}
      if (this.handles.get(id)?.attemptId === attemptId) this.handles.delete(id);
      const afterTask = this.store ? this.store.get(id) : null;
      if (budgetReservation?.enforced && task.teamId && this.budgetGuard) {
        if (!afterTask?.executionUnresolved || afterTask.state === 'failed' || afterTask?.attemptId !== attemptId) {
          this.budgetGuard.releaseAttempt(task.teamId, attemptId);
        }
      }
    }
  }
  _cleanupAttemptTempDirs(attemptMeta) {
    const accel = attemptMeta?.accelerationStatus;
    if (!accel || !this.dataDir) return;
    const dataRoot = path.resolve(this.dataDir);
    for (const candidatePath of [accel.overlayDir, accel.attemptCacheDir]) {
      if (typeof candidatePath !== 'string' || !candidatePath) continue;
      try {
        const resolved = path.resolve(candidatePath);
        const rel = path.relative(dataRoot, resolved);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        if (!fs.existsSync(resolved)) continue;
        if (fs.lstatSync(resolved).isSymbolicLink()) continue;
        fs.rmSync(resolved, { recursive: true, force: true });
      } catch {}
    }
  }
  _attemptMetadata(id, attemptId) {
    let dirname = this.dataDir;
    for (const segment of ['attempts', id, attemptId]) {
      dirname = path.join(dirname, segment);
      if (fs.existsSync(dirname) && fs.lstatSync(dirname).isSymbolicLink()) throw new Error('Attempt metadata directory was linked');
      fs.mkdirSync(dirname, { recursive: true });
    }
    return dirname;
  }
  async _finish(task, result) {
    const key = `${task.id}:${task.attemptId}`;
    if (this.finishing.has(key)) return this.finishing.get(key);
    const pending = Promise.resolve().then(() => this._finishOnce(task, result));
    this.finishing.set(key, pending);
    try { return await pending; } finally { this.finishing.delete(key); }
  }
  async _finishOnce(task, result) {
    const text = String(result.text ?? '');
    const dirname = this._attemptMetadata(task.id, task.attemptId);
    const filename = path.join(dirname, `result-${randomUUID()}.txt`);
    fs.writeFileSync(filename, text, { flag: 'wx' });
    task.resultFile = path.relative(this.dataDir, filename); task.resultSha256 = hash(text);
    task.summary = bounded(text, this.resultBudgetBytes); task.summary.limitations = 'Byte-bounded excerpt, not a semantic equivalence guarantee';
    task.usage = result.usage ?? null;
    task.completionStatus = result.status;
    task.executionUnresolved = !['completed', 'failed'].includes(result.status);
    task.runtimeError = result.error ? redactSecretsInText(errorText(result.error)) : null;
    task.error = task.runtimeError;
    let verificationError = null;
    let safeSealedCandidate = null;
    const telem = this.attemptTelemetry.get(task.attemptId) ?? null;
    let verifyMs = 0;
    if (task.state === 'abandoned') { /* Preserve business abandonment while recording runtime evidence. */ }
    else if (task.control === 'pause') task.state = task.executionUnresolved ? 'paused-unconfirmed' : 'paused';
    else if (task.control === 'cancel') task.state = task.executionUnresolved ? 'cancelled-unconfirmed' : 'cancelled';
    else if (result.status === 'completed') {
      const verifyStartedAtMs = Date.now();
      try {
        task.verification = await this._verify(task);
        task.state = task.checks.length ? 'checked' : 'submitted';
        task.snapshotImportDiagnostic = null;
      } catch (error) {
        verificationError = error;
        task.verification = error.verification ?? null;
        safeSealedCandidate = error.safeSealedCandidate ?? null;
        task.state = 'failed';
        task.error = redactSecretsInText(error.message);
        task.snapshotImportDiagnostic = diagnoseSnapshotImportFailure({
          task,
          errorMessage: task.error,
          verification: task.verification,
        });
      }
      verifyMs = Math.max(0, Date.now() - verifyStartedAtMs);
    } else {
      task.state = result.status === 'failed' ? 'failed' : 'unknown';
      task.snapshotImportDiagnostic = task.state === 'failed'
        ? diagnoseSnapshotImportFailure({ task, errorMessage: task.error, verification: task.verification })
        : null;
    }
    const finishedAt = now();
    task.finishedAt = finishedAt;
    task.durationMs = task.startedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(task.startedAt)) : null;
    task.normalizedUsage = normalizeTokenUsage(result.usage ?? null);
    task.phaseTimings = {
      queueMs: task.phaseTimings?.queueMs ?? telem?.queueMs ?? 0,
      prepMs: task.phaseTimings?.prepMs ?? telem?.prepMs ?? 0,
      turnMs: telem?.turnMs ?? task.durationMs ?? 0,
      verifyMs,
    };
    task.eventLogStats = telem?.ioStats ?? task.eventLogStats ?? null;
    task.watchdogAlerts = telem?.watchdogAlerts ?? task.watchdogAlerts ?? [];
    if (this.closed) return;

    let persistedCheckpoint = null;
    if (safeSealedCandidate && !this.closed) {
      const preCheck = this.store.get(task.id);
      if (
        preCheck
        && preCheck.attemptId === task.attemptId
        && (preCheck.attemptGeneration ?? 0) === (task.attemptGeneration ?? 0)
        && preCheck.state !== 'abandoned'
        && preCheck.control === 'run'
      ) {
        const savedPatch = storeGitPatch({
          dataDir: this.dataDir,
          taskId: task.id,
          attemptId: task.attemptId,
          patchBuffer: safeSealedCandidate.patchBuffer,
          patchSha256: safeSealedCandidate.patchSha256,
        });
        persistedCheckpoint = buildSafeCheckpointRecord({
          taskId: task.id,
          attemptId: task.attemptId,
          attemptGeneration: task.attemptGeneration ?? 0,
          baseCommit: safeSealedCandidate.attemptStartCommit,
          candidateTree: safeSealedCandidate.candidateTree,
          patchFile: savedPatch.patchFile,
          patchSha256: savedPatch.patchSha256,
          changedPaths: safeSealedCandidate.changedPaths,
        });
      }
    }

    const tx = this.store.transaction(() => {
      const current = this.store.get(task.id);
      if (
        !current
        || current.attemptId !== task.attemptId
        || (current.attemptGeneration ?? 0) !== (task.attemptGeneration ?? 0)
        || (task.attemptPreimageHash && current.attemptPreimageHash !== task.attemptPreimageHash)
        || !current.executionUnresolved
        || ![...executing, 'unknown', 'paused-unconfirmed', 'cancelled-unconfirmed', 'abandoned'].includes(current.state)
      ) {
        if (current) {
          const reason = current.attemptId !== task.attemptId
            ? 'attempt_id_mismatch'
            : (current.attemptGeneration ?? 0) !== (task.attemptGeneration ?? 0)
              ? 'attempt_generation_stale'
              : (task.attemptPreimageHash && current.attemptPreimageHash !== task.attemptPreimageHash)
                ? 'attempt_preimage_mismatch'
                : 'execution_already_resolved';
          this.store.event(current.id, {
            at: now(),
            type: 'stale-attempt-rejected',
            staleAttemptId: task.attemptId,
            staleAttemptGeneration: task.attemptGeneration ?? 0,
            activeAttemptId: current.attemptId ?? null,
            activeAttemptGeneration: current.attemptGeneration ?? 0,
            reason,
          });
        }
        return { rejected: true };
      }

      const abandoned = current.state === 'abandoned';
      // Retain newer control/reconciliation metadata; only this bounded attempt generation may merge results.
      for (const key of ['resultFile', 'resultSha256', 'summary', 'usage', 'normalizedUsage', 'phaseTimings', 'eventLogStats', 'watchdogAlerts', 'completionStatus', 'executionUnresolved', 'runtimeError', 'error', 'verification', 'snapshotImportDiagnostic', 'state', 'finishedAt', 'durationMs']) {
        current[key] = task[key];
      }
      const target = current;
      if (abandoned) target.state = 'abandoned';
      else if (target.control === 'pause') target.state = target.executionUnresolved ? 'paused-unconfirmed' : 'paused';
      else if (target.control === 'cancel') target.state = target.executionUnresolved ? 'cancelled-unconfirmed' : 'cancelled';
      if (task.attemptId) {
        const ledger = Array.isArray(target.attemptTelemetryLedger)
          ? target.attemptTelemetryLedger.filter(e => e?.attemptId !== task.attemptId)
          : [];
        const failedChecks = (target.verification?.checks ?? [])
          .filter(check => check && check.passed === false)
          .map(check => ({
            ...(check.id ? { id: check.id } : {}),
            type: check.type,
            path: check.path,
            error: redactSecretsInText(check.error ?? 'failed'),
          }));
        ledger.push({
          attemptId: task.attemptId,
          attemptGeneration: task.attemptGeneration ?? 0,
          outcome: target.state,
          startedAt: target.startedAt ?? null,
          finishedAt: target.finishedAt ?? null,
          durationMs: task.durationMs ?? null,
          completionStatus: target.completionStatus ?? null,
          verificationPassed: target.verification ? target.verification.passed === true : null,
          verificationStatus: target.verification?.status ?? null,
          failedChecks,
          error: target.error ?? null,
          reworkNumber: target.reworkCount ?? 0,
          snapshotImportDiagnostic: target.snapshotImportDiagnostic ?? null,
          normalizedUsage: task.normalizedUsage ?? normalizeTokenUsage(task.usage ?? null),
        });
        target.attemptTelemetryLedger = ledger.slice(-20);
      }

      if (['checked', 'submitted'].includes(target.state) && !target.executionUnresolved && result.status === 'completed' && !abandoned) {
        target.artifactDigest = computeArtifactDigest({
          files: target.verification?.files ?? [],
          candidateTree: target.verification?.git?.candidateTree ?? null,
          patchSha256: target.verification?.git?.patchSha256 ?? null,
          resultSha256: target.resultSha256 ?? null,
        });
      } else {
        target.artifactDigest = null;
      }

      if (persistedCheckpoint && !abandoned && target.control === 'run' && target.state === 'failed') {
        target.lastSafeCheckpoint = persistedCheckpoint;
      }

      let softPausedTeamId = null;
      if (result.usage && target.teamId && this.budgetGuard) {
        const usageUpdate = this.budgetGuard.recordUsageSnapshot(target.teamId, target.attemptId, target.threadId, result.usage);
        if (usageUpdate?.justBreached) {
          const t = this.store.team(target.teamId);
          if (t && t.control !== 'cancel') {
            t.control = 'pause';
            this._saveTeam(t, 'budget-soft-limit-paused');
            softPausedTeamId = t.id;
          }
        }
      }

      let breakerTripped = false;
      if (target.teamId && this.budgetGuard) {
        if (['checked', 'submitted', 'accepted'].includes(target.state)) {
          this.budgetGuard.clearTaskErrorStreak(target.teamId, target.id);
        } else if (target.state === 'failed' && !abandoned) {
          const breaker = this.budgetGuard.recordTaskFailure(target.teamId, target.id, target.error || target.runtimeError || 'failed');
          if (breaker?.tripBreaker) {
            breakerTripped = true;
            target.control = 'pause';
            target.state = 'paused';
            target.blockReason = 'same_error_breaker';
            target.error = `Same error repeated ${breaker.consecutiveCount} times (fingerprint ${breaker.fingerprint}); paused for human review: ${target.error || ''}`;
          }
        }
        if (!target.executionUnresolved) {
          this.budgetGuard.releaseAttempt(target.teamId, target.attemptId);
        }
      }

      const isDurationTimedOut = Boolean(result.durationTimedOut || String(result.error || '').startsWith('budget_exceeded:duration'));
      if (isDurationTimedOut) target.durationTimedOut = true;

      let failureClass = null;
      if (!abandoned && ['checked', 'submitted', 'accepted'].includes(target.state)) {
        target.lastFailureCategory = null;
        target.lastRetryDigest = null;
      } else if (!abandoned && (target.state === 'failed' || target.state === 'unknown' || result.status === 'interrupted' || breakerTripped)) {
        failureClass = classifyAttemptFailure({
          result,
          verification: target.verification,
          error: verificationError ?? target.error,
          durationTimedOut: isDurationTimedOut,
          breakerTripped,
        });
        target.lastFailureCategory = failureClass.category;
        if (failureClass.escalatable) {
          target.escalatableFailureCount = (target.escalatableFailureCount ?? 0) + 1;
        }
      }

      const retryOnVerifFail = Boolean(
        target.retryOnVerificationFailure
        ?? (target.teamId ? this.store.team(target.teamId)?.retryOnVerificationFailure : false),
      );
      const retryEligible = Boolean(
        failureClass?.retryable
        && (
          (result.status === 'failed' && !target.verification)
          || (retryOnVerifFail && failureClass.category === 'verification_failed')
        ),
      );
      const willAutoRetry = Boolean(
        !isDurationTimedOut
        && !breakerTripped
        && !this.closed
        && !abandoned
        && !target.executionUnresolved
        && target.control === 'run'
        && target.state === 'failed'
        && (target.maxRetries ?? 0) > (target.retryCount ?? 0)
        && this._mayRun(target)
        && retryEligible,
      );

      if (!abandoned && (willAutoRetry || failureClass?.category === 'verification_failed')) {
        let digest = extractMinimalFailureDigest({
          verification: target.verification,
          error: verificationError ?? target.error,
          maxBytes: 1500,
        });
        if (target.snapshotImportDiagnostic?.message) {
          digest = [target.snapshotImportDiagnostic.message, digest].filter(Boolean).join('\n');
        }
        target.lastRetryDigest = digest ? digest.slice(0, 2000) : null;
      } else if (!abandoned && target.state === 'failed') {
        target.lastRetryDigest = null;
      }

      const changes = [];
      changes.push(this._writeChange(target, breakerTripped ? 'same-error-breaker-tripped' : 'execution-result', {
        status: result.status,
        ...(failureClass ? { failureCategory: failureClass.category } : {}),
        ...(willAutoRetry ? { autoRetryPending: true } : {}),
      }));

      if (willAutoRetry && !this.closed && this._mayRun(target)) {
        const attemptNum = (target.retryCount ?? 0) + 1;
        const backoffMs = Math.min(30000, this.retryBaseDelayMs * (2 ** (attemptNum - 1)));
        const lastFailure = target.error;
        target.retryCount = attemptNum;
        target.nextRetryAt = Date.now() + backoffMs;
        target.state = 'queued';
        target.blockReason = null;
        target.error = null;
        changes.push(this._writeChange(target, 'auto-retry-scheduled', {
          retryCount: attemptNum,
          maxRetries: target.maxRetries,
          backoffMs,
          lastError: lastFailure,
          nextRetryAt: new Date(target.nextRetryAt).toISOString(),
          failureCategory: failureClass?.category ?? null,
          escalatableFailureCount: target.escalatableFailureCount ?? 0,
        }));
      }

      return { rejected: false, abandoned, task: clone(target), changes, softPausedTeamId };
    });

    if (tx.rejected) return;
    this.liveActivity.delete(tx.task.id);
    for (const ch of tx.changes) this.emit('change', ch);
    if (tx.softPausedTeamId) this._applyTeamIntent(tx.softPausedTeamId, false).catch(() => {});

    if (!this.closed && !tx.abandoned && tx.task.autoAccept === true && result.status === 'completed' && !tx.task.executionUnresolved && this._mayRun(tx.task) && tx.task.state === 'checked' && tx.task.checks.length > 0 && tx.task.checks.some(check => check.type === 'node_test') && tx.task.verification?.passed === true) {
      try {
        await this.accept(tx.task.id, {
          expectedRevision: tx.task.revision,
          expectedAttemptId: tx.task.attemptId,
          expectedAttemptGeneration: tx.task.attemptGeneration ?? 0,
          expectedPreimageHash: tx.task.attemptPreimageHash ?? null,
          expectedArtifactDigest: tx.task.artifactDigest ?? null,
          actor: 'engine:auto-verified',
          reason: 'Auto-accepted after all registered verification checks passed',
        });
        return;
      } catch (error) {
        this.emit('diagnostic', { taskId: tx.task.id, error: `Auto-accept skipped: ${error.message}` });
      }
    }
    this.runDue().catch(() => {});
  }
  async _verify(task) {
    if (this.verifying.has(task.id)) throw new Error('Task verification is already running');
    const needsEvidence = task.checks.some(isBehavioralCheck) || task.workspaceMode === 'git-worktree';
    const pending = verifyArtifacts({
      task,
      sourceStore: this._contextForTask(task),
      evidenceDir: needsEvidence ? this._attemptMetadata(task.id, task.attemptId) : null,
      dataDir: this.dataDir,
      excludeEngineDirs: task.engineMaterializedDirs ?? [],
    });
    this.verifying.set(task.id, pending);
    try { return await pending; } finally { this.verifying.delete(task.id); }
  }
  _verificationFailure(task, error) {
    if (this.closed || this.verifying.has(task.id) || this._task(task.id).revision !== task.revision) return;
    const safeMsg = redactSecretsInText(error.message);
    task.state = 'failed'; task.error = safeMsg; task.artifactDigest = null;
    task.verification = error.verification ?? { at: now(), status: 'failed', passed: false, files: [], checks: [], error: safeMsg };
    this._save(task, 'verification-failed');
  }
  async verify(id) {
    const task = this._task(id);
    if (task.control !== 'run' || task.executionUnresolved || !['failed', 'submitted', 'checked'].includes(task.state) || !task.cwd) throw new Error('Artifact recheck requires a known terminal attempt with run control');
    if (!task.checks.length) throw new Error('Artifact recheck requires built-in checks');
    let verification;
    try { verification = await this._verify(task); }
    catch (error) { this._verificationFailure(task, error); throw error; }
    if (this._task(id).revision !== task.revision) throw new Error('Task changed during verification; recheck required');
    // Preserve host failure even when the existing artifact passes all checks.
    if (task.completionStatus === 'failed') task.runtimeError ??= task.error;
    task.error = task.runtimeError ?? null;
    task.verification = verification; task.state = 'checked';
    task.artifactDigest = task.completionStatus === 'completed'
      ? computeArtifactDigest({
          files: verification.files ?? [],
          candidateTree: verification.git?.candidateTree ?? null,
          patchSha256: verification.git?.patchSha256 ?? null,
          resultSha256: task.resultSha256 ?? null,
        })
      : null;
    return this._save(task, 'artifacts-rechecked', { hostCompletionStatus: task.completionStatus, artifactOnly: verification.artifactOnly });
  }
  async accept(id, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Acceptance options must be an object');
    const {
      expectedRevision,
      expectedAttemptId,
      expectedAttemptGeneration,
      expectedPreimageHash,
      expectedArtifactDigest,
      acknowledgeHostFailure = false,
    } = options;
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('expectedRevision must be a non-negative safe integer');
    if (expectedAttemptId !== undefined && expectedAttemptId !== null && (typeof expectedAttemptId !== 'string' || !expectedAttemptId.trim())) throw new Error('expectedAttemptId must be a non-empty string');
    if (expectedAttemptGeneration !== undefined && (!Number.isSafeInteger(expectedAttemptGeneration) || expectedAttemptGeneration < 0)) throw new Error('expectedAttemptGeneration must be a non-negative safe integer');
    if (expectedPreimageHash !== undefined && expectedPreimageHash !== null && (typeof expectedPreimageHash !== 'string' || !expectedPreimageHash.trim())) throw new Error('expectedPreimageHash must be a non-empty string');
    if (expectedArtifactDigest !== undefined && expectedArtifactDigest !== null && (typeof expectedArtifactDigest !== 'string' || !expectedArtifactDigest.trim())) throw new Error('expectedArtifactDigest must be a non-empty string');
    if (typeof acknowledgeHostFailure !== 'boolean') throw new Error('acknowledgeHostFailure must be boolean');
    if (options.reason != null && (typeof options.reason !== 'string' || !options.reason.trim() || options.reason.length > 2000)) throw new Error('Acceptance reason must be non-empty and at most 2000 characters');
    if (options.actor !== undefined && (typeof options.actor !== 'string' || !options.actor.trim() || options.actor.length > 200)) throw new Error('Acceptance actor must be non-empty and at most 200 characters');
    const reason = options.reason?.trim() ?? null, actor = options.actor?.trim() ?? 'unknown';
    const task = this._task(id);
    if (expectedRevision !== undefined && expectedRevision !== task.revision) throw new Error('Task revision changed; refresh before acceptance');
    assertFencingMatch({
      actual: {
        attemptId: task.attemptId ?? null,
        attemptGeneration: task.attemptGeneration ?? 0,
        preimageHash: task.attemptPreimageHash ?? null,
        artifactDigest: task.artifactDigest ?? null,
      },
      expected: {
        ...(expectedAttemptId !== undefined ? { attemptId: expectedAttemptId } : {}),
        ...(expectedAttemptGeneration !== undefined ? { attemptGeneration: expectedAttemptGeneration } : {}),
        ...(expectedPreimageHash !== undefined && expectedPreimageHash !== null ? { preimageHash: expectedPreimageHash } : {}),
        ...(expectedArtifactDigest !== undefined && expectedArtifactDigest !== null ? { artifactDigest: expectedArtifactDigest } : {}),
      },
      context: 'acceptance-preflight',
    });
    if (!['checked', 'submitted'].includes(task.state) || task.executionUnresolved || task.control !== 'run') throw new Error('Task is not ready for acceptance');
    if (task.checks.length && task.verification?.passed !== true) throw new Error('Task is not ready for acceptance: checks have not passed');
    if (task.completionStatus === 'failed' && !acknowledgeHostFailure) throw new Error('Failed host completion requires acknowledgeHostFailure: true and a reason');
    if (task.completionStatus === 'failed' && !reason) throw new Error('Failed host completion acceptance requires a reason');
    let verification, snapshot;
    const isWorktree = task.workspaceMode === 'git-worktree';
    const team = task.teamId ? this._team(task.teamId) : null;
    try {
      await this._assertDependencyVersions(task);
      await this._assertResultVersion(task);
      if (isWorktree) {
        verification = await this._verify(task);
        const prevGit = task.verification?.git;
        const nextGit = verification.git;
        if (!prevGit?.candidateTree || nextGit?.candidateTree !== prevGit.candidateTree || nextGit?.attemptStartCommit !== prevGit.attemptStartCommit || nextGit?.patchSha256 !== prevGit.patchSha256) {
          throw new Error('Artifact hashes changed after verification');
        }
        if (JSON.stringify(verification.files) !== JSON.stringify(task.verification?.files ?? [])) {
          throw new Error('Artifact hashes changed after verification');
        }
        await this._assertResultVersion(task);
        const freezeExportDir = path.join(this._attemptMetadata(task.id, task.attemptId), `freeze-export-${randomUUID()}`);
        try {
          await exportCandidateForTesting({ cwd: task.cwd, candidateCommit: verification.git.candidateCommit, destDir: freezeExportDir });
          snapshot = await freezeSnapshot({
            root: path.join(this.dataDir, 'artifact-snapshots'),
            cwd: freezeExportDir,
            resultFile: task.resultFile ? secureFile(this.dataDir, task.resultFile) : null,
            resultSha256: task.resultSha256,
            files: [...new Map(verification.files.map(file => [file.path, file])).values()],
          });
        } finally {
          if (fs.existsSync(freezeExportDir)) {
            try { fs.rmSync(freezeExportDir, { recursive: true, force: true }); } catch {}
          }
        }
      } else {
        if (JSON.stringify(await artifactFiles(task)) !== JSON.stringify(task.verification?.files ?? [])) throw new Error('Artifact hashes changed after verification');
        verification = await this._verify(task);
        if (JSON.stringify(verification.files) !== JSON.stringify(task.verification?.files ?? [])) throw new Error('Artifact hashes changed after verification');
        if (JSON.stringify(await artifactFiles(task)) !== JSON.stringify(verification.files)) throw new Error('Artifact hashes changed during acceptance');
        await this._assertResultVersion(task);
        snapshot = await this._freezeTask(task, verification.files);
      }
      await this._assertDependencyVersions(task);
      await this._assertResultVersion(task);
    } catch (error) { this._verificationFailure(task, error); throw error; }
    if (!Array.isArray(snapshot?.manifest?.files)) throw new Error('Frozen snapshot manifest missing files for acceptance');
    const reverifiedDigest = computeArtifactDigest({
      files: snapshot.manifest.files,
      candidateTree: verification.git?.candidateTree ?? null,
      patchSha256: verification.git?.patchSha256 ?? null,
      resultSha256: snapshot.manifest.result?.sha256 ?? task.resultSha256 ?? null,
    });
    const worktreeToClean = isWorktree && team?.repoPath && task.cwd ? { repoPath: team.repoPath, cwd: task.cwd } : null;
    const acceptedTx = this.store.transaction(() => {
      const current = this.store.get(id);
      if (!current || current.revision !== task.revision) throw new Error('Task changed during verification; recheck required');
      if (current.artifactDigest && reverifiedDigest !== current.artifactDigest) {
        assertFencingMatch({
          actual: { artifactDigest: reverifiedDigest },
          expected: { artifactDigest: current.artifactDigest },
          context: 'acceptance-snapshot-integrity',
        });
      }
      assertFencingMatch({
        actual: {
          attemptId: current.attemptId ?? null,
          attemptGeneration: current.attemptGeneration ?? 0,
          preimageHash: current.attemptPreimageHash ?? null,
          artifactDigest: reverifiedDigest,
        },
        expected: {
          attemptId: task.attemptId ?? null,
          attemptGeneration: task.attemptGeneration ?? 0,
          preimageHash: task.attemptPreimageHash ?? null,
          ...(expectedAttemptId !== undefined ? { attemptId: expectedAttemptId } : {}),
          ...(expectedAttemptGeneration !== undefined ? { attemptGeneration: expectedAttemptGeneration } : {}),
          ...(expectedPreimageHash !== undefined && expectedPreimageHash !== null ? { preimageHash: expectedPreimageHash } : {}),
          ...(expectedArtifactDigest !== undefined && expectedArtifactDigest !== null ? { artifactDigest: expectedArtifactDigest } : {}),
        },
        context: 'acceptance-commit',
      });
      current.artifactDigest = reverifiedDigest;
      current.verification = verification;
      current.state = 'accepted';
      current.acceptance = {
        at: now(),
        kind: actor === 'engine:auto-verified' ? 'auto-verified-acceptance' : 'explicit-caller-acceptance',
        independentQualityGuarantee: false,
        actor,
        actorAssurance: 'caller-reported',
        reason,
        acknowledgeHostFailure,
        expectedRevision: expectedRevision ?? null,
        observedRevision: current.revision,
        versionPinned: expectedRevision !== undefined,
        snapshotId: snapshot.id,
        ...(isWorktree && verification.git ? { git: { ...clone(verification.git), repoPath: team?.repoPath ?? null, baseCommit: team?.baseCommit ?? null } } : {}),
        hostCompletionStatus: current.completionStatus ?? null,
        attemptId: current.attemptId,
        attemptGeneration: current.attemptGeneration ?? 0,
        preimageHash: current.attemptPreimageHash ?? null,
        artifactDigest: reverifiedDigest,
        resultFile: current.resultFile ?? null,
        resultSha256: current.resultSha256 ?? null,
        artifacts: clone(verification.files),
        checks: clone(verification.checks),
        checkDefinitions: clone(current.checks),
        verifiedAt: verification.at,
        dependencyVersions: clone(current.dependencyVersions ?? []),
      };
      const change = this._writeChange(current, 'accepted');
      return { value: clone(current), change };
    });
    this.emit('change', acceptedTx.change);
    const value = acceptedTx.value;
    if (worktreeToClean) {
      await removeAttemptWorktree({
        ...worktreeToClean,
        allowedBaseDir: [path.join(this.dataDir, 'workspaces'), path.join(this.dataDir, 'wt-pools')],
      }).catch(err => {
        this.emit('diagnostic', { taskId: task.id, error: `Worktree cleanup warning after acceptance: ${err.message}` });
      });
    }
    this.runDue().catch(() => {}); return value;
  }
  async acceptAllChecked(teamId, { actor = 'local-http:unidentified' } = {}) {
    const team = this._team(teamId);
    const tasks = this.store.teamTasks(team.id);
    const accepted = [], skipped = [], failed = [];
    for (const task of tasks) {
      if (task.state !== 'checked' || task.executionUnresolved || task.control !== 'run' || task.completionStatus === 'failed' || task.verification?.passed !== true) {
        skipped.push({ taskId: task.id, state: task.state, reason: task.state === 'accepted' ? 'already-accepted' : 'not-verified-eligible' });
        continue;
      }
      try {
        const updated = await this.accept(task.id, {
          expectedRevision: task.revision,
          expectedAttemptId: task.attemptId ?? undefined,
          expectedAttemptGeneration: task.attemptGeneration ?? 0,
          expectedPreimageHash: task.attemptPreimageHash ?? undefined,
          expectedArtifactDigest: task.artifactDigest ?? undefined,
          actor,
          reason: 'Batch-accepted verified task from team overview',
        });
        accepted.push({ taskId: updated.id, title: updated.title, revision: updated.revision, snapshotId: updated.acceptance?.snapshotId ?? null });
      } catch (error) {
        failed.push({ taskId: task.id, title: task.title, error: error.message });
      }
    }
    return { teamId: team.id, accepted, skipped, failed };
  }
  _freezeTask(task, files) {
    return freezeSnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), cwd: task.cwd,
      resultFile: task.resultFile ? secureFile(this.dataDir, task.resultFile) : null, resultSha256: task.resultSha256,
      files: [...new Map(files.map(file => [file.path, file])).values()] });
  }
  async freeze(id, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Freeze options must be an object');
    const { expectedRevision } = options;
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('expectedRevision must be a non-negative safe integer');
    if (options.actor !== undefined && (typeof options.actor !== 'string' || !options.actor.trim() || options.actor.length > 200)) throw new Error('Freeze actor must be non-empty and at most 200 characters');
    const task = this._task(id);
    if (expectedRevision !== undefined && expectedRevision !== task.revision) throw new Error('Task revision changed; refresh before freeze');
    if (task.state !== 'accepted' || task.executionUnresolved || !task.acceptance) throw new Error('Freeze requires an accepted terminal task');
    if (task.acceptance.snapshotId) {
      await verifySnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: task.acceptance.snapshotId });
      if (this._task(id).revision !== task.revision) throw new Error('Task changed during freeze; refresh required');
      return task;
    }
    const files = task.acceptance.artifacts;
    if (!Array.isArray(files) || task.acceptance.resultSha256 !== task.resultSha256 || task.acceptance.attemptId !== task.attemptId) throw new Error('Recorded acceptance version changed; cannot freeze');
    if (JSON.stringify(await artifactFiles(task, files)) !== JSON.stringify(files)) throw new Error('Recorded acceptance artifact hashes changed; cannot freeze');
    await this._assertResultVersion(task);
    const snapshot = await this._freezeTask(task, files);
    if (this._task(id).revision !== task.revision) throw new Error('Task changed during freeze; refresh required');
    task.acceptance.snapshotId = snapshot.id;
    task.acceptance.snapshotFreeze = { at: now(), actor: options.actor?.trim() ?? 'unknown', actorAssurance: 'caller-reported', observedRevision: task.revision, versionPinned: expectedRevision !== undefined, originalChecksReplayed: false };
    const value = this._save(task, 'snapshot-frozen'); this.runDue().catch(() => {}); return value;
  }
  abandon(id, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Abandon options must be an object');
    const { expectedRevision } = options;
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('expectedRevision must be a non-negative safe integer');
    for (const [key, limit] of [['reason', 2000], ['evidence', 4000]]) if (typeof options[key] !== 'string' || !options[key].trim() || options[key].length > limit) throw new Error(`Abandon ${key} must be non-empty and at most ${limit} characters`);
    if (options.actor !== undefined && (typeof options.actor !== 'string' || !options.actor.trim() || options.actor.length > 200)) throw new Error('Abandon actor must be non-empty and at most 200 characters');
    const task = this._task(id);
    if (task.teamId) this._assertNoActiveDeliveryPublish(task.teamId, 'abandon a team task');
    if (expectedRevision !== undefined && expectedRevision !== task.revision) throw new Error('Task revision changed; refresh before abandonment');
    if (!task.executionUnresolved || !['unknown', 'paused-unconfirmed', 'cancelled-unconfirmed'].includes(task.state)) throw new Error('Abandon requires an unknown unresolved execution');
    task.abandonment = { at: now(), actor: options.actor?.trim() ?? 'unknown', actorAssurance: 'caller-reported', reason: options.reason.trim(), evidence: options.evidence.trim(), observedRevision: task.revision, versionPinned: expectedRevision !== undefined };
    task.state = 'abandoned'; task.control = 'cancel'; delete task.teamPauseOrigin;
    const value = this._save(task, 'abandoned', { executionUnresolved: task.executionUnresolved, abandonment: clone(task.abandonment) }); this.runDue().catch(() => {}); return value;
  }
  resolveUnresolved(id, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Resolve-unresolved options must be an object');
    const { expectedRevision, expectedAttemptId } = options;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('expectedRevision is required and must be a non-negative safe integer');
    if (expectedAttemptId !== undefined && (typeof expectedAttemptId !== 'string' || !expectedAttemptId.trim() || expectedAttemptId.length > 120)) {
      throw new Error('expectedAttemptId must be a non-empty string up to 120 characters');
    }
    for (const [key, limit] of [['reason', 2000], ['evidence', 4000]]) if (typeof options[key] !== 'string' || !options[key].trim() || options[key].length > limit) throw new Error(`Resolve-unresolved ${key} must be non-empty and at most ${limit} characters`);
    if (options.actor !== undefined && (typeof options.actor !== 'string' || !options.actor.trim() || options.actor.length > 200)) throw new Error('Resolve-unresolved actor must be non-empty and at most 200 characters');
    const task = this._task(id);
    if (expectedRevision !== task.revision) throw new Error('Task revision changed; refresh before resolving unresolved execution');
    if (expectedAttemptId !== undefined && expectedAttemptId !== task.attemptId) throw new Error('Task attempt changed; refresh before resolving unresolved execution');
    if (task.state !== 'abandoned' || task.executionUnresolved !== true) throw new Error('Resolve-unresolved requires an abandoned task with unresolved execution');
    if (this.handles.has(task.id)) throw new Error('Task still has an active in-process execution handle; cannot release unresolved slot');
    const key = `${task.id}:${task.attemptId}`;
    if (this.recoveryInFlight.has(key) || this.finishing.has(key)) throw new Error('Reconciliation or completion is currently in flight; retry after it settles');
    task.unresolvedResolution = {
      at: now(),
      actor: options.actor?.trim() ?? 'unknown',
      actorAssurance: 'caller-reported',
      reason: options.reason.trim(),
      evidence: options.evidence.trim(),
      observedRevision: task.revision,
      versionPinned: true,
      stopCertified: false,
      priorState: task.state,
      priorCompletionStatus: task.completionStatus ?? null,
      priorAttemptId: task.attemptId ?? null,
      priorThreadId: task.threadId ?? null,
      priorTurnId: task.turnId ?? null,
    };
    task.executionUnresolved = false;
    if (task.teamId && task.attemptId && this.budgetGuard) {
      this.budgetGuard.releaseAttempt(task.teamId, task.attemptId);
    }
    const value = this._save(task, 'unresolved-resolved', {
      executionUnresolved: false,
      stopCertified: false,
      unresolvedResolution: clone(task.unresolvedResolution),
    });
    this.runDue().catch(() => {});
    return value;
  }
  _inheritTeamControl(task) {
    if (task.state === 'abandoned') return;
    if (!task.teamId) return;
    const team = this._team(task.teamId);
    if (team.control === 'pause' && task.control === 'run') {
      task.control = 'pause'; task.teamPauseOrigin = { teamId: team.id, priorControl: 'run' };
    } else if (team.control === 'cancel') { task.control = 'cancel'; delete task.teamPauseOrigin; }
  }
  async control(id, action, { teamId: originTeamId } = {}) {
    const task = this._task(id);
    if (task.state === 'abandoned') throw new Error('Abandoned tasks cannot be controlled');
    if (!['pause', 'resume', 'cancel'].includes(action)) throw new Error('Unsupported control action');
    let restoredRetrySchedule = false;
    if (action === 'resume') {
      if (task.teamId && this._team(task.teamId).control !== 'run') throw new Error('Team must be running before a task can resume');
      if (task.executionUnresolved) throw new Error('Unresolved attempt requires read-only reconciliation before resume');
      if (task.control !== 'pause') throw new Error('Task is not paused');
      task.control = 'run';
      if (task.state === 'paused' && task.pausedRetrySchedule?.priorState === 'queued') {
        task.state = 'queued';
        task.nextRetryAt = task.pausedRetrySchedule.originalNextRetryAt ?? null;
        restoredRetrySchedule = true;
        delete task.pausedRetrySchedule;
      } else if (!task.attemptId) {
        task.state = 'queued';
      } else if (task.state === 'paused') {
        if (task.completionStatus === 'not-started' || ((task.reworkCount ?? 0) > 0 && task.completionStatus === null && task.resultFile === null)) {
          task.state = 'queued';
        } else if (task.resultFile && task.completionStatus === 'completed') {
          try {
            task.verification = await this._verify(task);
            task.state = task.checks.length ? 'checked' : 'submitted';
            task.error = null;
            task.snapshotImportDiagnostic = null;
            task.artifactDigest = computeArtifactDigest({
              files: task.verification?.files ?? [],
              candidateTree: task.verification?.git?.candidateTree ?? null,
              patchSha256: task.verification?.git?.patchSha256 ?? null,
              resultSha256: task.resultSha256 ?? null,
            });
          } catch (verifyError) {
            const safeMsg = redactSecretsInText(verifyError.message);
            task.state = 'failed';
            task.error = safeMsg;
            task.artifactDigest = null;
            task.verification = verifyError.verification ?? {
              at: now(),
              status: 'failed',
              passed: false,
              files: [],
              checks: [],
              error: safeMsg,
            };
            task.snapshotImportDiagnostic = diagnoseSnapshotImportFailure({
              task,
              errorMessage: safeMsg,
              verification: task.verification,
            });
          }
        } else if (task.completionStatus === 'failed') {
          task.state = 'failed';
        } else {
          throw new Error('Attempt needs explicit retry');
        }
      }
    } else {
      if (task.teamId && action === 'cancel') this._assertNoActiveDeliveryPublish(task.teamId, 'cancel a team task');
      if (task.state === 'accepted') throw new Error('Accepted tasks cannot be controlled');
      const priorStateBeforeControl = task.state;
      const priorControlBeforeControl = task.control;
      const priorNextRetryAt = task.nextRetryAt ?? null;
      const priorRetryCount = task.retryCount ?? 0;
      task.control = action;
      if (action === 'pause' && !task.executionUnresolved && priorStateBeforeControl === 'queued' && (priorNextRetryAt !== null || priorRetryCount > 0)) {
        task.pausedRetrySchedule = {
          priorState: 'queued',
          retryCount: priorRetryCount,
          originalNextRetryAt: priorNextRetryAt,
          pausedAt: now(),
        };
      } else if (action === 'pause' && !task.executionUnresolved && priorControlBeforeControl === 'pause' && priorStateBeforeControl === 'paused' && task.pausedRetrySchedule?.priorState === 'queued') {
        // 幂等重复 pause（含团队级二次暂停）：保留已持久化的自动重试计划
      } else {
        delete task.pausedRetrySchedule;
      }
      if (task.executionUnresolved) task.state = executing.has(task.state) ? (action === 'pause' ? 'pausing' : 'cancelling') : (action === 'pause' ? 'paused-unconfirmed' : 'cancelled-unconfirmed');
      else task.state = action === 'pause' ? 'paused' : 'cancelled';
    }
    if (this._task(id).revision !== task.revision) throw new Error('Task changed during control; retry required');
    if (!restoredRetrySchedule) task.nextRetryAt = null;
    if (action === 'pause' && originTeamId === task.teamId && originTeamId) task.teamPauseOrigin = { teamId: originTeamId, priorControl: 'run' };
    else delete task.teamPauseOrigin;
    const value = this._save(task, `control-${action}`);
    if (action !== 'resume' && task.executionUnresolved) this._interrupt(task);
    if (action === 'resume' && !originTeamId) this.runDue().catch(() => {});
    return value;
  }
  _interrupt(task) {
    if (task.state === 'abandoned') return;
    const active = this.handles.get(task.id);
    if (active?.attemptId !== task.attemptId) return;
    Promise.resolve().then(() => active.handle.interrupt()).then(() => {
      const current = this._current(task.id, task.attemptId);
      if (current) this._save(current, 'interrupt-request-acknowledged', { stopCertified: false });
    }).catch(error => {
      const current = this._current(task.id, task.attemptId);
      if (current) {
        if (current.executionKind === 'native' && current.state !== 'abandoned') { current.state = current.control === 'pause' ? 'paused-unconfirmed' : 'cancelled-unconfirmed'; current.error = error.message; }
        this._save(current, 'interrupt-request-failed', { error: error.message, stopCertified: false });
      }
    });
  }
  retry(id) {
    const task = this._task(id);
    if (task.teamId && this._team(task.teamId).control !== 'run') throw new Error('Team must be running before retry');
    if (task.executionUnresolved || executing.has(task.state)) throw new Error('Cannot retry an unresolved execution');
    if (!['failed', 'cancelled', 'blocked'].includes(task.state)) throw new Error('Task is not eligible for explicit retry');
    task.control = 'run'; task.state = 'queued'; task.error = null; task.runtimeError = null; task.retryCount = 0; task.nextRetryAt = null; delete task.pausedRetrySchedule; delete task.conflictDependencyVersions;
    return this._save(task, 'explicit-retry');
  }
  rework(id, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Rework options must be an object');
    const { expectedRevision } = options;
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new Error('expectedRevision must be a non-negative safe integer');
    if (typeof options.feedback !== 'string' || !options.feedback.trim() || options.feedback.length > 4000) throw new Error('Rework feedback must be non-empty and at most 4000 characters');
    if (options.actor !== undefined && (typeof options.actor !== 'string' || !options.actor.trim() || options.actor.length > 200)) throw new Error('Rework actor must be non-empty and at most 200 characters');
    const task = this._task(id);
    if (task.teamId) this._assertNoActiveDeliveryPublish(task.teamId, 'request rework on a team task');
    if (expectedRevision !== undefined && expectedRevision !== task.revision) throw new Error('Task revision changed; refresh before requesting rework');
    if (task.teamId && this._team(task.teamId).control === 'cancel') throw new Error('Cancelled teams cannot request rework');
    if (task.executionUnresolved || executing.has(task.state)) throw new Error('Cannot rework an unresolved execution');
    if (!['submitted', 'checked', 'failed'].includes(task.state)) throw new Error('Task must be submitted, checked, or failed to request rework');
    const feedback = redactSecretsInText(options.feedback.trim());
    const actor = options.actor?.trim() ?? 'unknown';
    const failedChecks = (task.verification?.checks ?? []).filter(check => check.passed === false).map(check => ({ type: check.type, path: check.path, error: redactSecretsInText(check.error ?? 'failed') }));
    if (!failedChecks.length && task.state === 'failed' && task.error) {
      failedChecks.push({ type: 'failure', path: 'verification', error: redactSecretsInText(String(task.error)).slice(0, 500) });
    }
    const snapDiag = task.snapshotImportDiagnostic ?? diagnoseSnapshotImportFailure({ task, errorMessage: task.error, verification: task.verification });
    if (snapDiag) {
      failedChecks.unshift({
        type: 'snapshot_import_path',
        path: snapDiag.offendingFile ?? snapDiag.repoPath ?? 'verification',
        error: snapDiag.message,
      });
    }
    const history = Array.isArray(task.reworkHistory) ? [...task.reworkHistory] : [];
    history.push({ at: now(), actor, priorAttemptId: task.attemptId ?? null, priorState: task.state, priorRevision: task.revision, feedback });
    if (history.length > 10) history.splice(0, history.length - 10);
    task.reworkHistory = history;
    task.reworkCount = (task.reworkCount ?? 0) + 1;
    task.reworkFeedback = feedback;
    task.reworkPriorFailures = failedChecks;
    task.escalatableFailureCount = (task.escalatableFailureCount ?? 0) + 1;
    task.lastFailureCategory = 'rework';
    task.lastRetryDigest = null;
    task.artifactDigest = null;
    task.retryCount = 0;
    task.nextRetryAt = null;
    task.control = task.teamId && this._team(task.teamId).control === 'pause' ? 'pause' : 'run';
    task.state = task.control === 'pause' ? 'paused' : 'queued';
    if (task.control === 'pause' && task.teamId) task.teamPauseOrigin = { teamId: task.teamId, priorControl: 'run' };
    task.error = null; task.runtimeError = null; task.verification = null; task.snapshotImportDiagnostic = null; task.summary = null; task.resultFile = null; task.resultSha256 = null; task.completionStatus = null; task.usage = null; task.startedAt = null; task.finishedAt = null; task.durationMs = null; task.recovery = null; task.recoveryTerminal = null; task.durationTimedOut = false; delete task.pausedRetrySchedule; delete task.lastSafeCheckpoint; delete task.artifacts; delete task.acceptance; delete task.conflictDependencyVersions; delete task.autoAcceptBlockedReason;
    this.liveActivity.delete(task.id);
    const saved = this._save(task, 'rework-requested', { reworkCount: task.reworkCount, escalatableFailureCount: task.escalatableFailureCount, actor });
    if (task.control === 'run') this.runDue().catch(() => {});
    return saved;
  }
  async listTaskFiles(id) {
    const task = this._task(id);
    if (task.acceptance?.snapshotId) {
      const snapshot = await readSnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: task.acceptance.snapshotId });
      return { source: 'snapshot', snapshotId: snapshot.id, files: snapshot.manifest.files.map(file => ({ path: file.path, bytes: file.bytes, sha256: file.sha256 })) };
    }
    if (!task.cwd || !fs.existsSync(task.cwd)) return { source: 'workspace', files: [] };
    const root = fs.realpathSync(task.cwd);
    if (path.resolve(task.cwd) !== root) throw new Error('Workspace path was replaced or linked');
    const skip = new Set(['context-sources', 'dependencies', 'node_modules', '.git']);
    const files = [];
    const walk = (dir, rel, depth) => {
      if (depth > 6 || files.length >= 200) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (files.length >= 200) break;
        if (depth === 0 && skip.has(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        let stat;
        try { stat = fs.lstatSync(full, { bigint: true }); } catch { continue; }
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) walk(full, childRel, depth + 1);
        else if (stat.isFile() && stat.nlink === 1n) files.push({ path: childRel, bytes: Number(stat.size) });
      }
    };
    walk(root, '', 0);
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { source: 'workspace', files };
  }
  async readTaskFile(id, relativePath, { offset = 0, limit = 16384 } = {}) {
    const task = this._task(id);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 4 || limit > 65536) throw new Error('Invalid file preview window');
    if (typeof relativePath !== 'string' || !relativePath.trim()) throw new Error('File path is required');
    let filename, expectedSha = null;
    if (task.acceptance?.snapshotId) {
      const snapshot = await readSnapshot({ root: path.join(this.dataDir, 'artifact-snapshots'), id: task.acceptance.snapshotId });
      const normalized = relativePath.replace(/\\/g, '/');
      const found = snapshot.manifest.files.find(file => file.path.replace(/\\/g, '/') === normalized);
      if (!found) throw new Error('File not found in frozen snapshot');
      filename = path.join(this.dataDir, 'artifact-snapshots', snapshot.id, 'blobs', found.sha256);
      expectedSha = found.sha256;
    } else {
      if (!task.cwd) throw new Error('Task has no workspace yet');
      filename = secureFile(task.cwd, relativePath);
    }
    const stat = fs.lstatSync(filename, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n) throw new Error('Target must be an independent regular file without links');
    const totalSize = Number(stat.size);
    const probeLen = Math.min(totalSize, 4096);
    if (probeLen > 0) {
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Target identity changed while opening');
        const probe = Buffer.alloc(probeLen);
        fs.readSync(fd, probe, 0, probeLen, 0);
        if (probe.includes(0)) return { path: relativePath, binary: true, totalBytes: totalSize, text: '', offset: 0, nextOffset: null };
      } finally { fs.closeSync(fd); }
    }
    const pageSha = expectedSha ?? (await hashArtifact(filename)).sha256;
    const page = await readVerifiedFilePage({ filename, sha256: pageSha, offset, limit });
    return { path: relativePath, binary: false, ...page };
  }
  _recoverDue() {
    if (this.closed) return;
    for (const task of this.store.unresolvedTasks()) {
      if (this.recoveryInFlight.size >= 2) break;
      if (!task.executionUnresolved || executing.has(task.state) || !task.threadId || (!task.turnId && task.executionKind !== 'native')) continue;
      if (task.attemptId && task.recoveryTerminal?.attemptId === task.attemptId) continue;
      if (task.attemptId && task.recovery?.attemptId === task.attemptId && (task.recovery.exhausted === true || (task.recovery.tries ?? 0) >= MAX_AUTO_RECOVERY_TRIES)) continue;
      if ((task.recovery?.nextAt ?? 0) > Date.now()) continue;
      const key = `${task.id}:${task.attemptId}`;
      if (!this.recoveryInFlight.has(key)) this.reconcile(task.id).catch(() => {});
    }
  }
  reconcile(id) {
    const task = this._task(id);
    if (!task.executionUnresolved || !task.threadId) throw new Error('No known unresolved host thread to inspect');
    const key = `${task.id}:${task.attemptId}`;
    if (this.recoveryInFlight.has(key)) return this.recoveryInFlight.get(key);
    // Install the promise before starting any adapter work so explicit and
    // background inspections cannot overlap for one persisted attempt.
    const inspection = Promise.resolve().then(() => this._inspectAttempt(task));
    const tracked = inspection.then(
      value => {
        this._recordRecovery(task, null);
        return !this.closed && this.store?.get(task.id) ? this.get(task.id) : value;
      },
      error => {
        this._recordRecovery(task, error);
        throw error;
      },
    ).finally(() => { this.recoveryInFlight.delete(key); });
    this.recoveryInFlight.set(key, tracked);
    return tracked;
  }
  _recordRecovery(task, error) {
    if (this.closed || !this.store) return;
    const current = this.store.get(task.id);
    if (!current || current.attemptId !== task.attemptId || !current.executionUnresolved) return;
    const prevTries = current.recovery?.attemptId === task.attemptId ? (current.recovery.tries ?? 0) : 0;
    const tries = prevTries + 1;
    const terminalStop = Boolean(task.attemptId && current.recoveryTerminal?.attemptId === task.attemptId);
    const exhausted = terminalStop || tries >= MAX_AUTO_RECOVERY_TRIES;
    const delayMs = exhausted ? null : Math.min(60000, 1000 * 2 ** Math.min(tries - 1, 6));
    current.recovery = {
      attemptId: task.attemptId,
      tries,
      at: now(),
      nextAt: exhausted ? null : Date.now() + delayMs,
      exhausted,
      error: error ? bounded(errorText(error), 1024).text : null,
    };
    this._save(current, exhausted ? 'recovery-exhausted' : 'recovery-deferred', {
      ...(delayMs !== null ? { delayMs } : {}),
      exhausted,
      terminalReason: terminalStop ? current.recoveryTerminal.reason : null,
      readOnly: true,
    });
  }
  async _inspectAttempt(task) {
    const snapshot = task.executionKind === 'native'
      ? await this.nativeAdapter.inspectAttempt(task)
      : await this.adapter.inspect(task.threadId, { turnId: task.turnId, attemptId: task.attemptId });
    if (this.closed || !this.store) return null;
    const current = this.store.get(task.id);
    if (!current || current.attemptId !== task.attemptId || !current.executionUnresolved) return current ?? null;
    if (current.executionKind === 'native' && snapshot.turnId && !current.turnId) {
      current.turnId = snapshot.turnId;
      this._save(current, 'host-identity-recovered');
    }
    current.reconciliation = { at: now(), evidence: bounded(JSON.stringify(snapshot), 8192), stopCertified: false };
    this._save(current, 'runtime-inspected');
    // A matching completed turn can recover a lost final response. An exact
    // interrupted turn halts pointless automatic polling without certifying stop.
    const turn = snapshot?.id === current.threadId && current.turnId
      ? snapshot.turns?.find(item => item.id === current.turnId) : null;
    if (turn && ['completed', 'failed'].includes(turn.status)) {
      const text = (turn.items ?? []).filter(item => item.type === 'agentMessage').map(item => item.text ?? '').join('\n\n');
      await this._finish(current, { status: turn.status, text, error: turn.error });
    } else if (turn && turn.status === 'interrupted') {
      const fresh = this.store.get(task.id);
      if (fresh && fresh.attemptId === task.attemptId && fresh.executionUnresolved) {
        fresh.recoveryTerminal = {
          attemptId: fresh.attemptId,
          reason: 'host-turn-interrupted',
          turnId: turn.id,
          at: now(),
          stopCertified: false,
        };
        this._save(fresh, 'recovery-terminal-unresolved', { turnId: turn.id, stopCertified: false });
      }
    }
    return this.get(task.id);
  }
  _collectNonHostEventsForTask(taskId, maxEvents = 2000) {
    if (!this.store?.db || !taskId) return [];
    const out = [];
    let after = 0;
    while (out.length < maxEvents) {
      const page = this.store.events(taskId, after, 500);
      if (!page.length) break;
      after = page.at(-1).seq;
      for (const ev of page) {
        if (ev?.type === 'host-event') continue;
        out.push(ev);
        if (out.length >= maxEvents) break;
      }
      if (page.length < 500) break;
    }
    return out;
  }
  _collectTeamNonHostEvents(rawTasks) {
    const map = new Map();
    for (const t of rawTasks ?? []) {
      map.set(t.id, this._collectNonHostEventsForTask(t.id));
    }
    return map;
  }
  _buildTaskAttemptHistory(task, nonHostEvents = []) {
    const ledger = Array.isArray(task?.attemptTelemetryLedger) ? task.attemptTelemetryLedger : [];
    const reworkHist = Array.isArray(task?.reworkHistory) ? task.reworkHistory : [];
    const reworkEvents = nonHostEvents.filter(e => e?.type === 'rework-requested');
    const byAttempt = new Map();
    for (const ev of nonHostEvents) {
      if (!ev?.attemptId) continue;
      if (!byAttempt.has(ev.attemptId)) byAttempt.set(ev.attemptId, []);
      byAttempt.get(ev.attemptId).push(ev);
    }

    const resolveReworkAfter = (attemptId, finishedAt) => {
      const rh = reworkHist.find(r => attemptId && r?.priorAttemptId === attemptId);
      let reqAt = rh?.at ?? null;
      const feedback = rh?.feedback ?? null;
      if (!reqAt && finishedAt) {
        const finMs = Date.parse(finishedAt);
        if (Number.isFinite(finMs)) {
          const ev = reworkEvents.find(e => {
            const ms = Date.parse(e?.at ?? '');
            return Number.isFinite(ms) && ms >= finMs;
          });
          if (ev) reqAt = ev.at;
        }
      }
      const finMs = finishedAt ? Date.parse(finishedAt) : NaN;
      const reqMs = reqAt ? Date.parse(reqAt) : NaN;
      const decisionWaitMs = Number.isFinite(finMs) && Number.isFinite(reqMs) && reqMs >= finMs
        ? Math.round(reqMs - finMs)
        : null;
      return { reworkFeedback: feedback, decisionWaitMs };
    };

    const records = [];
    if (ledger.length > 0) {
      const seen = new Set();
      for (const rec of ledger) {
        const aid = rec?.attemptId ?? null;
        if (aid && seen.has(aid)) continue;
        if (aid) seen.add(aid);
        const evs = aid ? (byAttempt.get(aid) ?? []) : [];
        const startEv = evs.find(e => e.type === 'host-started') ?? evs.find(e => e.type === 'dispatch-intent');
        const resEv = [...evs].reverse().find(e => ['execution-result', 'same-error-breaker-tripped', 'execution-not-started', 'execution-unknown'].includes(e.type));
        const startedAt = rec.startedAt ?? startEv?.at ?? (aid === task.attemptId ? task.startedAt ?? null : null);
        const finishedAt = rec.finishedAt ?? resEv?.at ?? (aid === task.attemptId ? task.finishedAt ?? null : null);
        const error = rec.error ?? resEv?.error ?? (aid === task.attemptId ? task.error ?? null : null);
        const failedChecks = Array.isArray(rec.failedChecks)
          ? rec.failedChecks
          : (aid === task.attemptId
              ? (task.verification?.checks ?? []).filter(c => c && c.passed === false).map(c => ({ ...(c.id ? { id: c.id } : {}), type: c.type, path: c.path, error: c.error ?? 'failed' }))
              : []);
        const reworkInfo = resolveReworkAfter(aid, finishedAt);
        records.push({
          attemptIndex: records.length + 1,
          attemptId: aid,
          attemptGeneration: rec.attemptGeneration ?? null,
          outcome: rec.outcome ?? resEv?.state ?? null,
          startedAt,
          finishedAt,
          durationMs: rec.durationMs ?? (startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : null),
          completionStatus: rec.completionStatus ?? resEv?.status ?? (aid === task.attemptId ? task.completionStatus ?? null : null),
          error,
          failedChecks,
          normalizedUsage: rec.normalizedUsage ?? null,
          reworkNumber: rec.reworkNumber ?? records.length,
          snapshotImportDiagnostic: rec.snapshotImportDiagnostic ?? (aid === task.attemptId ? task.snapshotImportDiagnostic ?? null : null),
          ...reworkInfo,
        });
      }
      if (task?.attemptId && !seen.has(task.attemptId) && (task.startedAt || task.state === 'running' || task.state === 'dispatching')) {
        const reworkInfo = resolveReworkAfter(task.attemptId, task.finishedAt ?? null);
        records.push({
          attemptIndex: records.length + 1,
          attemptId: task.attemptId,
          attemptGeneration: task.attemptGeneration ?? null,
          outcome: task.state ?? null,
          startedAt: task.startedAt ?? null,
          finishedAt: task.finishedAt ?? null,
          durationMs: task.durationMs ?? null,
          completionStatus: task.completionStatus ?? null,
          error: task.error ?? null,
          failedChecks: (task.verification?.checks ?? []).filter(c => c && c.passed === false).map(c => ({ ...(c.id ? { id: c.id } : {}), type: c.type, path: c.path, error: c.error ?? 'failed' })),
          normalizedUsage: task.normalizedUsage ?? normalizeTokenUsage(task.usage ?? null),
          reworkNumber: task.reworkCount ?? records.length,
          snapshotImportDiagnostic: task.snapshotImportDiagnostic ?? null,
          ...reworkInfo,
        });
      }
      return records;
    }

    if (byAttempt.size > 0) {
      for (const [aid, evs] of byAttempt.entries()) {
        const startEv = evs.find(e => e.type === 'host-started') ?? evs.find(e => e.type === 'dispatch-intent');
        const resEv = [...evs].reverse().find(e => ['execution-result', 'same-error-breaker-tripped', 'execution-not-started', 'execution-unknown'].includes(e.type));
        const startedAt = startEv?.at ?? (aid === task.attemptId ? task.startedAt ?? null : null);
        const finishedAt = resEv?.at ?? (aid === task.attemptId ? task.finishedAt ?? null : null);
        const reworkInfo = resolveReworkAfter(aid, finishedAt);
        records.push({
          attemptIndex: records.length + 1,
          attemptId: aid,
          attemptGeneration: startEv?.attemptGeneration ?? null,
          outcome: resEv?.state ?? (aid === task.attemptId ? task.state : null),
          startedAt,
          finishedAt,
          durationMs: startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : (aid === task.attemptId ? task.durationMs ?? null : null),
          completionStatus: resEv?.status ?? (aid === task.attemptId ? task.completionStatus ?? null : null),
          error: resEv?.error ?? (aid === task.attemptId ? task.error ?? null : null),
          failedChecks: aid === task.attemptId
            ? (task.verification?.checks ?? []).filter(c => c && c.passed === false).map(c => ({ ...(c.id ? { id: c.id } : {}), type: c.type, path: c.path, error: c.error ?? 'failed' }))
            : [],
          normalizedUsage: aid === task.attemptId ? (task.normalizedUsage ?? normalizeTokenUsage(task.usage ?? null)) : null,
          reworkNumber: records.length,
          snapshotImportDiagnostic: aid === task.attemptId ? task.snapshotImportDiagnostic ?? null : null,
          ...reworkInfo,
        });
      }
      return records;
    }

    if (task?.attemptId || task?.startedAt || task?.usage) {
      const reworkInfo = resolveReworkAfter(task.attemptId ?? null, task.finishedAt ?? null);
      records.push({
        attemptIndex: 1,
        attemptId: task.attemptId ?? null,
        attemptGeneration: task.attemptGeneration ?? null,
        outcome: task.state ?? null,
        startedAt: task.startedAt ?? null,
        finishedAt: task.finishedAt ?? null,
        durationMs: task.durationMs ?? null,
        completionStatus: task.completionStatus ?? null,
        error: task.error ?? null,
        failedChecks: (task.verification?.checks ?? []).filter(c => c && c.passed === false).map(c => ({ ...(c.id ? { id: c.id } : {}), type: c.type, path: c.path, error: c.error ?? 'failed' })),
        normalizedUsage: task.normalizedUsage ?? normalizeTokenUsage(task.usage ?? null),
        reworkNumber: task.reworkCount ?? 0,
        snapshotImportDiagnostic: task.snapshotImportDiagnostic ?? null,
        ...reworkInfo,
      });
    }
    return records;
  }
  _buildTeamTelemetry(team, rawTasks, nonHostEventsById = null) {
    const tasksWithRoles = rawTasks.map(t => ({ ...t, executionRole: resolveTaskRole(t, team) }));
    const eventsById = nonHostEventsById ?? this._collectTeamNonHostEvents(rawTasks);
    return {
      teamId: team.id,
      coreVersion: CORE_VERSION,
      prefixCacheMode: team.prefixCacheMode ?? 'legacy',
      autoRepoMap: Boolean(team.autoRepoMap),
      repoMap: team.repoMap ? { sha256: team.repoMap.sha256, bytes: team.repoMap.bytes, fileCount: team.repoMap.fileCount, entrypointCount: team.repoMap.entrypointCount, truncated: team.repoMap.truncated } : null,
      ...summarizeTeamTelemetry({ team, tasks: tasksWithRoles, taskEventsById: eventsById }),
    };
  }
  getTeamTelemetry(teamId) {
    this._ready();
    const team = this._team(teamId);
    const rawTasks = this.store.teamTasks(teamId);
    return this._buildTeamTelemetry(team, rawTasks);
  }
  getTeamRepoMap(teamId, { refresh = false, maxBytes = 4096 } = {}) {
    this._ready();
    const team = this._team(teamId);
    if ((team.workspaceMode ?? 'isolated') !== 'git-worktree' || !team.repoPath) {
      return { teamId, available: false, reason: 'git_worktree_required', repoMap: null };
    }
    const needsRebuild = !team.repoMap
      || refresh
      || (team.baseCommit && (team.repoMap.baseCommit !== team.baseCommit || team.repoMap.stats?.sourceMode !== 'git-tree'));
    if (needsRebuild) {
      const checkedRepo = validateGitRepoSync(team.repoPath, this.dataDir);
      const repoMap = buildRepoMap({ repoPath: checkedRepo.repoPath, baseCommit: team.baseCommit ?? null, maxBytes });
      team.repoMap = repoMap;
      this._saveTeam(team, 'team-repo-map-updated');
    }
    return { teamId, available: true, repoMap: team.repoMap };
  }
  async close() {
    if (this.closingPromise) return this.closingPromise;
    if (this.closed && this.componentsClosed) {
      if (this.store) {
        this.store.close();
        this.store = null;
      }
      return;
    }
    this.closingPromise = (async () => {
      this.closed = true; clearInterval(this.timer);
      await Promise.allSettled(this.verifying.values());
      if (this.pumping) await this.pumping.catch(() => {});
      if (this.store) {
        if (!this.componentsClosed) {
          if (this.store.db) {
            for (const task of this.store.tasks()) if (executing.has(task.state)) { task.state = 'unknown'; task.executionUnresolved = true; task.error = 'Engine closed before execution was resolved'; this._save(task, 'close-unknown'); }
          }
          await this.delivery.close().catch(() => {});
          await this.adapter.close().catch(() => {});
          await this.nativeAdapter?.close().catch(() => {});
          this.componentsClosed = true;
        }
        this.store.close(); this.store = null;
      }
    })();
    try {
      return await this.closingPromise;
    } finally {
      this.closingPromise = null;
    }
  }
}
