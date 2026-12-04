function toFiniteNonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 统一归一化 Codex app-server 与 DSH session 的 Token 用量，保留 cachedInputTokens。
 * 对缺失字段显式返回 known: false / null，绝不伪造 0。
 */
export function normalizeTokenUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return {
      known: false,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      totalTokens: null,
      reasoningOutputTokens: null,
      cacheHitRate: null,
    };
  }
  const src = rawUsage.total && typeof rawUsage.total === 'object'
    ? rawUsage.total
    : (rawUsage.last && typeof rawUsage.last === 'object' ? rawUsage.last : rawUsage);

  const inputTokens = toFiniteNonNeg(
    src.inputTokens ?? src.input_tokens ?? src.prompt_tokens,
  );
  const outputTokens = toFiniteNonNeg(
    src.outputTokens ?? src.output_tokens ?? src.completion_tokens,
  );
  const rawCached = src.cachedInputTokens ?? src.cached_input_tokens ?? src.cacheReadInputTokens ?? src.cache_read_input_tokens;
  const cachedInputTokens = rawCached !== undefined && rawCached !== null ? toFiniteNonNeg(rawCached) : null;
  const rawReasoning = src.reasoningOutputTokens ?? src.reasoning_output_tokens;
  const reasoningOutputTokens = rawReasoning !== undefined && rawReasoning !== null ? toFiniteNonNeg(rawReasoning) : null;
  const explicitTotal = toFiniteNonNeg(src.totalTokens ?? src.total_tokens);
  const totalTokens = explicitTotal !== null
    ? explicitTotal
    : (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null);

  const known = inputTokens !== null || outputTokens !== null || totalTokens !== null;
  const cacheHitRate = (inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null)
    ? Number((Math.min(cachedInputTokens, inputTokens) / inputTokens).toFixed(4))
    : null;

  return {
    known,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    reasoningOutputTokens,
    cacheHitRate,
  };
}

/**
 * 计算两段 UTF-8 Prompt 的公共前缀字节数与比例（用于验证 Prefix Cache 友好度）。
 */
export function computePromptPrefixOverlap(a = '', b = '') {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  const minLen = Math.min(bufA.length, bufB.length);
  let i = 0;
  while (i < minLen && bufA[i] === bufB[i]) i++;
  return {
    commonPrefixBytes: i,
    aBytes: bufA.length,
    bBytes: bufB.length,
    overlapRatioA: bufA.length > 0 ? Number((i / bufA.length).toFixed(4)) : 0,
    overlapRatioB: bufB.length > 0 ? Number((i / bufB.length).toFixed(4)) : 0,
  };
}

function resolveTaskDurationMs(task) {
  if (!task || typeof task !== 'object') return 0;
  if (Number.isFinite(task.durationMs) && task.durationMs >= 0) return task.durationMs;
  const pt = task.phaseTimings;
  if (pt && typeof pt === 'object') {
    const sum = ['prepMs', 'turnMs', 'verifyMs'].reduce((acc, k) => acc + (Number.isFinite(pt[k]) && pt[k] > 0 ? pt[k] : 0), 0);
    if (sum > 0) return sum;
  }
  if (task.startedAt && task.finishedAt) {
    const d = Date.parse(task.finishedAt) - Date.parse(task.startedAt);
    if (Number.isFinite(d) && d >= 0) return d;
  }
  return 0;
}

/**
 * 基于 dependsOn DAG 计算真实关键路径耗时（同一波次并行任务取 max，而非错误累加）。
 */
export function computeCriticalPathMs(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  const byId = new Map();
  for (const t of tasks) {
    if (t && t.id) byId.set(t.id, t);
  }
  const memo = new Map();
  const visiting = new Set();

  const finishOf = id => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const task = byId.get(id);
    const own = resolveTaskDurationMs(task);
    let maxDep = 0;
    if (Array.isArray(task?.dependsOn)) {
      for (const depId of task.dependsOn) {
        if (byId.has(depId)) {
          maxDep = Math.max(maxDep, finishOf(depId));
        }
      }
    }
    visiting.delete(id);
    const total = maxDep + own;
    memo.set(id, total);
    return total;
  };

  let critical = 0;
  for (const t of tasks) {
    if (t && t.id) {
      critical = Math.max(critical, finishOf(t.id));
    }
  }
  return Math.round(critical);
}

