const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_ROLES = new Set(['planner', 'reviewer', 'integrator', 'worker', 'escalation']);

/**
 * 统一归一化宿主返回的支持思考强度列表（兼容字符串数组与真机 `{ reasoningEffort, description }` 对象数组）。
 */
export function normalizeEffortList(supportedReasoningEfforts = []) {
  if (!Array.isArray(supportedReasoningEfforts)) return [];
  const out = [];
  for (const item of supportedReasoningEfforts) {
    const val = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object' && typeof item.reasoningEffort === 'string' ? item.reasoningEffort.trim() : '');
    if (val && !out.includes(val)) out.push(val);
  }
  return out;
}

function normalizeTierSpec(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim()) {
    return { model: raw.trim(), preferredModels: [raw.trim()], effort: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${fieldName} must be an object or non-empty model string`);
  }
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null;
  const preferredModels = Array.isArray(raw.preferredModels)
    ? raw.preferredModels.map(m => String(m ?? '').trim()).filter(Boolean)
    : (model ? [model] : []);
  const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : null;
  if (effort && !['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)) {
    throw new Error(`Unsupported effort "${effort}" in ${fieldName}`);
  }
  return { model, preferredModels, effort };
}

/**
 * 校验并规范化模型分层与失败自动升级策略。
 */
export function normalizeModelPolicy(raw = null) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('modelPolicy must be an object');
  }
  const strategy = raw.strategy === undefined ? 'tiered' : String(raw.strategy).trim();
  if (!['uniform', 'tiered'].includes(strategy)) {
    throw new Error('modelPolicy.strategy must be "uniform" or "tiered"');
  }
  const tiers = {};
  if (raw.tiers !== undefined && raw.tiers !== null) {
    if (typeof raw.tiers !== 'object' || Array.isArray(raw.tiers)) {
      throw new Error('modelPolicy.tiers must be an object');
    }
    for (const [role, spec] of Object.entries(raw.tiers)) {
      if (!VALID_ROLES.has(role)) {
        throw new Error(`Unsupported role "${role}" in modelPolicy.tiers`);
      }
      const norm = normalizeTierSpec(spec, `modelPolicy.tiers.${role}`);
      if (norm) tiers[role] = norm;
    }
  }
  let escalateOnFailureCount = 1;
  if (raw.escalateOnFailureCount !== undefined && raw.escalateOnFailureCount !== null) {
    if (!Number.isInteger(raw.escalateOnFailureCount) || raw.escalateOnFailureCount < 1 || raw.escalateOnFailureCount > 10) {
      throw new Error('modelPolicy.escalateOnFailureCount must be an integer between 1 and 10');
    }
    escalateOnFailureCount = raw.escalateOnFailureCount;
  } else if (raw.escalateOnAttempt !== undefined && raw.escalateOnAttempt !== null) {
    if (!Number.isInteger(raw.escalateOnAttempt) || raw.escalateOnAttempt < 2 || raw.escalateOnAttempt > 10) {
      throw new Error('modelPolicy.escalateOnAttempt must be an integer between 2 and 10');
    }
    escalateOnFailureCount = raw.escalateOnAttempt - 1;
  }
  let maxEscalations = 2;
  if (raw.maxEscalations !== undefined && raw.maxEscalations !== null) {
    if (!Number.isInteger(raw.maxEscalations) || raw.maxEscalations < 0 || raw.maxEscalations > 3) {
      throw new Error('modelPolicy.maxEscalations must be an integer between 0 and 3');
    }
    maxEscalations = raw.maxEscalations;
  }
  return {
    strategy,
    tiers,
    escalateOnFailureCount,
    maxEscalations,
  };
}

/**
 * 推导任务执行角色：显式声明优先；有前置依赖或集成修订记为 integrator；成员名含 review/audit/qa 记为 reviewer；其余为 worker。
 */
export function resolveTaskRole(task = {}, team = null) {
  if (typeof task.executionRole === 'string' && VALID_ROLES.has(task.executionRole)) {
    return task.executionRole;
  }
  if (task.revisionOfCandidateId || (Array.isArray(task.dependsOn) && task.dependsOn.length > 0)) {
    return 'integrator';
  }
  const member = team?.members?.find?.(m => m.id === task.memberId);
  const hint = `${member?.name ?? ''} ${member?.role ?? ''}`;
  if (/\b(?:review|reviewer|audit|auditor|qa)\b/i.test(hint)) {
    return 'reviewer';
  }
  return 'worker';
}

function legacyChooseModel(models, difficulty) {
  const usable = (Array.isArray(models) ? models : []).filter(
    model => typeof model?.model === 'string' && model.model && normalizeEffortList(model.supportedReasoningEfforts).length > 0,
  );
  if (!usable.length) return null;
  const ranked = [...usable].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false));
  const light = ranked.find(model => /(?:^|[-_. ])(?:mini|nano|luna)(?:$|[-_. ])/i.test(model.model));
  const model = ['low', 'easy'].includes(difficulty) && light ? light : ranked[0];
  const efforts = normalizeEffortList(model.supportedReasoningEfforts);
  const preferences = ['low', 'easy'].includes(difficulty)
    ? ['low', 'minimal', 'medium', 'high']
    : ['high', 'hard'].includes(difficulty)
      ? ['high', 'xhigh', 'medium', 'low']
      : ['medium', 'low', 'high', 'minimal'];
  const effort = preferences.find(value => efforts.includes(value)) ?? efforts[0];
  return effort
    ? {
        model: model.model,
        effort,
        modelReason: model === light && ['low', 'easy'].includes(difficulty)
          ? 'Low difficulty: lightweight model explicitly present in host model list; supported effort selected'
          : 'Host default/first usable model; difficulty selects a supported reasoning effort',
      }
    : null;
}

function defaultEffortForRole(role, difficulty) {
  if (role === 'worker') return ['high', 'hard'].includes(difficulty) ? 'medium' : 'low';
  if (role === 'integrator' || role === 'reviewer' || role === 'planner') {
    return ['high', 'hard'].includes(difficulty) ? 'high' : 'medium';
  }
  return 'medium';
}

function stepUpEffort(baseEffort, supportedEfforts) {
  const idx = EFFORT_LADDER.indexOf(baseEffort);
  if (idx >= 0) {
    for (let i = idx + 1; i < EFFORT_LADDER.length; i++) {
      if (supportedEfforts.includes(EFFORT_LADDER[i])) return EFFORT_LADDER[i];
    }
  }
  return supportedEfforts.includes('high')
    ? 'high'
    : (supportedEfforts.includes('medium') ? 'medium' : supportedEfforts[0]);
}

function pickEffortFromSupported(targetEffort, supportedEfforts) {
  if (targetEffort && supportedEfforts.includes(targetEffort)) {
    return { effort: targetEffort, exact: true };
  }
  const prefs = targetEffort === 'low'
    ? ['low', 'minimal', 'medium', 'high']
    : targetEffort === 'high'
      ? ['high', 'xhigh', 'medium', 'low']
      : ['medium', 'low', 'high', 'minimal'];
  const chosen = prefs.find(e => supportedEfforts.includes(e)) ?? supportedEfforts[0] ?? null;
  return { effort: chosen, exact: false };
}

/**
 * 异构模型分层路由与失败自动升级选型（严格遵守宿主可用列表与 BudgetGuard 硬上限）。
 */
export function selectModelForAttempt({
  models = [],
  difficulty = 'medium',
  attemptGeneration = 1,
  escalatableFailureCount = 0,
  escalationCount = 0,
  taskId = null,
  role = 'worker',
  policy = null,
  budgetLedger = null,
} = {}) {
  const normalizedPolicy = policy ? normalizeModelPolicy(policy) : null;
  if (!normalizedPolicy || normalizedPolicy.strategy === 'uniform') {
    const base = legacyChooseModel(models, difficulty);
    if (!base) return null;
    return {
      ...base,
      modelRouting: {
        strategy: 'uniform',
        role,
        tier: 'uniform',
        escalated: false,
        escalationLevel: escalationCount,
        attemptGeneration,
        escalatableFailureCount,
        fallbackUsed: false,
      },
    };
  }

  const usable = (Array.isArray(models) ? models : []).filter(
    m => typeof m?.model === 'string' && m.model && normalizeEffortList(m.supportedReasoningEfforts).length > 0,
  );
  if (!usable.length) return null;
  const rankedDefault = [...usable].sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false));

  const budgetBlocked = Boolean(
    budgetLedger?.frozenReason
    || budgetLedger?.softLimitExceeded
    || (budgetLedger?.config?.maxTeamEscalations != null && (budgetLedger.escalationsUsed ?? 0) >= budgetLedger.config.maxTeamEscalations)
    || (taskId && (budgetLedger?.taskEscalations?.[taskId] ?? 0) >= normalizedPolicy.maxEscalations),
  );
  const canEscalate = !budgetBlocked
    && escalatableFailureCount >= normalizedPolicy.escalateOnFailureCount
    && escalationCount < normalizedPolicy.maxEscalations;

  const roleTier = normalizedPolicy.tiers?.[role] ?? null;
  const escTier = canEscalate ? (normalizedPolicy.tiers?.escalation ?? null) : null;
  const baseEffort = roleTier?.effort ?? defaultEffortForRole(role, difficulty);
  const candidateSpec = escTier ?? roleTier;

  let chosenModelObj = null;
  let fallbackUsed = false;
  if (candidateSpec?.preferredModels?.length) {
    for (const wanted of candidateSpec.preferredModels) {
      const found = usable.find(m => m.model === wanted);
      if (found) {
        chosenModelObj = found;
        break;
      }
    }
    if (!chosenModelObj) {
      fallbackUsed = true;
      chosenModelObj = rankedDefault[0];
    }
  } else {
    chosenModelObj = rankedDefault[0];
  }

  const supported = normalizeEffortList(chosenModelObj.supportedReasoningEfforts);
  let targetEffort = canEscalate
    ? (escTier?.effort ?? stepUpEffort(baseEffort, supported))
    : baseEffort;

  const picked = pickEffortFromSupported(targetEffort, supported);
  if (!picked.effort) return null;
  if (!picked.exact) fallbackUsed = true;

  const routingMeta = {
    strategy: 'tiered',
    role,
    tier: canEscalate ? 'escalation' : role,
    escalated: canEscalate,
    escalationLevel: canEscalate ? escalationCount + 1 : escalationCount,
    attemptGeneration,
    escalatableFailureCount,
    fallbackUsed,
  };
  const reasonParts = [
    `Tiered routing role=${role}`,
    canEscalate ? `escalated (failures=${escalatableFailureCount}, level=${routingMeta.escalationLevel})` : `tier=${role}`,
    `model=${chosenModelObj.model}`,
    `effort=${picked.effort}`,
  ];
  if (fallbackUsed) reasonParts.push('host-allowlist fallback applied');

  return {
    model: chosenModelObj.model,
    effort: picked.effort,
    modelReason: reasonParts.join('; '),
    modelRouting: routingMeta,
  };
}
