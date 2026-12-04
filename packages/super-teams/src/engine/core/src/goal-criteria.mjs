import { createHash, randomUUID } from 'node:crypto';

const hashText = text => createHash('sha256').update(String(text)).digest('hex');

export function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalJson(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * 将用户原始目标文本拆解为稳定、可追溯的需求原文段落（R2）。
 * 保证每段有意义的原始需求都能追踪到是否存在覆盖条件，避免 AI 拆解静默漏项。
 */
export function extractRequirementSegments(rawGoal) {
  const normalized = String(rawGoal ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const rawChunks = normalized
    .split(/\n+/)
    .flatMap(line => line.split(/(?<=[。！？；;])\s*|(?<=\S)\s+(?=\d+(?:\.(?!\d)|[)）](?!\d)|、(?!\d))\s*)/))
    .map(chunk => chunk.trim().replace(/^(?:[-*•]\s+|\d+(?:\.(?!\d)|[)）](?!\d)|、(?!\d))\s*|\(\d+\)\s*|\[\d+\]\s*)/, '').trim())
    .filter(chunk => chunk.length >= 2);
  const seen = new Set();
  const segments = [];
  for (const text of rawChunks) {
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const id = `seg-${segments.length + 1}`;
    segments.push({ id, text, sha256: hashText(text).slice(0, 16) });
  }
  return segments;
}

function normalizeUnitText(str) {
  return String(str ?? '')
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*(?:毫秒|milliseconds?|msecs?|ms)(?![a-z0-9_])/gi, ' $1ms ')
    .replace(/(\d+(?:\.\d+)?)\s*(?:秒钟|秒|seconds?|secs?|s)(?![a-z0-9_])/gi, ' $1s ')
    .replace(/(\d+(?:\.\d+)?)\s*(?:分钟|分|minutes?|mins?|m)(?![a-z0-9_])/gi, ' $1m ')
    .replace(/(\d+(?:\.\d+)?)\s*(?:小时|时|hours?|hrs?|h)(?![a-z0-9_])/gi, ' $1h ');
}

