import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson } from './goal-criteria.mjs';
import { redactSecretsInText } from './process-isolation.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
const hashText = text => createHash('sha256').update(String(text)).digest('hex');

function normalizeScopePrefix(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!cleaned) return '';
  if (cleaned === '.' || cleaned === '*' || cleaned === '**') return '*';
  return cleaned.replace(/(?:\/\*+)+$/, '') || '*';
}

function pathMatchesWriteScopesStrict(relPath, writeScopes = []) {
  if (!Array.isArray(writeScopes) || !writeScopes.length) return true;
  const normFile = normalizeScopePrefix(relPath);
  if (!normFile || normFile === '*') return false;
  return writeScopes.some(scope => {
    const normScope = normalizeScopePrefix(scope);
    if (!normScope) return false;
    if (normScope === '*' || normFile === normScope) return true;
    return normFile.startsWith(`${normScope}/`);
  });
}

function boundedUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * 计算尝试代次的前像哈希，锁定基线提交、实际起点、依赖版本与检查点来源。
 */
export function computeAttemptPreimageHash({
  taskId,
  baseCommit = null,
  attemptStartCommit = null,
  dependencyVersions = [],
  checkpointId = null,
} = {}) {
  const normalizedDeps = Array.isArray(dependencyVersions)
    ? dependencyVersions
        .map(d => ({ id: String(d?.id ?? ''), snapshotId: d?.snapshotId ? String(d.snapshotId) : null }))
        .sort((a, b) => a.id.localeCompare(b.id))
    : [];
  const payload = canonicalJson({
    taskId: String(taskId ?? ''),
    baseCommit: baseCommit ? String(baseCommit) : null,
    attemptStartCommit: attemptStartCommit ? String(attemptStartCommit) : null,
    dependencyVersions: normalizedDeps,
    checkpointId: checkpointId ? String(checkpointId) : null,
  });
  return hashText(JSON.stringify(payload));
}

/**
 * 计算验证产物的确定性摘要，覆盖文件清单、候选树、补丁校验和及主结果摘要。
 */
export function computeArtifactDigest({
  files = [],
  candidateTree = null,
  patchSha256 = null,
  resultSha256 = null,
} = {}) {
  const fileMap = new Map();
  if (Array.isArray(files)) {
    for (const f of files) {
      const p = String(f?.path ?? '').replaceAll('\\', '/');
      if (!fileMap.has(p)) {
        fileMap.set(p, {
          path: p,
          sha256: f?.sha256 ? String(f.sha256) : null,
          bytes: Number.isFinite(f?.bytes) ? Number(f.bytes) : null,
        });
      }
    }
  }
  const normalizedFiles = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const payload = canonicalJson({
    files: normalizedFiles,
    candidateTree: candidateTree ? String(candidateTree) : null,
    patchSha256: patchSha256 ? String(patchSha256) : null,
    resultSha256: resultSha256 ? String(resultSha256) : null,
  });
  return hashText(JSON.stringify(payload));
}

/**
 * 计算团队候选的代次台账总摘要（Fencing Hash），防止多任务拼装出现隐性旧代次混入。
 */