function aggregateNormalizedUsage(items = []) {
  let knownCount = 0;
  let unknownCount = 0;
  let inputKnownCount = 0;
  let outputKnownCount = 0;
  let totalKnownCount = 0;
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheKnownCount = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cacheAwareInputTokens = 0;

  const accumulate = norm => {
    if (!norm || !norm.known) {
      unknownCount++;
      return;
    }
    knownCount++;
    if (norm.inputTokens !== null) {
      inputTokens += norm.inputTokens;
      inputKnownCount++;
    }
    if (norm.cachedInputTokens !== null) {
      cachedInputTokens += norm.cachedInputTokens;
      cacheKnownCount++;
      if (norm.inputTokens !== null) cacheAwareInputTokens += norm.inputTokens;
    }
    if (norm.outputTokens !== null) {
      outputTokens += norm.outputTokens;
      outputKnownCount++;
    }
    if (norm.totalTokens !== null) {
      totalTokens += norm.totalTokens;
      totalKnownCount++;
    }
  };

  for (const item of items) {
    if (Array.isArray(item?.attemptTelemetryLedger) && item.attemptTelemetryLedger.length > 0) {
      const seen = new Set();
      for (const rec of item.attemptTelemetryLedger) {
        if (rec?.attemptId && seen.has(rec.attemptId)) continue;
        if (rec?.attemptId) seen.add(rec.attemptId);
        accumulate(rec?.normalizedUsage ?? normalizeTokenUsage(rec?.usage ?? null));
      }
      continue;
    }
    accumulate(item?.normalizedUsage ?? normalizeTokenUsage(item?.usage ?? item));
  }

  return {
    knownCount,
    unknownCount,
    inputKnownCount,
    outputKnownCount,
    cacheKnownCount,
    totalKnownCount,
    inputTokens: inputKnownCount > 0 ? inputTokens : null,
    cachedInputTokens: cacheKnownCount > 0 ? cachedInputTokens : null,
    outputTokens: outputKnownCount > 0 ? outputTokens : null,
    totalTokens: totalKnownCount > 0 ? totalTokens : null,
    cacheHitRate: (cacheKnownCount > 0 && cacheAwareInputTokens > 0)
      ? Number((Math.min(cachedInputTokens, cacheAwareInputTokens) / cacheAwareInputTokens).toFixed(4))
      : null,
  };
}

function countTaskAttempts(task, events = []) {
  if (Array.isArray(task?.attemptTelemetryLedger) && task.attemptTelemetryLedger.length > 0) {
    const seen = new Set();
    let count = 0;
    for (const rec of task.attemptTelemetryLedger) {
      if (rec?.attemptId) {
        if (seen.has(rec.attemptId)) continue;
        seen.add(rec.attemptId);
      }
      count++;
    }
    return count;
  }
  const dispatchEvents = (events ?? []).filter(e => e?.type === 'dispatch-intent').length;
  if (dispatchEvents > 0) return dispatchEvents;
  return Math.max((task?.reworkCount ?? 0) + (task?.retryCount ?? 0) + (task?.attemptId ? 1 : 0), task?.normalizedUsage?.known ? 1 : 0);
}

