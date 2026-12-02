import { createHash } from 'node:crypto';
import { canonicalJson } from './goal-criteria.mjs';
import { normalizeTokenUsage } from './telemetry.mjs';

/**
 * 计算规划任务指纹：锁定仓库路径、基线提交、目标文本、依赖版本与契约约束。
 */
export function computePlanFingerprint({
  repoPath = '',
  baseCommit = null,
  goal = '',
  dependencyVersions = [],
  constraintsHash = null,
} = {}) {
  const normDeps = (Array.isArray(dependencyVersions) ? dependencyVersions : [])
    .map(d => ({ id: String(d?.id ?? ''), snapshotId: d?.snapshotId ? String(d.snapshotId) : null }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const material = canonicalJson({
    repoPath: String(repoPath ?? ''),
    baseCommit: baseCommit ? String(baseCommit) : null,
    goal: String(goal ?? ''),
    dependencyVersions: normDeps,
    constraintsHash: constraintsHash ? String(constraintsHash) : null,
  });
  return createHash('sha256').update(JSON.stringify(material), 'utf8').digest('hex');
}

/**
 * 为 Wave 1 集成与终验计算保守预留毫秒数，防止无止境 Planner 耗光全部臂级截止时间。
 */
export function computeReservedWaveMs({
  estimatedWaves = 2,
  minWaveReserveMs = 150_000,
  armTimeoutMs = 480_000,
} = {}) {
  const waves = Number.isInteger(estimatedWaves) && estimatedWaves >= 1 ? estimatedWaves : 1;
  if (waves <= 1) {
    return Math.min(Math.floor(armTimeoutMs * 0.45), Math.max(60_000, Math.floor(minWaveReserveMs * 0.5)));
  }
  const scaled = Math.max(minWaveReserveMs, Math.floor(armTimeoutMs * 0.3125));
  return Math.min(scaled, Math.floor(armTimeoutMs * 0.7));
}

/**
 * 评估当前是否允许发起下一轮 Planner 调用：
 * 1) 同指纹已验证计划直接复用；
 * 2) 无新证据禁止重规划；
 * 3) 剩余墙钟不足以保障后续 Wave1+验证窗口时拒绝新增 Planner 调用。
 */
export function evaluateReplanGate({
  priorPlan = null,
  planFingerprint = null,
  newEvidenceHash = null,
  priorEvidenceHash = null,
  remainingWallMs = null,
  reservedWaveMs = 150_000,
  plannerAttempts = 0,
  maxPlannerAttempts = 2,
} = {}) {
  if (
    plannerAttempts === 0
    && priorPlan
    && priorPlan.validated === true
    && planFingerprint
    && priorPlan.planFingerprint === planFingerprint
  ) {
    return {
      decision: 'reuse',
      allowed: true,
      reusePlan: true,
      reason: 'CACHED_VALIDATED_PLAN',
    };
  }

  if (plannerAttempts >= maxPlannerAttempts) {
    return {
      decision: 'stop',
      allowed: false,
      reusePlan: false,
      reason: 'MAX_PLANNER_ATTEMPTS_REACHED',
    };
  }

  if (plannerAttempts > 0 && newEvidenceHash && priorEvidenceHash && newEvidenceHash === priorEvidenceHash) {
    return {
      decision: 'stop',
      allowed: false,
      reusePlan: false,
      reason: 'NO_NEW_EVIDENCE',
    };
  }

  if (Number.isFinite(remainingWallMs) && remainingWallMs <= reservedWaveMs) {
    return {
      decision: 'stop',
      allowed: false,
      reusePlan: false,
      reason: 'DEADLINE_RESERVATION_EXCEEDED',
      remainingWallMs,
      reservedWaveMs,
    };
  }

  return {
    decision: 'allow',
    allowed: true,
    reusePlan: false,
    reason: 'OK',
  };
}

/**
 * 逐轮记录 Planner 的用量（含 cachedInputTokens）、耗时与校验结论。
 */
export function recordPlannerTurnMetrics(ledger = [], turnData = {}) {
  const list = Array.isArray(ledger) ? [...ledger] : [];
  const norm = normalizeTokenUsage(turnData.usage ?? turnData);
  const startedAt = turnData.startedAt ?? null;
  const finishedAt = turnData.finishedAt ?? null;
  let durationMs = Number.isFinite(turnData.durationMs) && turnData.durationMs >= 0 ? turnData.durationMs : null;
  if (durationMs === null && startedAt && finishedAt) {
    const diff = Date.parse(finishedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) durationMs = diff;
  }
  const entry = {
    turnIndex: Number.isInteger(turnData.turnIndex) ? turnData.turnIndex : list.length + 1,
    effort: turnData.effort ?? null,
    durationMs,
    toolCallCount: Number.isInteger(turnData.toolCallCount) ? turnData.toolCallCount : null,
    validationOk: Boolean(turnData.validationOk),
    errorCode: turnData.errorCode ?? null,
    evidenceHash: turnData.evidenceHash ?? null,
    normalizedUsage: norm,
    recordedAt: new Date().toISOString(),
  };
  list.push(entry);
  return list;
}