export function computeFencingHash(fencingLedger = []) {
  const entries = (Array.isArray(fencingLedger) ? fencingLedger : [])
    .map(item => ({
      taskId: String(item?.taskId ?? ''),
      snapshotId: item?.snapshotId ? String(item.snapshotId) : null,
      attemptId: item?.attemptId ? String(item.attemptId) : null,
      attemptGeneration: Number.isInteger(item?.attemptGeneration) ? item.attemptGeneration : null,
      preimageHash: item?.preimageHash ? String(item.preimageHash) : null,
      artifactDigest: item?.artifactDigest ? String(item.artifactDigest) : null,
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  return hashText(JSON.stringify(canonicalJson(entries)));
}

/**
 * 对尝试失败进行严谨分类：严格区分可重试宿主错误、可触发模型能力升级的验证失败与必须 fail-closed 的越权/超时/中断。
 */
export function classifyAttemptFailure({
  result = null,
  verification = null,
  error = null,
  durationTimedOut = false,
  breakerTripped = false,
} = {}) {
  const errMsg = redactSecretsInText(String(error?.message ?? error ?? result?.error ?? ''));
  const checks = Array.isArray(verification?.checks) ? verification.checks : [];
  const hasWriteScopeGuardFail = checks.some(c => c?.type === 'write_scope_guard' && c?.passed === false)
    || /Write scope violation|symbolic links? and directory junctions? are forbidden|hardlink/i.test(errMsg);

  if (hasWriteScopeGuardFail) {
    return {
      category: 'write_scope_violation',
      retryable: false,
      escalatable: false,
      reason: errMsg || 'write_scope_guard violation forbids retry',
    };
  }
  if (durationTimedOut || String(result?.error ?? '').startsWith('budget_exceeded:duration')) {
    return {
      category: 'timeout',
      retryable: false,
      escalatable: false,
      reason: errMsg || 'attempt exceeded duration budget',
    };
  }
  if (breakerTripped) {
    return {
      category: 'breaker_tripped',
      retryable: false,
      escalatable: false,
      reason: errMsg || 'same-error circuit breaker tripped',
    };
  }
  if (/POOL_TAMPERED|CREDENTIAL_FILE_IN_CACHE|SECRET_ENV_FORBIDDEN/i.test(errMsg)) {
    return {
      category: 'security_violation',
      retryable: false,
      escalatable: false,
      reason: errMsg,
    };
  }
  if (result?.status === 'interrupted' || /interrupted|aborted/i.test(String(result?.status ?? ''))) {
    return {
      category: 'interrupted',
      retryable: false,
      escalatable: false,
      reason: errMsg || 'host turn interrupted (does not count toward model escalation)',
    };
  }
  if (verification && verification.passed === false) {
    return {
      category: 'verification_failed',
      retryable: true,
      escalatable: true,
      reason: errMsg || verification.error || 'behavioral or artifact verification failed',
    };
  }
  if (result?.status === 'completed' && !verification) {
    return {
      category: 'verification_failed',
      retryable: true,
      escalatable: true,
      reason: errMsg || 'verification failed after host turn completed',
    };
  }
  if (result?.status === 'failed') {
    return {
      category: 'host_error',
      retryable: true,
      escalatable: false,
      reason: errMsg || 'host execution returned failed status',
    };
  }
  return {
    category: 'unknown',
    retryable: false,
    escalatable: false,
    reason: errMsg || 'unresolved or unknown failure',
  };
}

function extractFailureExcerptLines(previewText = '') {
  const lines = String(previewText ?? '').split(/\r?\n/);
  const picked = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:not ok\b|✖|FAIL\b|AssertionError|Error:|TypeError:|ReferenceError:|SyntaxError:|expected\b|actual\b|-\s*expected|\+\s*actual)/i.test(trimmed) || picked.length > 0 && picked.length < 4 && /expected|actual|assert/i.test(trimmed)) {
      picked.push(redactSecretsInText(trimmed).slice(0, 220));
      if (picked.length >= 6) break;
    }
  }
  if (!picked.length) {
    const firstNonEmpty = lines.map(l => l.trim()).find(Boolean);
    if (firstNonEmpty) picked.push(redactSecretsInText(firstNonEmpty).slice(0, 220));
  }
  return picked;
}

/**
 * 从验证结果中提取最小脱敏失败断言摘要，严禁将完整终端日志灌入下轮尝试。
 */