function parseTsMs(iso) {
  if (typeof iso !== 'string' || !iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function computeTaskTimingSummary(task, events = []) {
  const attemptStarts = [];
  const attemptResults = [];
  const reworkRequests = [];
  let acceptedAtMs = parseTsMs(task?.acceptance?.at);

  for (const ev of events ?? []) {
    const ms = parseTsMs(ev?.at);
    if (ms === null) continue;
    if (ev.type === 'control-resume' || ev.type === 'dispatch-intent' || ev.type === 'host-started') {
      attemptStarts.push(ms);
    } else if (ev.type === 'execution-result') {
      attemptResults.push({ ms, state: ev.state ?? null, error: ev.error ?? null, attemptId: ev.attemptId ?? null });
    } else if (ev.type === 'rework-requested') {
      reworkRequests.push(ms);
    } else if (ev.type === 'accepted' && acceptedAtMs === null) {
      acceptedAtMs = ms;
    }
  }

  for (const rec of task?.attemptTelemetryLedger ?? []) {
    const s = parseTsMs(rec?.startedAt);
    const f = parseTsMs(rec?.finishedAt);
    if (s !== null) attemptStarts.push(s);
    if (f !== null) attemptResults.push({ ms: f, state: rec.outcome ?? null, error: rec.error ?? null, attemptId: rec.attemptId ?? null });
  }
  const directStart = parseTsMs(task?.startedAt);
  if (directStart !== null) attemptStarts.push(directStart);
  const directFinish = parseTsMs(task?.finishedAt);
  if (directFinish !== null) attemptResults.push({ ms: directFinish, state: task?.state ?? null, error: task?.error ?? null, attemptId: task?.attemptId ?? null });

  const firstStartMs = attemptStarts.length ? Math.min(...attemptStarts) : null;
  const latestFinishMs = attemptResults.length ? Math.max(...attemptResults.map(r => r.ms)) : null;

  let decisionWaitMs = 0;
  if (reworkRequests.length > 0) {
    const sortedReq = [...reworkRequests].sort((a, b) => a - b);
    const sortedRes = [...attemptResults].sort((a, b) => a.ms - b.ms);
    for (const reqMs of sortedReq) {
      const priorRes = sortedRes.filter(r => r.ms <= reqMs).at(-1);
      if (priorRes) decisionWaitMs += Math.max(0, reqMs - priorRes.ms);
    }
  } else if (Array.isArray(task?.reworkHistory) && task.reworkHistory.length > 0) {
    const sortedRes = [...attemptResults].sort((a, b) => a.ms - b.ms);
    for (const rh of task.reworkHistory) {
      const reqMs = parseTsMs(rh?.at);
      if (reqMs === null) continue;
      const priorRes = sortedRes.filter(r => r.ms <= reqMs && (!rh.priorAttemptId || !r.attemptId || r.attemptId === rh.priorAttemptId)).at(-1);
      if (priorRes) decisionWaitMs += Math.max(0, reqMs - priorRes.ms);
    }
  }

  const ledger = Array.isArray(task?.attemptTelemetryLedger) ? task.attemptTelemetryLedger : [];
  let firstAttemptOutcome = null;
  if (ledger.length > 0) {
    firstAttemptOutcome = ledger[0].outcome ?? null;
  } else if (attemptResults.length > 0) {
    const earliest = [...attemptResults].sort((a, b) => a.ms - b.ms)[0];
    firstAttemptOutcome = earliest.state ?? null;
  } else if (task?.reworkCount > 0) {
    firstAttemptOutcome = 'failed';
  } else if (['checked', 'submitted', 'accepted', 'failed', 'cancelled'].includes(task?.state)) {
    firstAttemptOutcome = task.state;
  }

  return {
    firstStartMs,
    acceptedAtMs,
    latestFinishMs,
    decisionWaitMs: Math.round(decisionWaitMs),
    firstAttemptOutcome,
    firstPass: firstAttemptOutcome === 'checked' || firstAttemptOutcome === 'submitted' || firstAttemptOutcome === 'accepted',
  };
}

/**
 * 汇总团队级四段耗时、关键路径、分类 Token、Cache 命中率与事件落盘诊断，不含猜测数字。
 */
export function summarizeTeamTelemetry({ team = null, tasks = [], plannerMetrics = [], taskEventsById = null } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const plannerTurns = Array.isArray(plannerMetrics) ? plannerMetrics : (Array.isArray(team?.plannerMetrics) ? team.plannerMetrics : []);
  const eventsLookup = taskEventsById && typeof taskEventsById === 'object' ? taskEventsById : null;
  const getTaskEvents = id => {
    if (!eventsLookup || !id) return [];
    if (eventsLookup instanceof Map) return eventsLookup.get(id) ?? [];
    return Array.isArray(eventsLookup[id]) ? eventsLookup[id] : [];
  };

  const integratorTasks = list.filter(t => (
    typeof t?.executionRole === 'string' && t.executionRole
      ? t.executionRole === 'integrator'
      : Boolean(t?.revisionOfCandidateId)
  ));
  const workerTasks = list.filter(t => !integratorTasks.includes(t));

  let sumQueueMs = 0, sumPrepMs = 0, sumTurnMs = 0, sumVerifyMs = 0;
  let maxQueueMs = 0, maxPrepMs = 0, maxTurnMs = 0, maxVerifyMs = 0;
  let eventCount = 0, eventSyncWriteMs = 0, eventMaxSyncWriteMs = 0;
  let watchdogAlertsCount = 0;
  let bottleneckTask = null;
  let totalAttempts = 0;
  let reworkTotal = 0;
  let totalDecisionWaitMs = 0;
  const teamStartCandidates = [];
  const teamFinishCandidates = [];
  const teamAcceptCandidates = [];
  const perTaskAttempts = [];

  for (const t of list) {
    const pt = t?.phaseTimings ?? {};
    const q = Number.isFinite(pt.queueMs) ? pt.queueMs : 0;
    const p = Number.isFinite(pt.prepMs) ? pt.prepMs : 0;
    const tr = Number.isFinite(pt.turnMs) ? pt.turnMs : 0;
    const v = Number.isFinite(pt.verifyMs) ? pt.verifyMs : 0;
    sumQueueMs += q; sumPrepMs += p; sumTurnMs += tr; sumVerifyMs += v;
    if (q > maxQueueMs) maxQueueMs = q;
    if (p > maxPrepMs) maxPrepMs = p;
    if (tr > maxTurnMs) maxTurnMs = tr;
    if (v > maxVerifyMs) maxVerifyMs = v;

    const es = t?.eventLogStats ?? {};
    eventCount += Number.isFinite(es.count) ? es.count : 0;
    eventSyncWriteMs += Number.isFinite(es.syncWriteMs) ? es.syncWriteMs : 0;
    if (Number.isFinite(es.maxSyncWriteMs) && es.maxSyncWriteMs > eventMaxSyncWriteMs) {
      eventMaxSyncWriteMs = es.maxSyncWriteMs;
    }

    if (Array.isArray(t?.watchdogAlerts)) {
      watchdogAlertsCount += t.watchdogAlerts.length;
    }

    const dur = resolveTaskDurationMs(t);
    if (!bottleneckTask || dur > bottleneckTask.durationMs) {
      bottleneckTask = {
        taskId: t.id,
        title: t.title ?? '',
        state: t.state,
        durationMs: dur,
        prepMs: pt.prepMs ?? null,
        turnMs: pt.turnMs ?? null,
        verifyMs: pt.verifyMs ?? null,
      };
    }

    const evs = getTaskEvents(t.id);
    const attemptCount = countTaskAttempts(t, evs);
    totalAttempts += attemptCount;
    reworkTotal += Number(t?.reworkCount || 0);
    const timing = computeTaskTimingSummary(t, evs);
    if (timing.firstStartMs !== null) teamStartCandidates.push(timing.firstStartMs);
    if (timing.latestFinishMs !== null) teamFinishCandidates.push(timing.latestFinishMs);
    if (timing.acceptedAtMs !== null) teamAcceptCandidates.push(timing.acceptedAtMs);
    totalDecisionWaitMs += timing.decisionWaitMs;

    const taskUsage = aggregateNormalizedUsage([t]);
    const actualElapsedMs = timing.firstStartMs !== null
      ? Math.max(0, (timing.acceptedAtMs ?? timing.latestFinishMs ?? timing.firstStartMs) - timing.firstStartMs)
      : (dur > 0 ? dur : null);
    perTaskAttempts.push({
      taskId: t.id,
      title: t.title ?? '',
      state: t.state ?? null,
      attemptCount,
      reworkCount: Number(t?.reworkCount || 0),
      retryCount: Number(t?.retryCount || 0),
      firstAttemptOutcome: timing.firstAttemptOutcome,
      firstPass: timing.firstPass,
      totalTokens: taskUsage.totalTokens,
      inputTokens: taskUsage.inputTokens,
      cachedInputTokens: taskUsage.cachedInputTokens,
      outputTokens: taskUsage.outputTokens,
      actualElapsedMs,
      finalDurationMs: dur > 0 ? dur : null,
      decisionWaitMs: timing.decisionWaitMs,
    });
  }

  let plannerWallMs = 0;
  for (const pm of plannerTurns) {
    if (Number.isFinite(pm?.durationMs) && pm.durationMs > 0) plannerWallMs += pm.durationMs;
  }

  let hasCycle = false;
  let missingDependencyCount = 0;
  const byId = new Map(list.filter(t => t?.id).map(t => [t.id, t]));
  const color = new Map();
  const checkDfs = id => {
    if (color.get(id) === 2) return;
    if (color.get(id) === 1) { hasCycle = true; return; }
    color.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) missingDependencyCount++;
      else checkDfs(dep);
    }
    color.set(id, 2);
  };
  for (const id of byId.keys()) checkDfs(id);

  const workerCriticalPathMs = computeCriticalPathMs(list);
  const estimatedEndToEndMs = plannerWallMs + workerCriticalPathMs;

  const startedAtMs = teamStartCandidates.length ? Math.min(...teamStartCandidates) : null;
  const allAccepted = list.length > 0 && list.every(t => t?.state === 'accepted') && teamAcceptCandidates.length === list.length;
  const allAcceptedAtMs = allAccepted ? Math.max(...teamAcceptCandidates) : null;
  const latestFinishedAtMs = teamFinishCandidates.length ? Math.max(...teamFinishCandidates) : null;

  const actualDeliveryTiming = {
    startedAt: startedAtMs !== null ? new Date(startedAtMs).toISOString() : null,
    allAcceptedAt: allAcceptedAtMs !== null ? new Date(allAcceptedAtMs).toISOString() : null,
    latestFinishedAt: latestFinishedAtMs !== null ? new Date(latestFinishedAtMs).toISOString() : null,
    actualWallToAcceptanceMs: startedAtMs !== null && allAcceptedAtMs !== null ? Math.max(0, allAcceptedAtMs - startedAtMs) : null,
    actualWallToFinishedMs: startedAtMs !== null && latestFinishedAtMs !== null ? Math.max(0, latestFinishedAtMs - startedAtMs) : null,
    decisionWaitMs: Math.round(totalDecisionWaitMs),
    criticalPathNote: '关键路径估算仅按各任务最终尝试耗时沿依赖 DAG 推算，不含返工与人工决策等待时间',
  };

  return {
    teamId: team?.id ?? null,
    taskCount: list.length,
    totalAttempts,
    reworkTotal,
    criticalPathStatus: {
      valid: !hasCycle && missingDependencyCount === 0,
      hasCycle,
      missingDependencyCount,
    },
    phaseTimings: {
      plannerWallMs,
      workerCriticalPathMs,
      estimatedEndToEndMs,
      summedWorkerPhasesMs: {
        queueMs: sumQueueMs,
        prepMs: sumPrepMs,
        turnMs: sumTurnMs,
        verifyMs: sumVerifyMs,
      },
      maxTaskPhasesMs: {
        queueMs: maxQueueMs,
        prepMs: maxPrepMs,
        turnMs: maxTurnMs,
        verifyMs: maxVerifyMs,
      },
    },
    actualDeliveryTiming,
    perTaskAttempts,
    bottleneckTask,
    tokens: {
      planner: {
        turns: plannerTurns.length,
        ...aggregateNormalizedUsage(plannerTurns),
      },
      workers: aggregateNormalizedUsage(workerTasks),
      integrators: aggregateNormalizedUsage(integratorTasks),
      allTasks: aggregateNormalizedUsage(list),
    },
    eventLog: {
      eventCount,
      syncWriteMs: Number(eventSyncWriteMs.toFixed(2)),
      maxSyncWriteMs: Number(eventMaxSyncWriteMs.toFixed(2)),
    },
    watchdogAlertsCount,
  };
}
