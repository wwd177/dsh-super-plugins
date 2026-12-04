// Shared pure UI state/formatting helpers synchronized across Codex & DeepSeek Harness workbenches.
export function splitGoalLines(goal) {
  const parts = String(goal || '')
    .split(/[。！？\r\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length ? parts.join('\n') : '完成目标验收条文';
}

function normalizeUiMatchText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s`'"“”‘’.,;:!?，。；：！？()（）[\]【】]/g, '');
}

function isCompoundRequirementLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  return /(?:和|与|以及|及|并且|并|同时|两种|两个|两项|多种|多项|全部|都要|分别|\band\b|\bboth\b|&|\/|、|,|，)/i.test(s);
}

export function parseCriteriaLines(text, tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const preferred = list.filter(t => ['accepted', 'checked', 'submitted', 'running', 'queued'].includes(t.state));
  const pool = preferred.length ? preferred : list;
  return String(text || '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .map((line, idx) => {
      const signoffMatch = /^\[(?:signoff|人工签认|人工)\]\s*(.+)$/i.exec(line);
      if (signoffMatch) {
        return {
          id: `c-${idx + 1}`,
          requirementText: signoffMatch[1].trim(),
          mandatory: true,
          verificationMode: 'human_signoff',
          signoffRole: 'maintainer',
        };
      }
      const taskMatch = /^\[task:([^\]]+)\]\s*(.+)$/i.exec(line);
      if (taskMatch) {
        return {
          id: `c-${idx + 1}`,
          requirementText: taskMatch[2].trim(),
          mandatory: true,
          verificationMode: 'check',
          taskId: taskMatch[1].trim(),
        };
      }
      if (pool.length) {
        const normLine = normalizeUiMatchText(line);
        const exactMatches = pool.filter(t => {
          const nt = normalizeUiMatchText(t?.title);
          return nt && nt === normLine;
        });
        if (exactMatches.length === 1) {
          return {
            id: `c-${idx + 1}`,
            requirementText: line,
            mandatory: true,
            verificationMode: 'check',
            taskId: exactMatches[0].id,
          };
        }
        // 非复合需求时，仅当存在唯一长标题精确被条文包含且余量极短（如“实现税率计算”->“税率计算”）才自动绑定
        if (!isCompoundRequirementLine(line)) {
          const uniqueTitleMatches = pool.filter(t => {
            const nt = normalizeUiMatchText(t?.title);
            return nt.length >= 4 && normLine.includes(nt) && (normLine.length - nt.length) <= 4;
          });
          if (uniqueTitleMatches.length === 1) {
            return {
              id: `c-${idx + 1}`,
              requirementText: line,
              mandatory: true,
              verificationMode: 'check',
              taskId: uniqueTitleMatches[0].id,
            };
          }
        }
      }
      return {
        id: `c-${idx + 1}`,
        requirementText: line,
        mandatory: true,
        verificationMode: 'human_signoff',
        signoffRole: 'maintainer',
      };
    });
}

export function filterValidCandidateApprovals(approvals, candidateId) {
  if (!Array.isArray(approvals) || !candidateId) return [];
  return approvals.filter(a => a && a.candidateId === candidateId && !a.revokedAt);
}

export function reconcileCandidateSelection({
  candidates = [],
  currentCandidateId = '',
  previousCandidateCount = undefined,
  currentApprovalId = '',
  approvals = [],
} = {}) {
  const cands = Array.isArray(candidates) ? candidates : [];
  if (!cands.length) {
    return {
      selectedCandidateId: '',
      selectedApprovalId: '',
      candidateCount: 0,
      candidate: null,
      validApprovals: [],
      selectionReset: Boolean(currentCandidateId || currentApprovalId),
    };
  }

  let selectedCandidateId = currentCandidateId || '';
  let selectionReset = false;
  const exists = cands.some(c => c.id === selectedCandidateId);
  const appendedNewCandidate = previousCandidateCount !== undefined && cands.length > previousCandidateCount;
  if (!exists || appendedNewCandidate) {
    selectedCandidateId = cands.at(-1)?.id || '';
    selectionReset = true;
  }

  const candidate = cands.find(c => c.id === selectedCandidateId) || null;
  const validApprovals = filterValidCandidateApprovals(approvals, selectedCandidateId);
  let selectedApprovalId = selectionReset ? '' : (currentApprovalId || '');
  if (!validApprovals.some(a => a.id === selectedApprovalId)) {
    selectedApprovalId = '';
    selectionReset = true;
  }

  return {
    selectedCandidateId,
    selectedApprovalId,
    candidateCount: cands.length,
    candidate,
    validApprovals,
    selectionReset,
  };
}

export function formatCandidateLabel(cand, index = 0) {
  if (!cand) return '';
  return `C${index + 1} · ${cand.id} · ${cand.status}${cand.assemblyMode ? ` (${cand.assemblyMode})` : ''}`;
}

export function formatGovernanceSummary(budget = {}, telemetry = null) {
  const b = budget || {};
  const cfg = b.config || {};
  const usedTokens = Number(b.totalTokens || 0);
  const softLimit = cfg.maxTeamTokensSoft ? Number(cfg.maxTeamTokensSoft) : null;
  const pct = softLimit ? Math.min(100, Math.round((usedTokens / softLimit) * 100)) : 0;

  if (!telemetry) {
    return {
      usedTokens,
      softLimit,
      pct,
      summaryParts: [
        `Tokens ${usedTokens.toLocaleString()}${softLimit ? ` / ${softLimit.toLocaleString()} (软上限 ${pct}%)` : ' (未设软上限)'}`,
        `尝试次数 ${Number(b.attemptsUsed || 0)}${cfg.maxTeamAttempts ? ` / ${cfg.maxTeamAttempts}` : ''}`,
        ...(cfg.maxTaskDurationMs ? [`单任务上限 ${Math.round(cfg.maxTaskDurationMs / 1000)}s`] : []),
      ],
    };
  }

  const allTok = telemetry.tokens?.allTasks || {};
  const actualKnown = Boolean(allTok.totalKnownCount > 0 && Number.isFinite(allTok.totalTokens));
  const actualTokens = actualKnown ? Number(allTok.totalTokens) : null;
  const actualInputTokens = allTok.inputKnownCount > 0 && Number.isFinite(allTok.inputTokens) ? Number(allTok.inputTokens) : null;
  const actualCachedTokens = allTok.cacheKnownCount > 0 && Number.isFinite(allTok.cachedInputTokens) ? Number(allTok.cachedInputTokens) : null;
  const actualOutputTokens = allTok.outputKnownCount > 0 && Number.isFinite(allTok.outputTokens) ? Number(allTok.outputTokens) : null;
  const totalAttempts = Number.isFinite(telemetry.totalAttempts) ? telemetry.totalAttempts : Number(b.attemptsUsed || 0);
  const taskCount = Number.isFinite(telemetry.taskCount) ? telemetry.taskCount : 0;
  const actualWallToAcceptanceMs = telemetry.actualDeliveryTiming?.actualWallToAcceptanceMs ?? null;
  const criticalPathMs = telemetry.phaseTimings?.workerCriticalPathMs ?? null;
  const decisionWaitMs = telemetry.actualDeliveryTiming?.decisionWaitMs ?? 0;

  const budgetConfigured = Boolean(
    cfg.maxTeamTokensSoft || cfg.maxTeamAttempts || cfg.maxInFlight || cfg.maxTaskDurationMs || cfg.maxTeamEscalations || cfg.sameErrorBreakerThreshold,
  );
  const actualUsageLabel = actualTokens !== null
    ? `${actualTokens.toLocaleString()} tokens（输入 ${actualInputTokens?.toLocaleString() ?? '未知'} / 缓存 ${actualCachedTokens?.toLocaleString() ?? '未知'} / 输出 ${actualOutputTokens?.toLocaleString() ?? '未知'}）`
    : '未知（尚无可用遥测）';
  const budgetLabel = softLimit
    ? `预算：${usedTokens.toLocaleString()} / ${softLimit.toLocaleString()}（软上限 ${pct}%）`
    : (budgetConfigured ? '预算：已设运行限制（未设 Token 软上限）' : '预算：未设置');
  const timingParts = [];
  if (Number.isFinite(actualWallToAcceptanceMs)) timingParts.push(`到验收历时 ${Math.round(actualWallToAcceptanceMs / 1000)}s`);
  if (Number.isFinite(criticalPathMs)) timingParts.push(`关键路径估算 ${Math.round(criticalPathMs / 1000)}s`);
  if (decisionWaitMs > 0) timingParts.push(`等待/返工决策 ${Math.round(decisionWaitMs / 1000)}s`);

  return {
    usedTokens,
    softLimit,
    pct,
    budgetConfigured,
    actualTokens,
    actualTokensKnown: actualKnown,
    actualInputTokens,
    actualCachedTokens,
    actualOutputTokens,
    taskCount,
    totalAttempts,
    actualWallToAcceptanceMs,
    criticalPathMs,
    decisionWaitMs,
    summaryParts: [
      `实际用量 ${actualUsageLabel}`,
      `${taskCount} 项任务 · ${totalAttempts} 次模型执行`,
      ...(timingParts.length ? [timingParts.join(' · ')] : []),
      budgetLabel,
      ...(cfg.maxTaskDurationMs ? [`单任务上限 ${Math.round(cfg.maxTaskDurationMs / 1000)}s`] : []),
    ],
  };
}

export function summarizeTaskAttempts(task = {}) {
  const t = task || {};
  const ledger = Array.isArray(t.attemptTelemetryLedger) ? t.attemptTelemetryLedger : [];
  const rawHistory = Array.isArray(t.attemptHistory) && t.attemptHistory.length ? t.attemptHistory : ledger;
  const attempts = rawHistory.map((item, idx) => {
    const nu = item?.normalizedUsage || {};
    const totalTok = Number.isFinite(nu.totalTokens) ? nu.totalTokens : null;
    return {
      index: idx + 1,
      attemptId: item?.attemptId ?? null,
      attemptGeneration: item?.attemptGeneration ?? idx + 1,
      outcome: item?.outcome ?? 'unknown',
      durationMs: Number.isFinite(item?.durationMs) ? item.durationMs : null,
      totalTokens: totalTok,
      inputTokens: Number.isFinite(nu.inputTokens) ? nu.inputTokens : null,
      cachedInputTokens: Number.isFinite(nu.cachedInputTokens) ? nu.cachedInputTokens : null,
      outputTokens: Number.isFinite(nu.outputTokens) ? nu.outputTokens : null,
      error: item?.error ?? null,
      startedAt: item?.startedAt ?? null,
      finishedAt: item?.finishedAt ?? null,
      snapshotImportDiagnostic: item?.snapshotImportDiagnostic ?? null,
    };
  });

  if (!attempts.length && (t.normalizedUsage?.known || t.durationMs || t.attemptId)) {
    const nu = t.normalizedUsage || {};
    attempts.push({
      index: 1,
      attemptId: t.attemptId ?? null,
      attemptGeneration: t.attemptGeneration ?? 1,
      outcome: t.state ?? 'unknown',
      durationMs: Number.isFinite(t.durationMs) ? t.durationMs : null,
      totalTokens: Number.isFinite(nu.totalTokens) ? nu.totalTokens : null,
      inputTokens: Number.isFinite(nu.inputTokens) ? nu.inputTokens : null,
      cachedInputTokens: Number.isFinite(nu.cachedInputTokens) ? nu.cachedInputTokens : null,
      outputTokens: Number.isFinite(nu.outputTokens) ? nu.outputTokens : null,
      error: t.error ?? null,
      startedAt: t.startedAt ?? null,
      finishedAt: t.finishedAt ?? null,
      snapshotImportDiagnostic: t.snapshotImportDiagnostic ?? null,
    });
  }

  const totalAttempts = Math.max(attempts.length, (t.reworkCount ?? 0) + (t.retryCount ?? 0) + (t.attemptId ? 1 : 0));
  const firstOutcome = attempts[0]?.outcome ?? (t.reworkCount > 0 ? 'failed' : (t.state ?? null));
  const firstPass = firstOutcome === 'checked' || firstOutcome === 'submitted' || firstOutcome === 'accepted';
  const knownTotal = attempts.some(a => a.totalTokens !== null);
  const totalTokens = knownTotal ? attempts.reduce((acc, a) => acc + (a.totalTokens || 0), 0) : null;
  const totalInputTokens = attempts.some(a => a.inputTokens !== null) ? attempts.reduce((acc, a) => acc + (a.inputTokens || 0), 0) : null;
  const totalCachedTokens = attempts.some(a => a.cachedInputTokens !== null) ? attempts.reduce((acc, a) => acc + (a.cachedInputTokens || 0), 0) : null;
  const totalOutputTokens = attempts.some(a => a.outputTokens !== null) ? attempts.reduce((acc, a) => acc + (a.outputTokens || 0), 0) : null;

  let actualWallMs = null;
  const startCandidates = [
    ...attempts.map(a => a.startedAt).filter(Boolean).map(s => Date.parse(s)),
    ...(t.createdAt ? [Date.parse(t.createdAt)] : []),
    ...(t.startedAt ? [Date.parse(t.startedAt)] : []),
  ].filter(Number.isFinite);
  const endCandidates = [
    ...(t.acceptance?.at ? [Date.parse(t.acceptance.at)] : []),
    ...(t.finishedAt ? [Date.parse(t.finishedAt)] : []),
    ...attempts.map(a => a.finishedAt).filter(Boolean).map(s => Date.parse(s)),
  ].filter(Number.isFinite);
  if (attempts.some(a => a.startedAt) && endCandidates.length) {
    const attemptStarts = attempts.map(a => Date.parse(a.startedAt)).filter(Number.isFinite);
    if (attemptStarts.length) {
      actualWallMs = Math.max(0, Math.max(...endCandidates) - Math.min(...attemptStarts));
    }
  } else if (startCandidates.length && endCandidates.length && attempts.length > 0) {
    actualWallMs = Math.max(0, Math.max(...endCandidates) - Math.min(...startCandidates));
  } else if (Number.isFinite(t.durationMs)) {
    actualWallMs = t.durationMs;
  }

  return {
    attempts,
    totalAttempts,
    reworkCount: Number(t.reworkCount || 0),
    retryCount: Number(t.retryCount || 0),
    firstOutcome,
    firstPass,
    totalTokens,
    totalInputTokens,
    totalCachedTokens,
    totalOutputTokens,
    actualWallMs,
    finalDurationMs: Number.isFinite(t.durationMs) ? t.durationMs : null,
  };
}

export function buildDeliveryTimeline({ team = null, tasks = [], candidates = [], prLinks = [] } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const cands = Array.isArray(candidates) ? candidates : [];
  const latestCand = cands.at(-1) || null;
  const acceptedCount = list.filter(t => t?.state === 'accepted').length;
  const allAccepted = list.length > 0 && acceptedCount === list.length;

  const evalRes = latestCand?.liveGoalEvaluation || latestCand?.goalEvaluation || null;
  const exportPassed = Boolean(
    latestCand
    && latestCand.status !== 'verification_failed'
    && latestCand.integrationCheck?.passed !== false,
  );
  const goalVerified = Boolean(evalRes?.goalPassed);
  const publishedLocal = Boolean(latestCand?.localPublish || team?.lastLocalPublish || team?.lastMerge?.branch);
  const latestPr = Array.isArray(prLinks) && prLinks.length ? prLinks.at(-1) : null;

  return [
    {
      stage: 'member_execution',
      label: '1. 成员执行完成',
      done: allAccepted,
      detail: list.length ? `已验收 ${acceptedCount} / ${list.length} 项任务` : '尚无任务',
      proof: allAccepted ? list.map(t => `${t.title}:${t.acceptance?.snapshotId?.slice(0, 10) || 'no-snap'}`).join(', ') : '',
    },
    {
      stage: 'candidate_export_check',
      label: '2. 导出检查通过',
      done: exportPassed,
      detail: latestCand
        ? (latestCand.integrationCheck
            ? `${latestCand.integrationCheck.id || 'integration'}: ${latestCand.integrationCheck.passed ? '通过' : '失败'}`
            : `候选 ${latestCand.id} 已组装 (${latestCand.commitOid?.slice(0, 10) || 'no-oid'})`)
        : '尚未生成冻结候选',
      proof: latestCand ? `cand=${latestCand.id} tree=${latestCand.treeOid?.slice(0, 10) || ''}` : '',
    },
    {
      stage: 'goal_verified',
      label: '3. 团队目标已验证',
      done: goalVerified,
      detail: evalRes
        ? (goalVerified
            ? `rev.${evalRes.criteriaRevision ?? '?'} 全部必达条件已满足`
            : `缺 ${evalRes.missingMandatory?.length ?? 0} 项必达条件 / 未映射 ${evalRes.unmappedSegments?.length ?? 0} 段`)
        : '尚未冻结或评估目标验收条件',
      proof: evalRes ? `gate=${String(evalRes.gateHash || '').slice(0, 10)}` : '',
    },
    {
      stage: 'actual_publish',
      label: '4. 实际发布',
      done: publishedLocal,
      detail: publishedLocal
        ? `本地分支 ${(latestCand?.localPublish?.branch || team?.lastLocalPublish?.branch || team?.lastMerge?.branch)}${latestPr ? ` · PR #${latestPr.prNumber || '?'}` : '（远端 PR 未合入）'}`
        : '尚未发布本地分支或远端 PR',
      proof: latestCand?.localPublish?.commitOid || team?.lastLocalPublish?.commitOid || '',
    },
  ];
}