export function extractMinimalFailureDigest({
  verification = null,
  error = null,
  maxBytes = 1500,
} = {}) {
  const cap = Number.isInteger(maxBytes) && maxBytes >= 128 ? Math.min(maxBytes, 4096) : 1500;
  const failedChecks = (Array.isArray(verification?.checks) ? verification.checks : []).filter(c => c && c.passed === false);
  const parts = [];
  if (failedChecks.length) {
    for (const chk of failedChecks.slice(0, 4)) {
      const target = chk.path ?? chk.command ?? '.';
      const exitStr = Number.isInteger(chk.evidence?.exitCode) ? ` exit=${chk.evidence.exitCode}` : '';
      const header = `[${chk.type}] ${target}${exitStr}: ${redactSecretsInText(String(chk.error ?? 'failed')).slice(0, 240)}`;
      parts.push(header);
      const stderrLines = extractFailureExcerptLines(chk.evidence?.output?.stderr?.preview);
      const stdoutLines = extractFailureExcerptLines(chk.evidence?.output?.stdout?.preview);
      const mergedLines = [...new Set([...stderrLines, ...stdoutLines])].slice(0, 4);
      for (const l of mergedLines) {
        parts.push(`  ${l}`);
      }
    }
  } else if (error || verification?.error) {
    parts.push(`[failure] ${redactSecretsInText(String(error?.message ?? error ?? verification?.error)).slice(0, 400)}`);
  }
  if (!parts.length) return '';
  return boundedUtf8(parts.join('\n'), cap);
}

/**
 * 构建绑定 `(taskId, baseCommit, candidateTree, patchSha256)` 的不可变安全检查点记录。
 */
export function buildSafeCheckpointRecord({
  taskId,
  attemptId,
  attemptGeneration,
  baseCommit,
  candidateTree,
  patchFile,
  patchSha256,
  changedPaths = [],
} = {}) {
  if (!taskId || !SHA256_RE.test(patchSha256 ?? '') || !baseCommit || !candidateTree) {
    throw new Error('Invalid inputs for safe checkpoint record');
  }
  const cleanChanged = [...new Set((Array.isArray(changedPaths) ? changedPaths : []).map(p => String(p).replaceAll('\\', '/')))].sort();
  const contentMaterial = canonicalJson({
    taskId: String(taskId),
    baseCommit: String(baseCommit),
    candidateTree: String(candidateTree),
    patchSha256: String(patchSha256),
  });
  return {
    checkpointId: `cp-${randomUUID().slice(0, 12)}`,
    taskId: String(taskId),
    attemptId: String(attemptId ?? ''),
    attemptGeneration: Number.isInteger(attemptGeneration) ? attemptGeneration : 0,
    baseCommit: String(baseCommit),
    candidateTree: String(candidateTree),
    patchFile: patchFile ? String(patchFile) : null,
    patchSha256: String(patchSha256),
    changedPaths: cleanChanged,
    contentSha256: hashText(JSON.stringify(contentMaterial)),
    createdAt: new Date().toISOString(),
  };
}

/**
 * 在新代次重放检查点前原子校验任务归属、基线一致、内容哈希及当前 writeScopes 合规性。
 */
export function verifySafeCheckpointRecord(checkpoint, { taskId, baseCommit, writeScopes = null } = {}) {
  if (!checkpoint || typeof checkpoint !== 'object') {
    return { valid: false, reason: 'missing_checkpoint' };
  }
  if (checkpoint.taskId !== String(taskId ?? '')) {
    return { valid: false, reason: 'checkpoint_task_mismatch' };
  }
  if (!checkpoint.baseCommit || checkpoint.baseCommit !== baseCommit) {
    return { valid: false, reason: 'checkpoint_base_commit_drift' };
  }
  if (!SHA256_RE.test(checkpoint.patchSha256 ?? '') || !SHA256_RE.test(checkpoint.contentSha256 ?? '')) {
    return { valid: false, reason: 'checkpoint_invalid_digest' };
  }
  const expectedContentSha = hashText(JSON.stringify(canonicalJson({
    taskId: checkpoint.taskId,
    baseCommit: checkpoint.baseCommit,
    candidateTree: checkpoint.candidateTree,
    patchSha256: checkpoint.patchSha256,
  })));
  if (expectedContentSha !== checkpoint.contentSha256) {
    return { valid: false, reason: 'checkpoint_content_sha_mismatch' };
  }
  if (Array.isArray(writeScopes) && writeScopes.length > 0) {
    const outOfScope = (checkpoint.changedPaths ?? []).filter(p => !pathMatchesWriteScopesStrict(p, writeScopes));
    if (outOfScope.length > 0) {
      return { valid: false, reason: `checkpoint_write_scope_narrowed:${outOfScope.join(',')}` };
    }
  }
  return { valid: true };
}

/**
 * 事务内代次/前像/产物摘要强一致性校验。
 */
