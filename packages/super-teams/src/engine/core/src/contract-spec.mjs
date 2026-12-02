import path from 'node:path';
import { redactSecretsInText } from './process-isolation.mjs';

export const CONTRACT_SCHEMA_VERSION = 1;

const MAX_EXPORTS = 16;
const MAX_READ_INTERFACES = 16;
const MAX_INVARIANTS = 12;
const MAX_SYMBOLS = 32;

function contractError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

/**
 * 将契约中的相对路径规范化为 POSIX 格式并拦截任何根外/非法路径。
 */
export function normalizeContractPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw contractError('CONTRACT_INVALID_PATH', 'Contract file path must be a non-empty string');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.length > 240) {
    throw contractError('CONTRACT_INVALID_PATH', `Invalid contract file path: "${trimmed}"`);
  }
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw contractError('CONTRACT_INVALID_PATH', `Contract file path must be relative: "${trimmed}"`);
  }
  const slashNorm = trimmed.replace(/\\/g, '/');
  if (slashNorm.split('/').includes('..')) {
    throw contractError('CONTRACT_INVALID_PATH', `Contract file path cannot contain "..": "${trimmed}"`);
  }
  let normalized = path.posix.normalize(slashNorm).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw contractError('CONTRACT_INVALID_PATH', `Contract file path escaped workspace root: "${trimmed}"`);
  }
  return normalized;
}

/**
 * 判断规范化目标文件路径是否被任一声明写域覆盖（精确文件匹配或目录前缀匹配）。
 */
export function contractPathCoveredByScope(filePath, scopePath, { caseInsensitive = (process.platform === 'win32' || process.platform === 'darwin') } = {}) {
  const normFile = normalizeContractPath(filePath);
  const rawScope = String(scopePath ?? '').trim();
  if (!rawScope || rawScope.includes('\0')) return false;
  if (rawScope === '*' || rawScope === './*' || rawScope === '.') return true;
  if (/^[A-Za-z]:/.test(rawScope) || rawScope.startsWith('/') || rawScope.startsWith('\\')) return false;
  const slashScope = rawScope.replace(/\\/g, '/').replace(/\/\*$/, '');
  if (slashScope.split('/').includes('..')) return false;
  const normScope = path.posix.normalize(slashScope).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normScope || normScope === '.') return true;
  const fCmp = caseInsensitive ? normFile.toLowerCase() : normFile;
  const sCmp = caseInsensitive ? normScope.toLowerCase() : normScope;
  return fCmp === sCmp || fCmp.startsWith(`${sCmp}/`);
}

