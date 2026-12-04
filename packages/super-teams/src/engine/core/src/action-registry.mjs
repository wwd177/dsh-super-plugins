const REGISTRY_ENTRIES = Object.freeze([
  // lifecycle
  {
    name: 'prepare',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Atomically create a paused team with initial DAG tasks, writeScopes, checks and optional contracts.',
    requiredParams: ['requestId', 'name', 'goal', 'members', 'tasks'],
    optionalParams: ['workspaceMode', 'repoPath', 'budget', 'allowedRemoteRepos', 'contextSliceMode', 'prefixCacheMode', 'autoRepoMap', 'strictContracts', 'modelPolicy', 'checkpointResume', 'retryOnVerificationFailure', 'worktreeAcceleration', 'goalCriteria'],
    forbidsTeamId: true,
    mutatesState: true,
    example: { action: 'prepare', requestId: 'req-1', name: 'Feature Team', goal: 'Deliver module X', members: [{ name: 'dev', role: 'Dev', responsibility: 'Code' }], tasks: [{ key: 't1', member: 'dev', title: 'Impl', goal: 'Write src/x.mjs', writeScopes: ['src/x.mjs'], checks: [{ type: 'node_test', path: 'src/x.mjs', testScript: 'process.exit(0)' }] }] },
  },
  {
    name: 'create',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Create a paused team shell before submitting individual tasks.',
    requiredParams: ['requestId', 'name', 'goal', 'members'],
    optionalParams: ['workspaceMode', 'repoPath', 'budget', 'allowedRemoteRepos', 'contextSliceMode', 'prefixCacheMode', 'autoRepoMap', 'strictContracts', 'modelPolicy', 'checkpointResume', 'retryOnVerificationFailure', 'worktreeAcceleration', 'goalCriteria'],
    forbidsTeamId: true,
    mutatesState: true,
    example: { action: 'create', requestId: 'req-1', name: 'Feature Team', goal: 'Deliver X', members: [{ name: 'dev', role: 'Dev', responsibility: 'Code' }] },
  },
  {
    name: 'list',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'List teams with byte-bounded pagination.',
    requiredParams: [],
    optionalParams: ['cursor', 'limit', 'budgetBytes'],
    forbidsTeamId: true,
    mutatesState: false,
    example: { action: 'list', limit: 20 },
  },
  {
    name: 'overview',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Get byte-bounded overview and task counts for a team (supports attentionOnly).',
    requiredParams: ['teamId'],
    optionalParams: ['attentionOnly', 'cursor', 'limit', 'budgetBytes'],
    mutatesState: false,
    example: { action: 'overview', teamId: '<team-uuid>', attentionOnly: true },
  },
  {
    name: 'graph',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Inspect DAG waves, critical path, and writeScope overlaps for a team.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'graph', teamId: '<team-uuid>' },
  },
  {
    name: 'pause',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Pause a team and active queued/running team tasks.',
    requiredParams: ['teamId'],
    optionalParams: ['budgetBytes'],
    mutatesState: true,
    example: { action: 'pause', teamId: '<team-uuid>' },
  },
  {
    name: 'resume',
    group: 'lifecycle',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Resume a paused team and schedule queued tasks.',
    requiredParams: ['teamId'],
    optionalParams: ['budgetBytes'],
    mutatesState: true,
    example: { action: 'resume', teamId: '<team-uuid>' },
  },
  {
    name: 'cancel',
    group: 'lifecycle',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Irreversibly cancel a team and remaining pending tasks.',
    requiredParams: ['teamId'],
    optionalParams: ['budgetBytes'],
    mutatesState: true,
    example: { action: 'cancel', teamId: '<team-uuid>' },
  },
  {
    name: 'archive',
    group: 'lifecycle',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Mark a team as archived in overviews.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: true,
    example: { action: 'archive', teamId: '<team-uuid>' },
  },
  {
    name: 'unarchive',
    group: 'lifecycle',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Restore an archived team.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: true,
    example: { action: 'unarchive', teamId: '<team-uuid>' },
  },
  {
    name: 'rebind_session',
    group: 'lifecycle',
    tier: 'advanced',
    hosts: ['dsh'],
    summary: 'Bind or rebind a DeepSeek Harness root chat session to a durable engine team.',
    requiredParams: ['teamId'],
    optionalParams: ['sessionId'],
    mutatesState: true,
    example: { action: 'rebind_session', teamId: '<team-uuid>' },
  },

  // delivery
  {
    name: 'accept_checked',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Accept all checked tasks in a team and freeze snapshots.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: true,
    example: { action: 'accept_checked', teamId: '<team-uuid>' },
  },
  {
    name: 'merge_preview',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Dry-run assembly of accepted git-worktree patches without creating a branch.',
    requiredParams: ['teamId'],
    optionalParams: ['integrationCheck'],
    mutatesState: false,
    example: { action: 'merge_preview', teamId: '<team-uuid>' },
  },
  {
    name: 'merge_apply',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Assemble and publish accepted patches to a local superagent/* branch.',
    requiredParams: ['teamId'],
    optionalParams: ['branchName', 'integrationCheck', 'candidateId', 'approvalId', 'allowPartial'],
    mutatesState: true,
    example: { action: 'merge_apply', teamId: '<team-uuid>', branchName: 'feature-x' },
  },
  {
    name: 'candidate_create',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Create an immutable assembled delivery candidate snapshot from accepted tasks.',
    requiredParams: ['teamId'],
    optionalParams: ['taskIds', 'parentCandidateId', 'targetRef', 'integrationCheck', 'allowPartial'],
    mutatesState: true,
    example: { action: 'candidate_create', teamId: '<team-uuid>', taskIds: ['<task-uuid>'] },
  },
  {
    name: 'candidate_list',
    group: 'delivery',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'List immutable delivery candidates created for a team.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'candidate_list', teamId: '<team-uuid>' },
  },
  {
    name: 'candidate_get',
    group: 'delivery',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Inspect a single delivery candidate by candidateId.',
    requiredParams: ['teamId', 'candidateId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'candidate_get', teamId: '<team-uuid>', candidateId: '<candidate-uuid>' },
  },
  {
    name: 'candidate_approve',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Record an approval bound to an immutable candidateId and target branch/purpose.',
    requiredParams: ['teamId', 'candidateId'],
    optionalParams: ['purpose', 'branchName', 'targetRef', 'expectedOldOid', 'note', 'requireGoalPassed'],
    mutatesState: true,
    example: { action: 'candidate_approve', teamId: '<team-uuid>', candidateId: '<cand-id>', purpose: 'local_publish', branchName: 'feat-x' },
  },
  {
    name: 'approval_revoke',
    group: 'delivery',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Revoke a candidate approval by approvalId.',
    requiredParams: ['teamId', 'approvalId'],
    optionalParams: ['reason'],
    mutatesState: true,
    example: { action: 'approval_revoke', teamId: '<team-uuid>', approvalId: '<approval-id>', reason: 'superseded' },
  },
  {
    name: 'candidate_publish_local',
    group: 'delivery',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Atomically publish an approved candidate to a local git branch with drift check.',
    requiredParams: ['teamId', 'candidateId', 'approvalId'],
    optionalParams: ['branchName', 'expectedOldOid', 'expectedFencingHash'],
    mutatesState: true,
    example: { action: 'candidate_publish_local', teamId: '<team-uuid>', candidateId: '<cand-id>', approvalId: '<app-id>' },
  },
  {
    name: 'publish_reconcile',
    group: 'delivery',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Reconcile pending local branch publish intents against actual git refs.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: true,
    example: { action: 'publish_reconcile', teamId: '<team-uuid>' },
  },
  {
    name: 'candidate_base_drift',
    group: 'delivery',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Check if baseBranch / targetRef moved since candidate creation.',
    requiredParams: ['teamId', 'candidateId'],
    optionalParams: ['targetRef'],
    mutatesState: false,
    example: { action: 'candidate_base_drift', teamId: '<team-uuid>', candidateId: '<cand-id>' },
  },

  // criteria
  {
    name: 'criteria_get',
    group: 'criteria',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Read latest frozen goal criteria for a team.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'criteria_get', teamId: '<team-uuid>' },
  },
  {
    name: 'criteria_preview',
    group: 'criteria',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Preview requirement segment coverage before freezing goal criteria.',
    requiredParams: ['teamId'],
    optionalParams: ['rawGoal', 'criteria', 'dispositions'],
    mutatesState: false,
    example: { action: 'criteria_preview', teamId: '<team-uuid>', criteria: [] },
  },
  {
    name: 'criteria_freeze',
    group: 'criteria',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Freeze immutable goal criteria & dispositions for release gatekeeping.',
    requiredParams: ['teamId'],
    optionalParams: ['rawGoal', 'criteria', 'dispositions', 'confirmedBy'],
    mutatesState: true,
    example: { action: 'criteria_freeze', teamId: '<team-uuid>', criteria: [] },
  },
  {
    name: 'criteria_signoff',
    group: 'criteria',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Record named human signoff for a goal criterion.',
    requiredParams: ['teamId', 'criterionId'],
    optionalParams: ['candidateId', 'signer', 'note'],
    mutatesState: true,
    example: { action: 'criteria_signoff', teamId: '<team-uuid>', criterionId: 'c-1', signer: 'maintainer' },
  },

  // governance
  {
    name: 'budget_get',
    group: 'governance',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Read team token/attempt/duration budget configuration and ledger usage.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'budget_get', teamId: '<team-uuid>' },
  },
  {
    name: 'budget_set',
    group: 'governance',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Update team token soft limit, attempt limit, concurrency cap, or error breaker.',
    requiredParams: ['teamId'],
    optionalParams: ['budget', 'maxTeamAttempts', 'maxInFlight', 'maxTaskDurationMs', 'maxTeamTokensSoft', 'maxTeamEscalations', 'sameErrorBreakerThreshold'],
    mutatesState: true,
    example: { action: 'budget_set', teamId: '<team-uuid>', budget: { maxTeamAttempts: 12, maxTeamTokensSoft: 200000 } },
  },
  {
    name: 'repo_probe',
    group: 'governance',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Read-only probe of lockfiles and candidate test commands (never auto-selects).',
    requiredParams: ['repoPath'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'repo_probe', repoPath: '/abs/path/to/repo' },
  },
  {
    name: 'env_recipe_approve',
    group: 'governance',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Approve an environment & test command recipe after secret key filtering.',
    requiredParams: ['teamId'],
    optionalParams: ['repoPath', 'selectedCommands', 'setupCommand', 'envVars', 'approvedBy'],
    mutatesState: true,
    example: { action: 'env_recipe_approve', teamId: '<team-uuid>', repoPath: '/abs/path', selectedCommands: ['npm test'], approvedBy: 'maintainer' },
  },

  // remote
  {
    name: 'pr_reconcile',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Read-only reconciliation between local delivery candidate and GitHub PR state.',
    requiredParams: ['teamId'],
    optionalParams: ['repo', 'prNumber', 'headRepo', 'headBranch', 'baseBranch', 'expectedIntentId', 'candidateId', 'linkId'],
    mutatesState: true,
    example: { action: 'pr_reconcile', teamId: '<team-uuid>', repo: 'owner/repo', prNumber: 42 },
  },
  {
    name: 'remote_push',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Push approved candidate to an explicitly allowlisted remote branch via delivery stream.',
    requiredParams: ['teamId'],
    optionalParams: ['deliveryStreamId', 'candidateId', 'approvalId', 'repo', 'remoteUrl', 'stableBranch', 'expectedOldOid', 'purpose'],
    mutatesState: true,
    example: { action: 'remote_push', teamId: '<team-uuid>', candidateId: '<cand-id>', approvalId: '<app-id>', repo: 'owner/repo' },
  },
  {
    name: 'remote_pr_create',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Create an idempotent GitHub PR intent from an approved remote stream.',
    requiredParams: ['teamId'],
    optionalParams: ['deliveryStreamId', 'candidateId', 'approvalId', 'repo', 'headBranch', 'baseBranch', 'title', 'body', 'draft'],
    mutatesState: true,
    example: { action: 'remote_pr_create', teamId: '<team-uuid>', deliveryStreamId: '<stream-id>', repo: 'owner/repo', title: 'PR title' },
  },
  {
    name: 'remote_reconcile',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Reconcile pending remote push and PR intents.',
    requiredParams: ['teamId'],
    optionalParams: ['deliveryStreamId', 'repo'],
    mutatesState: true,
    example: { action: 'remote_reconcile', teamId: '<team-uuid>', deliveryStreamId: '<stream-id>' },
  },
  {
    name: 'remote_unknown_resolve',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Resolve an uncertain PR creation intent (bind_existing or abandon).',
    requiredParams: ['teamId'],
    optionalParams: ['intentId', 'resolveAction', 'reason', 'purpose', 'prNumber', 'note'],
    mutatesState: true,
    example: { action: 'remote_unknown_resolve', teamId: '<team-uuid>', intentId: '<intent-id>', resolveAction: 'bind_existing', prNumber: 42 },
  },
  {
    name: 'remote_event_ingest',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Ingest deduplicated remote CI failure event and emit follow-up context.',
    requiredParams: ['teamId'],
    optionalParams: ['deliveryStreamId', 'candidateId', 'repo', 'prNumber', 'headSha', 'expectedOldOid', 'checkSignature', 'failureSummary', 'memberId'],
    mutatesState: true,
    example: { action: 'remote_event_ingest', teamId: '<team-uuid>', deliveryStreamId: '<stream-id>', repo: 'owner/repo', prNumber: 42, headSha: '<sha>', checkSignature: 'ci/test', failureSummary: 'test failed' },
  },
  {
    name: 'remote_drift_resolve',
    group: 'remote',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Resolve external remote branch drift (adopt_as_candidate or redirect_new_branch).',
    requiredParams: ['teamId'],
    optionalParams: ['deliveryStreamId', 'resolveAction', 'newBranch'],
    mutatesState: true,
    example: { action: 'remote_drift_resolve', teamId: '<team-uuid>', deliveryStreamId: '<stream-id>', resolveAction: 'redirect_new_branch', newBranch: 'superagent/fix' },
  },

  // diagnostics & planning helpers (Phase 1)
  {
    name: 'security_posture',
    group: 'diagnostics',
    tier: 'advanced',
    hosts: ['codex', 'dsh'],
    summary: 'Inspect current host isolation boundary posture and available toolchains.',
    requiredParams: [],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'security_posture' },
  },
  {
    name: 'topology_assess',
    group: 'diagnostics',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Assess task files/modules/writeScopes to recommend direct-single, lean-pipeline, or multi-worker-dag.',
    requiredParams: [],
    optionalParams: ['topologyInput', 'goal', 'tasks', 'maxInFlight'],
    mutatesState: false,
    example: { action: 'topology_assess', topologyInput: { targetFiles: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs'], tasks: [{ key: 't1', writeScopes: ['src/a.mjs', 'src/b.mjs'] }, { key: 't2', writeScopes: ['src/c.mjs', 'src/d.mjs'] }] } },
  },
  {
    name: 'telemetry',
    group: 'diagnostics',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Inspect critical-path four-phase timings, planner/worker token & cache hit rates, and event log I/O metrics.',
    requiredParams: ['teamId'],
    optionalParams: [],
    mutatesState: false,
    example: { action: 'telemetry', teamId: '<team-uuid>' },
  },
  {
    name: 'repo_map',
    group: 'diagnostics',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Build or inspect a deterministic <=4096B Repo-Map of package entrypoints, tests and exports bound to baseCommit.',
    requiredParams: ['teamId'],
    optionalParams: ['refresh'],
    mutatesState: false,
    example: { action: 'repo_map', teamId: '<team-uuid>' },
  },
  {
    name: 'describe_action',
    group: 'diagnostics',
    tier: 'core',
    hosts: ['codex', 'dsh'],
    summary: 'Return compact action directory or full parameter schema & example for one targetAction.',
    requiredParams: [],
    optionalParams: ['targetAction', 'actionGroup'],
    mutatesState: false,
    example: { action: 'describe_action', targetAction: 'candidate_approve' },
  },
]);

export const ENGINE_TEAM_ACTIONS = REGISTRY_ENTRIES;
const BY_NAME = new Map(REGISTRY_ENTRIES.map(e => [e.name, e]));

/**
 * 列出指定宿主支持的 engine_team 动作紧凑目录（可按 group 过滤）。
 */
export function listActionCatalog({ host = 'codex', group = null } = {}) {
  const entries = REGISTRY_ENTRIES.filter(e =>
    e.hosts.includes(host) && (!group || e.group === group)
  );
  const byGroup = {};
  for (const e of entries) {
    if (!byGroup[e.group]) byGroup[e.group] = [];
    byGroup[e.group].push({
      action: e.name,
      tier: e.tier,
      mutatesState: e.mutatesState,
      requiredParams: e.requiredParams,
      summary: e.summary,
    });
  }
  return {
    host,
    totalActions: entries.length,
    groups: byGroup,
    hint: 'Call engine_team with action="describe_action" and targetAction="<name>" for full parameter schema and example payload.',
  };
}

/**
 * 查询单个 engine_team 动作的完整参数说明、状态副作用与示例。
 */
export function describeAction(targetAction, { host = 'codex' } = {}) {
  if (typeof targetAction !== 'string' || !targetAction.trim()) {
    return listActionCatalog({ host });
  }
  const clean = targetAction.trim();
  const entry = BY_NAME.get(clean);
  if (!entry) {
    throw Object.assign(
      new Error(`Unknown engine_team action "${clean}". Call action="describe_action" without targetAction to list valid actions.`),
      { code: 'UNKNOWN_ACTION', targetAction: clean }
    );
  }
  if (!entry.hosts.includes(host)) {
    throw Object.assign(
      new Error(`Action "${clean}" is only available on host [${entry.hosts.join(', ')}], not "${host}".`),
      { code: 'UNSUPPORTED_HOST_ACTION', targetAction: clean, host }
    );
  }
  return {
    action: entry.name,
    group: entry.group,
    tier: entry.tier,
    hosts: entry.hosts,
    mutatesState: entry.mutatesState,
    summary: entry.summary,
    requiredParams: entry.requiredParams,
    optionalParams: entry.optionalParams,
    ...(entry.forbidsTeamId ? { forbidsTeamId: true } : {}),
    example: entry.example,
  };
}

/**
 * 校验 engine_team 动作载荷：
 * - 拦截未知动作、跨宿主动作、互斥参数误用与缺失必填参数（并附最小正确示例）；
 * - 默认对历史上声明过的闲置可选字段保持宽容忽略（strictExtraCheck=false），确保 100% 向后兼容。
 */
export function validateActionPayload(action, args = {}, { host = 'codex', strictExtraCheck = false } = {}) {
  if (typeof action !== 'string' || !action.trim()) {
    throw Object.assign(
      new Error('action is required; call action="describe_action" to inspect available actions'),
      { code: 'INVALID_ACTION_PAYLOAD' }
    );
  }
  const entry = BY_NAME.get(action);
  if (!entry) {
    throw Object.assign(
      new Error(`Invalid team action "${action}". Call engine_team with action="describe_action" to list valid actions.`),
      { code: 'INVALID_TEAM_ACTION', action }
    );
  }
  if (!entry.hosts.includes(host)) {
    throw Object.assign(
      new Error(`Action "${action}" is not supported on host "${host}" (supported: ${entry.hosts.join(', ')})`),
      { code: 'UNSUPPORTED_HOST_ACTION', action, host }
    );
  }

  const payload = args && typeof args === 'object' ? args : {};
  if (payload.attentionOnly !== undefined && action !== 'overview') {
    throw new Error('attentionOnly requires action=overview');
  }
  if (payload.tasks !== undefined && action !== 'prepare' && action !== 'topology_assess') {
    throw new Error('Use action=prepare to create a team with tasks');
  }
  if (entry.forbidsTeamId && payload.teamId !== undefined) {
    if (action === 'list') throw new Error('Use action=overview for a specific team.');
    throw new Error('A new team cannot specify an existing teamId');
  }

  for (const param of entry.requiredParams) {
    const val = payload[param];
    const missing = val === undefined || val === null || (typeof val === 'string' && !val.trim());
    if (missing) {
      if (param === 'teamId') {
        throw new Error(`teamId is required for engine_team action="${action}". Example: ${JSON.stringify(entry.example)}`);
      }
      if (param === 'candidateId' && entry.requiredParams.includes('approvalId')) {
        throw new Error(`candidateId and approvalId are required for action="${action}". Example: ${JSON.stringify(entry.example)}`);
      }
      throw Object.assign(
        new Error(`Missing required parameter "${param}" for action="${action}". Required: ${JSON.stringify(entry.requiredParams)}; example: ${JSON.stringify(entry.example)}`),
        { code: 'MISSING_REQUIRED_PARAM', action, missingParam: param, example: entry.example }
      );
    }
  }

  if (strictExtraCheck) {
    const allowed = new Set(['action', ...entry.requiredParams, ...entry.optionalParams]);
    const extra = Object.keys(payload).filter(k => payload[k] !== undefined && !allowed.has(k));
    if (extra.length > 0) {
      throw Object.assign(
        new Error(`Unexpected parameter(s) ${JSON.stringify(extra)} for action="${action}". Allowed: ${JSON.stringify([...allowed])}`),
        { code: 'UNEXPECTED_ACTION_PARAMS', action, extra }
      );
    }
  }

  return entry;
}

/**
 * 为顶层 engine_team 工具生成紧凑分组索引描述，减少常驻 Schema Token 体积。
 */
export function buildCompactTeamDescription({ host = 'codex' } = {}) {
  const entries = REGISTRY_ENTRIES.filter(e => e.hosts.includes(host));
  const groups = [...new Set(entries.map(e => e.group))].join(', ');
  return `Single-store team orchestration & delivery (${entries.length} actions across [${groups}]). Core: prepare, create, list, overview, graph, pause, resume, accept_checked, candidate_create, candidate_approve, candidate_publish_local, merge_apply, topology_assess. Call action="describe_action" (with optional targetAction or actionGroup) for exact parameter schemas & examples.`;
}