export function assertFencingMatch({ actual = {}, expected = {}, context = 'operation' } = {}) {
  if (expected.revision !== undefined && actual.revision !== expected.revision) {
    throw Object.assign(
      new Error(`Task revision changed during ${context} (expected=${expected.revision}, actual=${actual.revision})`),
      { code: 'STALE_TASK_REVISION', expected: expected.revision, actual: actual.revision },
    );
  }
  if (expected.attemptId !== undefined && actual.attemptId !== expected.attemptId) {
    throw Object.assign(
      new Error(`Attempt ID drifted during ${context} (expected=${expected.attemptId}, actual=${actual.attemptId})`),
      { code: 'STALE_ATTEMPT_ID', expected: expected.attemptId, actual: actual.attemptId },
    );
  }
  if (expected.attemptGeneration !== undefined && actual.attemptGeneration !== expected.attemptGeneration) {
    throw Object.assign(
      new Error(`Attempt generation stale during ${context} (expected=${expected.attemptGeneration}, actual=${actual.attemptGeneration})`),
      { code: 'STALE_ATTEMPT_GENERATION', expected: expected.attemptGeneration, actual: actual.attemptGeneration },
    );
  }
  if (expected.preimageHash !== undefined && actual.preimageHash !== expected.preimageHash) {
    throw Object.assign(
      new Error(`Attempt preimageHash mismatch during ${context}`),
      { code: 'ACCEPTANCE_PREIMAGE_MISMATCH', expected: expected.preimageHash, actual: actual.preimageHash },
    );
  }
  if (expected.artifactDigest !== undefined && actual.artifactDigest !== expected.artifactDigest) {
    throw Object.assign(
      new Error(`Artifact digest mismatch during ${context}`),
      { code: 'ARTIFACT_DIGEST_MISMATCH', expected: expected.artifactDigest, actual: actual.artifactDigest },
    );
  }
  return true;
}

function normalizePosixRel(p) {
  return String(p ?? '').trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
}