function normalizeTextForMatch(str) {
  return normalizeUnitText(str).replace(/[\s`'"“”‘’.,;:!?，。；：！？()（）[\]【】]/g, '');
}

function extractNumericTokens(str) {
  const matches = normalizeUnitText(str).match(/\d+(?:\.\d+)?/g);
  return matches ? matches : [];
}

function countTokens(tokens) {
  const counts = new Map();
  for (const tok of tokens) counts.set(tok, (counts.get(tok) ?? 0) + 1);
  return counts;
}

function includesWithAsciiNumericBoundary(haystack, needle) {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const startsAsciiAlnum = /^[a-z0-9]/.test(needle);
  const endsAsciiAlnum = /[a-z0-9]$/.test(needle);
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return false;
    const prev = idx > 0 ? haystack[idx - 1] : '';
    const next = idx + needle.length < haystack.length ? haystack[idx + needle.length] : '';
    const prevOk = !startsAsciiAlnum || !/[a-z0-9.]/.test(prev);
    const nextOk = !endsAsciiAlnum || !/[a-z0-9.]/.test(next);
    if (prevOk && nextOk) return true;
    from = idx + 1;
  }
  return false;
}

function textCoversSegment(candidateText, segmentText) {
  const candNorm = normalizeTextForMatch(candidateText);
  const segNorm = normalizeTextForMatch(segmentText);
  if (!candNorm || !segNorm) return false;
  const segNums = extractNumericTokens(segmentText);
  if (segNums.length > 0) {
    const candCounts = countTokens(extractNumericTokens(candidateText));
    const segCounts = countTokens(segNums);
    for (const [num, needed] of segCounts.entries()) {
      if ((candCounts.get(num) ?? 0) < needed) return false;
    }
  }
  return includesWithAsciiNumericBoundary(candNorm, segNorm);
}

function segmentMatchesCriterion(segment, criterion) {
  // 显式绑定了 sourceSegmentIds 时严格封闭在该列表内，绝不再用文本兜底吞并其他需求段
  if (Array.isArray(criterion.sourceSegmentIds) && criterion.sourceSegmentIds.length > 0) {
    return criterion.sourceSegmentIds.includes(segment.id);
  }
  if (typeof criterion.sourceQuote === 'string' && criterion.sourceQuote.trim()) {
    return textCoversSegment(criterion.sourceQuote, segment.text);
  }
  return textCoversSegment(criterion.requirementText, segment.text);
}

/**
 * 生成筹备期可审阅的目标与验收策略草案，显式暴露所有未覆盖的用户原话段落（R2）。
 */
export function buildCriteriaDraft({ rawGoal, criteria = [], dispositions = [] }) {
  const segments = extractRequirementSegments(rawGoal);
  const segIds = new Set(segments.map(s => s.id));
  const normalizedCriteria = [];
  const seenIds = new Set();

  for (let i = 0; i < criteria.length; i++) {
    const item = criteria[i];
    if (!item || typeof item !== 'object') throw new Error(`Criterion at index ${i} must be an object`);
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `crit-${i + 1}`;
    if (seenIds.has(id)) throw new Error(`Duplicate criterion id: ${id}`);
    seenIds.add(id);
    const requirementText = String(item.requirementText ?? item.title ?? '').trim();
    if (!requirementText) throw new Error(`Criterion ${id} requires non-empty requirementText`);
    const mandatory = item.mandatory !== false;
    const verificationMode = item.verificationMode ?? (item.checkId || item.checkSpec ? 'check' : 'human_signoff');
    if (!['check', 'human_signoff'].includes(verificationMode)) {
      throw new Error(`Criterion ${id} verificationMode must be "check" or "human_signoff"`);
    }
    let sourceSegmentIds = [];
    if (item.sourceSegmentIds !== undefined && item.sourceSegmentIds !== null) {
      if (!Array.isArray(item.sourceSegmentIds)) {
        throw Object.assign(new Error(`Criterion ${id} sourceSegmentIds must be an array`), {
          code: 'INVALID_SOURCE_SEGMENT_ID',
          criterionId: id,
        });
      }
      const cleaned = item.sourceSegmentIds.map(sid => String(sid ?? '').trim());
      const invalid = cleaned.filter(sid => !sid || !segIds.has(sid));
      if (invalid.length > 0) {
        throw Object.assign(
          new Error(`Criterion ${id} references unknown sourceSegmentIds: ${invalid.join(', ')}`),
          { code: 'INVALID_SOURCE_SEGMENT_ID', criterionId: id, invalidSegmentIds: invalid },
        );
      }
      sourceSegmentIds = [...new Set(cleaned)];
    }
    const sourceQuote = typeof item.sourceQuote === 'string' && item.sourceQuote.trim()
      ? item.sourceQuote.trim()
      : null;
    if (item.checkSpec !== undefined && item.checkSpec !== null) {
      if (typeof item.checkSpec !== 'object' || !['node_test', 'command_test'].includes(item.checkSpec.type)) {
        throw new Error(`Criterion ${id} checkSpec must be a behavioral node_test or command_test`);
      }
    }
    if (verificationMode === 'check') {
      const hasBinding = Boolean(
        (typeof item.checkId === 'string' && item.checkId.trim())
        || (item.checkSpec && typeof item.checkSpec === 'object' && ['node_test', 'command_test'].includes(item.checkSpec.type))
        || (typeof item.taskId === 'string' && item.taskId.trim())
      );
      if (!hasBinding) {
        throw new Error(`Criterion ${id} with verificationMode="check" must specify checkId, behavioral checkSpec, or taskId`);
      }
    }
    normalizedCriteria.push({
      id,
      requirementText,
      mandatory,
      verificationMode,
      sourceSegmentIds,
      sourceQuote,
      checkId: typeof item.checkId === 'string' && item.checkId.trim() ? item.checkId.trim() : null,
      checkSpec: item.checkSpec ?? null,
      taskId: typeof item.taskId === 'string' && item.taskId.trim() ? item.taskId.trim() : null,
      signoffRole: typeof item.signoffRole === 'string' && item.signoffRole.trim() ? item.signoffRole.trim() : (verificationMode === 'human_signoff' ? 'maintainer' : null),
    });
  }

  const segTextById = new Map(segments.map(s => [s.id, s.text]));
  const dispMap = new Map();
  for (const d of dispositions ?? []) {
    if (!d || typeof d.segmentId !== 'string' || !segIds.has(d.segmentId)) continue;
    if (!['deferred', 'out_of_scope', 'merged_into_criterion'].includes(d.action)) {
      throw new Error(`Invalid disposition action for ${d.segmentId}: ${d.action}`);
    }
    if (typeof d.reason !== 'string' || !d.reason.trim()) {
      throw new Error(`Disposition for ${d.segmentId} requires a non-empty reason`);
    }
    let targetCriterionId = null;
    if (d.action === 'merged_into_criterion') {
      targetCriterionId = typeof d.criterionId === 'string' ? d.criterionId.trim() : '';
      if (!targetCriterionId || !seenIds.has(targetCriterionId)) {
        const segText = segTextById.get(d.segmentId) ?? d.segmentId;
        throw Object.assign(
          new Error(`Disposition merged_into_criterion for segment ${d.segmentId} ("${segText}") references unknown criterionId "${targetCriterionId || '(empty)'}"`),
          {
            code: 'INVALID_DISPOSITION_CRITERION',
            segmentId: d.segmentId,
            segmentText: segText,
            criterionId: targetCriterionId || null,
          },
        );
      }
    }
    dispMap.set(d.segmentId, {
      segmentId: d.segmentId,
      action: d.action,
      reason: d.reason.trim(),
      ...(targetCriterionId ? { criterionId: targetCriterionId } : (d.criterionId ? { criterionId: String(d.criterionId).trim() } : {})),
    });
  }

  const unmappedSegments = [];
  const mappedSegments = [];
  for (const seg of segments) {
    const matchedBy = normalizedCriteria.filter(c => segmentMatchesCriterion(seg, c)).map(c => c.id);
    const disp = dispMap.get(seg.id) ?? null;
    if (matchedBy.length > 0 || disp) {
      mappedSegments.push({ ...seg, matchedCriteriaIds: matchedBy, disposition: disp });
    } else {
      unmappedSegments.push({ ...seg, warning: '该段用户原话尚未映射到任何必达/选做条件，也未记录明确处置说明' });
    }
  }

  const gateMaterial = canonicalJson({
    rawGoal: String(rawGoal ?? '').trim(),
    criteria: normalizedCriteria,
    dispositions: [...dispMap.values()],
  });
  const gateHash = hashText(JSON.stringify(gateMaterial));

  return {
    rawGoal: String(rawGoal ?? '').trim(),
    segments,
    mappedSegments,
    unmappedSegments,
    criteria: normalizedCriteria,
    dispositions: [...dispMap.values()],
    gateHash,
  };
}

/**
 * 显式冻结目标和验收策略，生成递增的不可变 criteriaRevision（R2）。
 */
export function freezeGoalCriteria({
  teamId,
  rawGoal,
  criteria = [],
  dispositions = [],
  confirmedBy,
  priorRevision = 0,
  allowUnmappedDraft = false,
}) {
  if (typeof confirmedBy !== 'string' || !confirmedBy.trim()) {
    throw new Error('Freezing goal criteria requires a non-empty confirmedBy identity');
  }
  const draft = buildCriteriaDraft({ rawGoal, criteria, dispositions });
  if (!allowUnmappedDraft && draft.unmappedSegments.length > 0) {
    // 仍允许冻结并在工作台暴露未处置原文，但明确标记 hasUnmappedRequirements=true，目标门禁无法自动变绿
  }
  const revision = Number.isInteger(priorRevision) && priorRevision >= 0 ? priorRevision + 1 : 1;
  return {
    id: randomUUID(),
    teamId,
    revision,
    ...draft,
    hasUnmappedRequirements: draft.unmappedSegments.length > 0,
    confirmedBy: confirmedBy.trim(),
    confirmedAt: new Date().toISOString(),
  };
}

const ALLOWED_BEHAVIORAL_EVIDENCE_STATUSES = new Set(['passed', 'ok', 'verified']);

/**
 * 校验单条行为测试证据是否构成有效通过（R2：空测试、跳过、neutral、非行为检查、缺 commit/snapshot 绑定均不满足必达项）。
 */
export function isValidBehavioralEvidence(evidence, expectedCommitOid = null) {
  if (!evidence || typeof evidence !== 'object') return false;
  if (evidence.type !== undefined && evidence.type !== null && !['node_test', 'command_test'].includes(evidence.type)) {
    return false;
  }
  if (evidence.passed !== true) return false;
  const status = String(evidence.status ?? 'passed').toLowerCase();
  if (!ALLOWED_BEHAVIORAL_EVIDENCE_STATUSES.has(status)) {
    return false;
  }
  if (typeof evidence.testsRun === 'number' && evidence.testsRun <= 0) return false;
  if (expectedCommitOid) {
    if (evidence.commitOid) {
      if (evidence.commitOid !== expectedCommitOid) return false;
    } else if (!(evidence.taskId && evidence.snapshotId)) {
      return false;
    }
  }
  return true;
}

function normalizeCheckPath(p) {
  return String(p ?? '').trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

export function matchesCheckSpec(evidence, checkSpec = null) {
  if (!checkSpec) return true;
  if (!evidence || typeof evidence !== 'object') return false;
  if (checkSpec.type && evidence.type && evidence.type !== checkSpec.type) return false;
  if (checkSpec.path && checkSpec.path !== '.') {
    if (normalizeCheckPath(evidence.path) !== normalizeCheckPath(checkSpec.path)) return false;
  }
  if (checkSpec.type === 'command_test') {
    const evCmd = evidence.command ?? evidence.evidence?.command;
    if (checkSpec.command && evCmd && String(evCmd).toLowerCase() !== String(checkSpec.command).trim().toLowerCase()) {
      return false;
    }
    if (Array.isArray(checkSpec.args)) {
      const evArgs = evidence.args ?? evidence.evidence?.args;
      if (Array.isArray(evArgs) && JSON.stringify(evArgs) !== JSON.stringify(checkSpec.args)) {
        return false;
      }
    }
  }
  if (checkSpec.type === 'node_test') {
    const evSrc = evidence.sourceId ?? evidence.evidence?.sourceId;
    const evSha = evidence.scriptSha256 ?? evidence.evidence?.scriptSha256;
    if (checkSpec.sourceId && evSrc && evSrc !== checkSpec.sourceId) return false;
    if (checkSpec.sha256 && evSha && evSha !== checkSpec.sha256) return false;
  }
  return true;
}

function verifyTaskBehavioralRecord({ task, candidate = null, requiredCheckId = null, checkSpec = null }) {
  if (!task) {
    return { ok: false, status: 'missing_behavioral_evidence', reason: '绑定的责任任务不存在', detail: { taskState: 'missing' } };
  }
  const includedInCandidate = !candidate
    || (candidate.entries ?? []).some(e => e.taskId === task.id && e.snapshotId === task?.acceptance?.snapshotId);
  if (!includedInCandidate) {
    return {
      ok: false,
      status: 'task_not_in_candidate',
      reason: `责任任务 ${task.title || task.id} 未纳入当前候选或快照已过期`,
      detail: { taskId: task.id, taskState: task.state },
    };
  }
  if (task.state !== 'accepted' || task.acceptance?.acknowledgeHostFailure === true) {
    return {
      ok: false,
      status: 'task_not_accepted',
      reason: task.acceptance?.acknowledgeHostFailure === true
        ? `责任任务 ${task.title || task.id} 存在宿主失败例外验收，不能自动充当行为证明`
        : `责任任务 ${task.title || task.id} 当前状态为 ${task.state}，尚未完成验收`,
      detail: { taskId: task.id, taskState: task.state },
    };
  }
  if (task.verification?.artifactOnly === true || task.verification?.passed !== true || task.verification?.status !== 'passed') {
    return {
      ok: false,
      status: 'missing_behavioral_evidence',
      reason: `责任任务 ${task.title || task.id} 缺少真实通过的行为检查记录`,
      detail: { taskId: task.id, taskState: task.state, artifactOnly: Boolean(task.verification?.artifactOnly) },
    };
  }

  const execChecks = Array.isArray(task.verification?.checks) ? task.verification.checks : null;
  if (execChecks !== null) {
    const behavioralExecuted = execChecks.filter(c => c && (c.type === 'node_test' || c.type === 'command_test'));
    const matching = behavioralExecuted.find(c => {
      if (requiredCheckId && c.id !== requiredCheckId) return false;
      const evObj = { ...c, taskId: task.id, snapshotId: task.acceptance?.snapshotId ?? null };
      if (!isValidBehavioralEvidence(evObj, null)) return false;
      if (checkSpec && !matchesCheckSpec(evObj, checkSpec)) return false;
      return true;
    });
    if (matching) {
      return {
        ok: true,
        status: 'verified_by_task',
        evidenceSource: 'task_check',
        detail: {
          taskId: task.id,
          snapshotId: task.acceptance?.snapshotId ?? null,
          checkId: matching.id ?? null,
          checkType: matching.type,
          path: matching.path ?? null,
        },
      };
    }
    return {
      ok: false,
      status: requiredCheckId ? 'missing_check_evidence' : 'missing_behavioral_evidence',
      reason: requiredCheckId
        ? `责任任务 ${task.title || task.id} 的实测记录中未包含通过的检查 "${requiredCheckId}"`
        : `责任任务 ${task.title || task.id} 的实测记录中未包含匹配的行为测试`,
      detail: { taskId: task.id, taskState: task.state, requiredCheckId: requiredCheckId ?? null },
    };
  }

  // 无 verification.checks 数组仅在兼容旧单测 mock（无 requiredCheckId）时按任务声明 + verification.passed 判断
  const declaredBehavioral = (Array.isArray(task.checks) ? task.checks : []).filter(c => c && (c.type === 'node_test' || c.type === 'command_test'));
  const mockMatch = declaredBehavioral.find(c => {
    if (requiredCheckId && c.id !== requiredCheckId) return false;
    if (checkSpec && !matchesCheckSpec(c, checkSpec)) return false;
    return true;
  });
  if (mockMatch) {
    return {
      ok: true,
      status: 'verified_by_task',
      evidenceSource: 'task_check',
      detail: { taskId: task.id, snapshotId: task.acceptance?.snapshotId ?? null, checkId: mockMatch.id ?? null },
    };
  }
  return {
    ok: false,
    status: 'missing_behavioral_evidence',
    reason: `责任任务 ${task.title || task.id} 缺少符合条件的行为检查`,
    detail: { taskId: task.id, taskState: task.state },
  };
}

/**
 * 按 R2 + R7 对给定候选评估全部必达/选做目标条件。
 * 区分：可供审阅（部分成果）、目标已验收（全必达满足且无未处置原话）、远端合入（由外部核实）。
 */
export function evaluateGoalCriteria({
  frozenCriteria,
  candidate = null,
  tasks = [],
  checkEvidence = {},
  signoffs = [],
}) {
  const candidateId = candidate?.id ?? null;
  const commitOid = candidate?.commitOid ?? null;
  const taskById = new Map((tasks ?? []).map(t => [t.id, t]));
  const evidenceMap = checkEvidence && typeof checkEvidence === 'object' ? checkEvidence : {};
  const lookupEvidence = key => (key && Object.hasOwn(evidenceMap, key) ? evidenceMap[key] : null);
  const signoffByCriterion = new Map();
  for (const s of signoffs ?? []) {
    if (!s || typeof s.criterionId !== 'string' || typeof s.signer !== 'string' || !s.signer.trim()) continue;
    // 当针对具体候选评估时，人工签认必须明确绑定该 candidateId，防止无作用域签认跨候选沿用
    if (candidateId && s.candidateId !== candidateId) continue;
    if (frozenCriteria?.revision && s.criteriaRevision !== frozenCriteria.revision) continue;
    signoffByCriterion.set(s.criterionId, s);
  }

  if (!frozenCriteria) {
    return {
      criteriaRevision: null,
      gateHash: null,
      goalPassed: false,
      readyForReview: Boolean(candidate),
      readyToRequestMerge: false,
      unmappedSegments: [],
      missingMandatory: [{ id: 'criteria-unfrozen', reason: '目标与验收策略尚未显式冻结' }],
      itemResults: [],
    };
  }

  const itemResults = [];
  const missingMandatory = [];

  for (const crit of frozenCriteria.criteria ?? []) {
    let satisfied = false;
    let status = 'missing';
    let evidenceSource = 'none';
    let reason = null;
    let detail = null;

    if (crit.verificationMode === 'human_signoff') {
      const signoff = signoffByCriterion.get(crit.id);
      if (signoff) {
        satisfied = true;
        status = 'signed_off';
        evidenceSource = 'human_signoff';
        detail = { signer: signoff.signer, at: signoff.at, note: signoff.note ?? null, candidateId: signoff.candidateId ?? null };
      } else {
        status = 'awaiting_signoff';
        reason = `需要 ${crit.signoffRole ?? 'maintainer'} 签署人工确认`;
        detail = { requiredRole: crit.signoffRole ?? 'maintainer' };
      }
    } else if (crit.verificationMode === 'check') {
      const hasTaskId = typeof crit.taskId === 'string' && crit.taskId.trim().length > 0;
      const hasCheckId = typeof crit.checkId === 'string' && crit.checkId.trim().length > 0;
      const hasCheckSpec = Boolean(crit.checkSpec && typeof crit.checkSpec === 'object');

      if (!hasTaskId && !hasCheckId && !hasCheckSpec) {
        status = 'missing_check_binding';
        reason = '检查型要求未绑定 taskId、checkId 或 checkSpec';
      } else if (hasTaskId && hasCheckId) {
        // 交集校验：既要求 taskId 已在候选内验收，又要求显式 checkId 有真实有效通过证据
        const task = taskById.get(crit.taskId);
        const taskCheck = verifyTaskBehavioralRecord({
          task,
          candidate,
          requiredCheckId: crit.checkId,
          checkSpec: crit.checkSpec,
        });
        if (taskCheck.ok) {
          satisfied = true;
          status = 'verified';
          evidenceSource = 'task_check';
          detail = taskCheck.detail;
        } else {
          // 若任务本身已在候选内验收通过（或仅缺指定 checkId），检查是否由同候选关联的 checkId 证据证明
          const baseTaskGate = verifyTaskBehavioralRecord({ task, candidate, requiredCheckId: null, checkSpec: null });
          const directEv = lookupEvidence(crit.checkId);
          const taskScopeOk = directEv && (!directEv.taskId || directEv.taskId === crit.taskId);
          if (directEv?.status === 'ambiguous_check_id') {
            status = 'ambiguous_check_id';
            reason = `checkId "${crit.checkId}" 在多个任务中重复定义，无法唯一归属`;
            detail = directEv;
          } else if (baseTaskGate.ok && directEv && taskScopeOk && isValidBehavioralEvidence(directEv, commitOid) && matchesCheckSpec(directEv, crit.checkSpec)) {
            satisfied = true;
            status = 'verified';
            evidenceSource = directEv.taskId ? 'task_check' : 'integration_check';
            detail = directEv;
          } else {
            status = baseTaskGate.ok
              ? (directEv ? 'check_failed_or_stale' : 'missing_check_evidence')
              : baseTaskGate.status;
            reason = baseTaskGate.ok
              ? `检查 "${crit.checkId}" 未通过或缺失有效证据（不回退到任务内的其他检查）`
              : baseTaskGate.reason;
            detail = directEv ?? taskCheck.detail;
          }
        }
      } else if (hasCheckId) {
        const directEv = lookupEvidence(crit.checkId);
        if (directEv?.status === 'ambiguous_check_id') {
          status = 'ambiguous_check_id';
          reason = `checkId "${crit.checkId}" 存在跨任务冲突，需显式绑定 taskId`;
          detail = directEv;
        } else if (directEv) {
          if (isValidBehavioralEvidence(directEv, commitOid) && matchesCheckSpec(directEv, crit.checkSpec)) {
            satisfied = true;
            status = 'verified';
            evidenceSource = directEv.taskId ? 'task_check' : 'integration_check';
            detail = directEv;
          } else {
            const st = directEv.status ? String(directEv.status).toLowerCase() : '';
            status = ['skipped', 'neutral'].includes(st) ? `rejected_${st}` : 'check_failed_or_stale';
            reason = `检查 "${crit.checkId}" 未通过、已跳过或与当前候选不匹配`;
            detail = directEv;
          }
        } else {
          status = 'missing_check_evidence';
          reason = `未找到检查 "${crit.checkId}" 的通过证据`;
          detail = { checkId: crit.checkId };
        }
      } else if (hasTaskId) {
        const task = taskById.get(crit.taskId);
        const taskCheck = verifyTaskBehavioralRecord({
          task,
          candidate,
          requiredCheckId: null,
          checkSpec: crit.checkSpec,
        });
        if (taskCheck.ok) {
          satisfied = true;
          status = taskCheck.status;
          evidenceSource = taskCheck.evidenceSource;
          detail = taskCheck.detail;
        } else {
          status = taskCheck.status;
          reason = taskCheck.reason;
          detail = taskCheck.detail;
        }
      } else {
        // 仅有 checkSpec：按 criterion id 查找对应的独立验证证据
        const directEv = lookupEvidence(crit.id);
        if (directEv && isValidBehavioralEvidence(directEv, commitOid) && matchesCheckSpec(directEv, crit.checkSpec)) {
          satisfied = true;
          status = 'verified';
          evidenceSource = directEv.taskId ? 'task_check' : 'integration_check';
          detail = directEv;
        } else {
          status = directEv ? 'check_failed_or_stale' : 'missing_check_evidence';
          reason = `缺少匹配 checkSpec 的行为检查通过证据 (${crit.id})`;
          detail = directEv ?? { checkSpec: crit.checkSpec };
        }
      }
    } else {
      status = 'invalid_verification_mode';
      reason = `不支持的 verificationMode: ${String(crit.verificationMode)}`;
    }

    itemResults.push({
      id: crit.id,
      requirementText: crit.requirementText,
      mandatory: crit.mandatory,
      verificationMode: crit.verificationMode,
      satisfied,
      status,
      evidenceSource,
      ...(reason ? { reason } : {}),
      detail,
    });

    if (crit.mandatory && !satisfied) {
      missingMandatory.push({
        id: crit.id,
        requirementText: crit.requirementText,
        status,
        reason: reason ?? status,
        detail,
      });
    }
  }

  const validCritIds = new Set((frozenCriteria.criteria ?? []).map(c => c.id));
  for (const disp of frozenCriteria.dispositions ?? []) {
    if (disp?.action === 'merged_into_criterion' && (!disp.criterionId || !validCritIds.has(disp.criterionId))) {
      missingMandatory.push({
        id: `invalid-disposition-${disp.segmentId || 'unknown'}`,
        requirementText: `Disposition merged_into_criterion for ${disp.segmentId} references unknown criterion "${disp.criterionId ?? ''}"`,
        status: 'invalid_disposition_criterion',
        detail: disp,
      });
    }
  }

  const unmappedSegments = frozenCriteria.unmappedSegments ?? [];
  const goalPassed = unmappedSegments.length === 0 && missingMandatory.length === 0 && (frozenCriteria.criteria?.length ?? 0) > 0;

  return {
    criteriaRevision: frozenCriteria.revision,
    gateHash: frozenCriteria.gateHash,
    goalPassed,
    readyForReview: Boolean(candidate),
    readyToRequestMerge: Boolean(candidate && goalPassed),
    unmappedSegments,
    missingMandatory,
    itemResults,
  };
}
