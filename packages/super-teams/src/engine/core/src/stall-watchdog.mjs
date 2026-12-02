import { createHash } from 'node:crypto';
import { normalizeTokenUsage } from './telemetry.mjs';

function fingerprintError(text) {
  const norm = String(text ?? '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\d+/g, '#')
    .trim()
    .slice(0, 240);
  return createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 纯观察性停滞看门狗（Phase 3A）：
 * 实时识别静默长无进展、重复工具错误与无写入高 Token 消耗。
 * 绝不自行修改任务状态或触发不安全重派。
 */
export function createStallWatchdog({
  idleThresholdMs = 120_000,
  repeatErrorThreshold = 3,
  maxTokenBurnWithoutWrite = 400_000,
  startNowMs = Date.now(),
} = {}) {
  let lastProgressAt = startNowMs;
  let lastWriteAt = startNowMs;
  let baselineTokensAtLastWrite = 0;
  let latestTotalTokens = 0;
  let idleAlerted = false;
  let tokenAlerted = false;
  const errorStreaks = new Map();
  const alerts = [];

  const pushAlert = (kind, detail, nowMs) => {
    const entry = {
      kind,
      at: new Date(nowMs).toISOString(),
      ...detail,
    };
    if (alerts.length < 20) alerts.push(entry);
    return entry;
  };

  return {
    onEvent(raw, nowMs = Date.now()) {
      const emitted = [];
      if (!raw || typeof raw !== 'object') return emitted;
      const method = String(raw.method ?? '');
      const params = raw.params ?? {};
      const type = String(raw.type ?? params.item?.type ?? '');

      const isWrite = type === 'fileChange' || type === 'patch'
        || (method === 'item/completed' && /write|edit|patch/i.test(String(params.item?.tool ?? params.item?.name ?? '')));

      if (isWrite) {
        lastWriteAt = nowMs;
        lastProgressAt = nowMs;
        baselineTokensAtLastWrite = latestTotalTokens;
        idleAlerted = false;
        tokenAlerted = false;
        errorStreaks.clear();
      } else if (method && method !== 'thread/tokenUsage/updated') {
        lastProgressAt = nowMs;
        idleAlerted = false;
      }

      const errMsg = params.turn?.error?.message
        ?? params.item?.error?.message
        ?? (typeof params.item?.error === 'string' ? params.item.error : null)
        ?? (raw.data?.reason?.kind === 'error' ? raw.data?.reason?.error?.message : null);
      if (errMsg && String(errMsg).trim()) {
        const fp = fingerprintError(errMsg);
        const count = (errorStreaks.get(fp) ?? 0) + 1;
        errorStreaks.set(fp, count);
        if (count === repeatErrorThreshold) {
          emitted.push(pushAlert('repeated_tool_error', {
            fingerprint: fp,
            count,
            sample: String(errMsg).trim().slice(0, 200),
          }, nowMs));
        }
      }

      return emitted;
    },

    onUsage(rawUsage, nowMs = Date.now()) {
      const norm = normalizeTokenUsage(rawUsage);
      if (!norm.known || norm.totalTokens === null) return [];
      if (norm.totalTokens > latestTotalTokens) {
        latestTotalTokens = norm.totalTokens;
      }
      const delta = latestTotalTokens - baselineTokensAtLastWrite;
      if (!tokenAlerted && delta >= maxTokenBurnWithoutWrite) {
        tokenAlerted = true;
        return [pushAlert('token_burn_no_write', {
          tokensSinceWrite: delta,
          threshold: maxTokenBurnWithoutWrite,
          msSinceWrite: Math.max(0, nowMs - lastWriteAt),
        }, nowMs)];
      }
      return [];
    },

    check(nowMs = Date.now()) {
      const emitted = [];
      const idleMs = Math.max(0, nowMs - lastProgressAt);
      if (!idleAlerted && idleMs >= idleThresholdMs) {
        idleAlerted = true;
        emitted.push(pushAlert('idle_no_progress', {
          idleMs,
          thresholdMs: idleThresholdMs,
        }, nowMs));
      }
      return emitted;
    },

    snapshot() {
      return {
        lastProgressAt: new Date(lastProgressAt).toISOString(),
        lastWriteAt: new Date(lastWriteAt).toISOString(),
        latestTotalTokens,
        tokensSinceWrite: Math.max(0, latestTotalTokens - baselineTokensAtLastWrite),
        alerts: [...alerts],
      };
    },
  };
}

/**
 * 严守 fail-closed 边界：没有与 attemptId 绑定的真实停止证明（stopCertified === true），绝不允许自动早停重派！
 */
export function canAutoEscalateOnStall({
  stopCertified,
  workspaceMode = 'isolated',
  executionKind = 'isolated',
  escalationCount = 0,
  maxStallEscalations = 1,
} = {}) {
  if (stopCertified !== true) {
    return { allowed: false, reason: 'STOP_NOT_CERTIFIED' };
  }
  if (executionKind === 'native') {
    return { allowed: false, reason: 'NATIVE_EXECUTION_NO_AUTO_ESCALATE' };
  }
  if (executionKind !== 'isolated') {
    return { allowed: false, reason: 'UNKNOWN_EXECUTION_KIND_NO_AUTO_ESCALATE' };
  }
  if (!['isolated', 'git-worktree'].includes(workspaceMode)) {
    return { allowed: false, reason: 'WORKSPACE_NOT_ISOLATED' };
  }
  if (escalationCount >= maxStallEscalations) {
    return { allowed: false, reason: 'STALL_ESCALATION_CAP_REACHED' };
  }
  return { allowed: true, reason: 'CERTIFIED_STOP_ALLOWS_SINGLE_ESCALATION' };
}