function readSmallTextSafe(filePath, maxBytes = 16384) {
  if (typeof filePath !== 'string' || !filePath) return '';
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return '';
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function extractOffendingRepoFile(combinedText, writeScopes = []) {
  const candidates = [];
  const normText = String(combinedText ?? '').replaceAll('\\', '/');
  // Look for files inside temp export dir (verify-export-<uuid>/<relPath>) or Require stack lines
  const exportRe = /verify-export-[0-9a-f-]+\/([^\s:'"()\[\]\r\n]+?\.(?:cjs|mjs|js|ts|jsx|tsx))(?::\d+(?::\d+)?)?/gi;
  for (const m of normText.matchAll(exportRe)) {
    const rel = normalizePosixRel(m[1]);
    if (rel && !rel.startsWith('node_modules/') && !rel.startsWith('dependencies/')) {
      candidates.push(rel);
    }
  }
  if (candidates.length === 0) {
    const reqStackRe = /(?:^|\n)\s*-\s+(?:[A-Za-z]:)?(?:\/[^\s\r\n]+?\/)?([^\s:'"()\[\]\r\n]+?\.(?:cjs|mjs|js|ts|jsx|tsx))\b/g;
    for (const m of normText.matchAll(reqStackRe)) {
      const rel = normalizePosixRel(m[1]);
      if (rel && !rel.startsWith('node_modules/') && !rel.startsWith('dependencies/')) {
        candidates.push(rel);
      }
    }
  }
  if (candidates.length > 0) return candidates[0];
  if (Array.isArray(writeScopes) && writeScopes.length === 1) {
    const sc = normalizePosixRel(writeScopes[0]);
    if (sc && sc !== '*' && !sc.includes('*') && /\.[A-Za-z0-9]+$/.test(sc)) {
      return sc;
    }
  }
  return null;
}

/**
 * 诊断 git-worktree 干净导出验收时是否因误导入临时快照目录 `dependencies/<id>/artifacts/...` 导致模块缺失。
 * 仅在缺失路径确定属于本次引擎物化的快照文件且存在对应工作树交付路径时返回结构化定位，避免误导普通缺包错误。
 */
export function diagnoseSnapshotImportFailure({ task = null, errorMessage = '', verification = null } = {}) {
  if (!task || task.workspaceMode !== 'git-worktree') return null;

  const chunks = [String(errorMessage ?? ''), String(verification?.error ?? '')];
  for (const chk of Array.isArray(verification?.checks) ? verification.checks : []) {
    if (!chk || chk.passed !== false) continue;
    if (chk.error) chunks.push(String(chk.error));
    const out = chk.evidence?.output;
    if (out && typeof out === 'object') {
      for (const stream of ['stderr', 'stdout']) {
        const rec = out[stream];
        if (!rec) continue;
        if (rec.preview) chunks.push(String(rec.preview));
        if (rec.file) {
          const full = readSmallTextSafe(rec.file);
          if (full) chunks.push(full);
        }
      }
    }
  }
  const combined = chunks.filter(Boolean).join('\n');
  if (!/(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package)/i.test(combined)) {
    return null;
  }

  const allowedDeps = new Set([
    ...(Array.isArray(task.dependsOn) ? task.dependsOn : []),
    ...(Array.isArray(task.dependencyVersions) ? task.dependencyVersions.map(v => v?.id).filter(Boolean) : []),
  ]);
  if (allowedDeps.size === 0) return null;

  const snapRe = /(?:(?:\.\.[\\/])+|\.[\\/]|[A-Za-z]:[\\/][^\s'"`\r\n]*?[\\/]|\/[^\s'"`\r\n]*?[\\/])?dependencies[\\/]([A-Za-z0-9-]+)[\\/]artifacts[\\/]([^\s'"`()\[\]\r\n]+)/g;
  const repoMappings = Array.isArray(task.dependencyManifest?.repoMappings) ? task.dependencyManifest.repoMappings : null;
  const manifestFiles = Array.isArray(task.dependencyManifest?.files) ? task.dependencyManifest.files : [];

  for (const m of combined.matchAll(snapRe)) {
    const depId = m[1];
    if (!allowedDeps.has(depId)) continue;
    const rawMatched = m[0];
    const relRaw = String(m[2] ?? '').replace(/[.,;:]+$/, '');
    const normRel = normalizePosixRel(relRaw);
    if (!normRel) continue;
    const canonicalSnapPath = `dependencies/${depId}/artifacts/${normRel}`;

    let resolvedRepoPath = null;
    if (repoMappings) {
      const mapping = repoMappings.find(
        x => x && x.dependencyTaskId === depId && normalizePosixRel(x.snapshotPath) === canonicalSnapPath,
      );
      if (!mapping || typeof mapping.repoPath !== 'string' || !mapping.repoPath.trim()) continue;
      resolvedRepoPath = normalizePosixRel(mapping.repoPath);
    } else {
      const hasFile = manifestFiles.some(f => f && normalizePosixRel(f.path) === canonicalSnapPath);
      if (!hasFile) continue;
      resolvedRepoPath = normRel;
    }

    const offendingFile = extractOffendingRepoFile(combined, task.writeScopes);
    let suggestedImportPath;
    if (offendingFile && offendingFile.includes('/')) {
      let relImport = path.posix.relative(path.posix.dirname(offendingFile), resolvedRepoPath);
      if (!relImport.startsWith('.')) relImport = `./${relImport}`;
      suggestedImportPath = relImport;
    } else {
      suggestedImportPath = `./${resolvedRepoPath}`;
    }

    const offendingDesc = offendingFile ? `文件 ${offendingFile}` : '产物代码';
    const message = `检测到${offendingDesc}错误引用了引擎临时核对快照 "${rawMatched}"（干净导出验收会移除 dependencies/ 目录）。对应上游文件已存在于 Git 仓库路径 "${resolvedRepoPath}"，请改用相对仓库路径 "${suggestedImportPath}" 引入。`;

    return {
      dependencyTaskId: depId,
      offendingFile: offendingFile ?? null,
      importedSnapshotPath: rawMatched,
      canonicalSnapshotPath: canonicalSnapPath,
      repoPath: resolvedRepoPath,
      suggestedImportPath,
      message,
    };
  }
  return null;
}