function normalizeSymbolList(rawSymbols, label) {
  if (!Array.isArray(rawSymbols) || rawSymbols.length === 0 || rawSymbols.length > MAX_SYMBOLS) {
    throw contractError('CONTRACT_INVALID_SCHEMA', `${label} must be a non-empty array of up to ${MAX_SYMBOLS} symbol names`);
  }
  const out = [];
  const seen = new Set();
  for (const item of rawSymbols) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 160) {
      throw contractError('CONTRACT_INVALID_SCHEMA', `${label} entries must be non-empty strings (<=160 chars)`);
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * 校验并规范化单个任务的 ContractSpec V1，静态拦截声明导出越界写域及空壳验收。
 */
export function validateContractSpec(contract, { writeScopes, checks = [], strictBehavioral = false, skipBehavioralCheck = false } = {}) {
  const hasBehavioralCheck = Array.isArray(checks) && checks.some(c => c?.type === 'node_test' || c?.type === 'command_test');
  if (contract === undefined || contract === null) {
    if (!skipBehavioralCheck && strictBehavioral && !hasBehavioralCheck) {
      throw contractError(
        'CONTRACT_BEHAVIORAL_CHECK_REQUIRED',
        'Strict contracts require at least one behavioral node_test or command_test check'
      );
    }
    return null;
  }
  if (typeof contract !== 'object' || Array.isArray(contract)) {
    throw contractError('CONTRACT_INVALID_SCHEMA', 'contract must be a plain object');
  }
  const version = contract.schemaVersion === undefined ? CONTRACT_SCHEMA_VERSION : contract.schemaVersion;
  if (version !== CONTRACT_SCHEMA_VERSION) {
    throw contractError('CONTRACT_INVALID_VERSION', `Unsupported contract.schemaVersion: ${String(version)}`);
  }

  const allowedKeys = new Set(['schemaVersion', 'exports', 'readInterfaces', 'invariants', 'requireBehavioralCheck']);
  for (const key of Object.keys(contract)) {
    if (!allowedKeys.has(key)) {
      throw contractError('CONTRACT_INVALID_SCHEMA', `Unknown ContractSpec field: "${key}"`);
    }
  }

  const exportsList = [];
  if (contract.exports !== undefined) {
    if (!Array.isArray(contract.exports) || contract.exports.length > MAX_EXPORTS) {
      throw contractError('CONTRACT_INVALID_SCHEMA', `contract.exports must be an array of up to ${MAX_EXPORTS} entries`);
    }
    for (let i = 0; i < contract.exports.length; i++) {
      const entry = contract.exports[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw contractError('CONTRACT_INVALID_SCHEMA', `contract.exports[${i}] must be an object`);
      }
      const file = normalizeContractPath(entry.file);
      const symbols = normalizeSymbolList(entry.symbols, `contract.exports[${i}].symbols`);
      let signature = null;
      if (entry.signature !== undefined && entry.signature !== null) {
        if (typeof entry.signature !== 'string' || entry.signature.length > 400) {
          throw contractError('CONTRACT_INVALID_SCHEMA', `contract.exports[${i}].signature must be a string <= 400 chars`);
        }
        signature = entry.signature.trim() || null;
      }
      let errors = null;
      if (entry.errors !== undefined && entry.errors !== null) {
        if (typeof entry.errors !== 'string' || entry.errors.length > 400) {
          throw contractError('CONTRACT_INVALID_SCHEMA', `contract.exports[${i}].errors must be a string <= 400 chars`);
        }
        errors = entry.errors.trim() || null;
      }
      exportsList.push({
        file,
        symbols,
        ...(signature ? { signature } : {}),
        ...(errors ? { errors } : {}),
      });
    }
  }

  const readInterfaces = [];
  if (contract.readInterfaces !== undefined) {
    if (!Array.isArray(contract.readInterfaces) || contract.readInterfaces.length > MAX_READ_INTERFACES) {
      throw contractError('CONTRACT_INVALID_SCHEMA', `contract.readInterfaces must be an array of up to ${MAX_READ_INTERFACES} entries`);
    }
    for (let i = 0; i < contract.readInterfaces.length; i++) {
      const entry = contract.readInterfaces[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw contractError('CONTRACT_INVALID_SCHEMA', `contract.readInterfaces[${i}] must be an object`);
      }
      const file = normalizeContractPath(entry.file);
      const symbols = normalizeSymbolList(entry.symbols, `contract.readInterfaces[${i}].symbols`);
      if (typeof entry.contractSummary !== 'string' || !entry.contractSummary.trim() || entry.contractSummary.length > 600) {
        throw contractError('CONTRACT_INVALID_SCHEMA', `contract.readInterfaces[${i}].contractSummary must be a non-empty string <= 600 chars`);
      }
      readInterfaces.push({
        file,
        symbols,
        contractSummary: entry.contractSummary.trim(),
      });
    }
  }

  const invariants = [];
  if (contract.invariants !== undefined) {
    if (!Array.isArray(contract.invariants) || contract.invariants.length > MAX_INVARIANTS) {
      throw contractError('CONTRACT_INVALID_SCHEMA', `contract.invariants must be an array of up to ${MAX_INVARIANTS} clauses`);
    }
    for (let i = 0; i < contract.invariants.length; i++) {
      const clause = contract.invariants[i];
      if (typeof clause !== 'string' || !clause.trim() || clause.trim().length > 400) {
        throw contractError('CONTRACT_INVALID_SCHEMA', `contract.invariants[${i}] must be a non-empty string <= 400 chars`);
      }
      invariants.push(clause.trim());
    }
  }

  const requireBehavioralCheck = contract.requireBehavioralCheck === true;
  if (contract.requireBehavioralCheck !== undefined && typeof contract.requireBehavioralCheck !== 'boolean') {
    throw contractError('CONTRACT_INVALID_SCHEMA', 'contract.requireBehavioralCheck must be boolean');
  }

  // 所有 contract.exports[*].file 必须落在任务声明的 writeScopes 内
  if (Array.isArray(writeScopes) && writeScopes.length > 0) {
    for (const exp of exportsList) {
      const covered = writeScopes.some(scope => contractPathCoveredByScope(exp.file, scope));
      if (!covered) {
        throw contractError(
          'CONTRACT_EXPORT_OUT_OF_SCOPE',
          `Contract export "${exp.file}" is outside task writeScopes ${JSON.stringify(writeScopes)}`,
          { file: exp.file, writeScopes }
        );
      }
    }
  }

  if (!skipBehavioralCheck && (requireBehavioralCheck || strictBehavioral) && !hasBehavioralCheck) {
    throw contractError(
      'CONTRACT_BEHAVIORAL_CHECK_REQUIRED',
      'Task contract requires at least one behavioral check (node_test or command_test); file_exists alone is insufficient'
    );
  }

  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    exports: exportsList,
    readInterfaces,
    invariants,
    requireBehavioralCheck,
  };
}

