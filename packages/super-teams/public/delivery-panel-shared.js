// Shared pure UI state/formatting helpers synchronized across Codex & DeepSeek Harness workbenches.
export function splitGoalLines(goal) {
  const parts = String(goal || '')
    .split(/[。！？\r\n]+/)
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length ? parts.join('\n') : '完成目标验收条文';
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
        const byText = pool.find(t => (t.title && line.includes(t.title)) || (t.goal && t.goal.includes(line)));
        const bound = byText || pool[idx % pool.length];
        return {
          id: `c-${idx + 1}`,
          requirementText: line,
          mandatory: true,
          verificationMode: 'check',
          taskId: bound.id,
        };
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

export function formatGovernanceSummary(budget = {}) {
  const b = budget || {};
  const cfg = b.config || {};
  const usedTokens = Number(b.totalTokens || 0);
  const softLimit = cfg.maxTeamTokensSoft ? Number(cfg.maxTeamTokensSoft) : null;
  const pct = softLimit ? Math.min(100, Math.round((usedTokens / softLimit) * 100)) : 0;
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