/**
 * 构建跨任务的传递祖先闭合表，基于明确偏序关系校验 ContractSpec V1：
 * - 允许 A -> B -> C（A 写 F、B 读 F、C 后续重写 F）；
 * - 拒绝同一文件 F 上的无序并行双导出；
 * - 拒绝任务 B 读取文件 F 时，对队内另一未偏序写者 W 存在无序并发读写。
 */
export function validateTeamContracts(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return { ok: true, resolvedBindings: [] };

  const uidOf = (t, idx) => String(t?.id || t?.key || `__idx_${idx}`);
  const nodes = tasks.map((t, idx) => ({
    uid: uidOf(t, idx),
    key: t?.key ?? null,
    id: t?.id ?? null,
    dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(d => String(d)) : [],
    writeScopes: Array.isArray(t?.writeScopes) ? t.writeScopes : [],
    contract: t?.contract ?? null,
  }));

  const refToUid = new Map();
  for (const n of nodes) {
    refToUid.set(n.uid, n.uid);
    if (n.key) refToUid.set(String(n.key), n.uid);
    if (n.id) refToUid.set(String(n.id), n.uid);
  }

  const byUid = new Map(nodes.map(n => [n.uid, n]));
  const ancestorsMap = new Map();

  const resolveAncestors = (uid, stack = new Set()) => {
    if (ancestorsMap.has(uid)) return ancestorsMap.get(uid);
    if (stack.has(uid)) {
      throw contractError('CONTRACT_CYCLIC_DEPENDENCY', `Cyclic dependency detected while validating contracts at "${uid}"`);
    }
    stack.add(uid);
    const node = byUid.get(uid);
    const set = new Set();
    for (const depRef of node?.dependsOn || []) {
      const depUid = refToUid.get(depRef);
      if (!depUid || depUid === uid) continue;
      set.add(depUid);
      for (const anc of resolveAncestors(depUid, stack)) {
        set.add(anc);
      }
    }
    stack.delete(uid);
    ancestorsMap.set(uid, set);
    return set;
  };

  for (const n of nodes) resolveAncestors(n.uid);

  const isOrdered = (aUid, bUid) =>
    ancestorsMap.get(aUid)?.has(bUid) || ancestorsMap.get(bUid)?.has(aUid);

  // Use case-insensitive key matching across tasks so Windows/macOS case collisions (e.g. src/API.ts vs src/api.ts) cannot bypass conflict checks.
  const conflictKey = file => normalizeContractPath(file).toLowerCase();
  const taskWritesFile = (node, file) => {
    const key = conflictKey(file);
    if (node.contract?.exports?.some(e => conflictKey(e.file) === key)) return true;
    if (node.writeScopes.some(scope => contractPathCoveredByScope(file, scope, { caseInsensitive: true }))) return true;
    return false;
  };

  // 1. 同一导出文件仅当两任务存在传递偏序时允许相继导出或覆写；
  // 既拦截无序并行双导出，也拦截无序任务虽未声明 exports 但 writeScopes 覆盖了另一任务导出文件（Astra P0 防护）。
  const exportersByFileKey = new Map();
  for (const n of nodes) {
    const exps = n.contract?.exports ?? [];
    for (const e of exps) {
      const file = normalizeContractPath(e.file);
      const key = file.toLowerCase();
      if (!exportersByFileKey.has(key)) exportersByFileKey.set(key, []);
      exportersByFileKey.get(key).push({ uid: n.uid, file });
    }
  }

  for (const [, expEntries] of exportersByFileKey.entries()) {
    for (let i = 0; i < expEntries.length; i++) {
      for (let j = i + 1; j < expEntries.length; j++) {
        const a = expEntries[i];
        const b = expEntries[j];
        if (a.uid === b.uid) continue;
        if (!isOrdered(a.uid, b.uid)) {
          throw contractError(
            'CONTRACT_CONCURRENT_EXPORT_CONFLICT',
            `Tasks "${a.uid}" and "${b.uid}" concurrently export "${a.file}" without a dependency order`,
            { file: a.file, tasks: [a.uid, b.uid] }
          );
        }
      }
    }
    for (const exp of expEntries) {
      for (const other of nodes) {
        if (other.uid === exp.uid) continue;
        if (!isOrdered(exp.uid, other.uid) && taskWritesFile(other, exp.file)) {
          throw contractError(
            'CONTRACT_CONCURRENT_EXPORT_CONFLICT',
            `Task "${exp.uid}" exports "${exp.file}" concurrently with writer "${other.uid}" whose writeScopes/exports overlap it without a dependency order`,
            { file: exp.file, tasks: [exp.uid, other.uid] }
          );
        }
      }
    }
  }

  // 2. 对每个 readInterfaces 条目：校验与所有写该文件 F 的任务具备严格偏序，并解析最近前序写者
  const resolvedBindings = [];
  for (const reader of nodes) {
    const reads = reader.contract?.readInterfaces ?? [];
    if (!reads.length) continue;
    const readerAncestors = ancestorsMap.get(reader.uid);
    for (const r of reads) {
      const file = normalizeContractPath(r.file);
      const writers = nodes.filter(w => w.uid !== reader.uid && taskWritesFile(w, file));
      for (const w of writers) {
        if (!isOrdered(reader.uid, w.uid)) {
          throw contractError(
            'CONTRACT_UNORDERED_READ_WRITE',
            `Task "${reader.uid}" reads interface "${file}" concurrently with writer "${w.uid}" without dependency ordering; add dependsOn so read occurs strictly before or after write`,
            { reader: reader.uid, writer: w.uid, file }
          );
        }
      }
      // 仅计算位于 reader 之前且未被更新的“最近前序写者”（允许无前序写者直接读基准仓文件再由后继重写）
      const priorWriters = writers.filter(w => readerAncestors.has(w.uid));
      const nearestPriorWriters = priorWriters.filter(cand =>
        !priorWriters.some(other => other.uid !== cand.uid && ancestorsMap.get(other.uid)?.has(cand.uid))
      );
      resolvedBindings.push({
        reader: reader.uid,
        file,
        priorWriterIds: priorWriters.map(w => w.uid),
        nearestPriorWriterIds: nearestPriorWriters.map(w => w.uid),
      });
    }
  }

  return { ok: true, resolvedBindings };
}

/**
 * 将 ContractSpec V1 编译为精炼可读且经过脱敏的 Prompt 切片。
 * 超出字节预算时显式报错（绝不静默丢弃 invariants / exports / readInterfaces）。
 */
export function compileContractPacket(contract, { maxBytes = 3500, checks } = {}) {
  if (!contract) return '';
  const norm = validateContractSpec(
    contract,
    checks !== undefined ? { checks } : { skipBehavioralCheck: true }
  );
  const clean = text => redactSecretsInText(String(text ?? ''));
  const lines = ['', 'CONTRACT SPEC (V1)'];

  if (norm.exports.length) {
    lines.push('EXPORTS (must implement cleanly within writeScopes):');
    for (const exp of norm.exports) {
      const sig = exp.signature ? ` | sig: ${clean(exp.signature)}` : '';
      const err = exp.errors ? ` | errors: ${clean(exp.errors)}` : '';
      lines.push(`- ${exp.file}: [${exp.symbols.map(clean).join(', ')}]${sig}${err}`);
    }
  }
  if (norm.readInterfaces.length) {
    lines.push('READ INTERFACES (consume these exact upstream contracts without re-exploring unrelated files):');
    for (const ri of norm.readInterfaces) {
      lines.push(`- ${ri.file}: [${ri.symbols.map(clean).join(', ')}] — ${clean(ri.contractSummary)}`);
    }
  }
  if (norm.invariants.length) {
    lines.push('CRITICAL INVARIANTS (mandatory requirements):');
    norm.invariants.forEach((inv, idx) => {
      lines.push(`[${idx + 1}] ${clean(inv)}`);
    });
  }
  lines.push('END CONTRACT SPEC', '');

  const rendered = lines.join('\n');
  const bytes = Buffer.byteLength(rendered, 'utf8');
  if (bytes > maxBytes) {
    throw contractError(
      'CONTRACT_PACKET_TOO_LARGE',
      `Compiled ContractSpec packet (${bytes} bytes) exceeds limit (${maxBytes} bytes); split task or compact redundant interface text rather than silently dropping clauses`,
      { bytes, maxBytes }
    );
  }
  return rendered;
}
