import path from 'node:path';

export const TOPOLOGY_MODES = Object.freeze([
  'direct-single',
  'lean-pipeline',
  'multi-worker-dag',
]);

function normalizeScope(raw) {
  const s = String(raw ?? '').trim().replace(/\\/g, '/').replace(/\/\*$/, '');
  if (!s) return '*';
  if (s === '*' || s === '.') return '*';
  const norm = path.posix.normalize(s).replace(/^\.\//, '').replace(/\/+$/, '');
  return norm || '*';
}

function scopesConflict(aList, bList) {
  const left = aList.length ? aList.map(normalizeScope) : ['*'];
  const right = bList.length ? bList.map(normalizeScope) : ['*'];
  for (const a of left) {
    for (const b of right) {
      if (a === '*' || b === '*') return true;
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true;
    }
  }
  return false;
}

function buildTaskOrderChecker(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length <= 1) return () => false;
  const uidOf = (t, idx) => String(t?.id || t?.key || `__idx_${idx}`);
  const refToUid = new Map();
  const nodes = tasks.map((t, idx) => {
    const uid = uidOf(t, idx);
    refToUid.set(uid, uid);
    if (t?.key) refToUid.set(String(t.key), uid);
    if (t?.id) refToUid.set(String(t.id), uid);
    return { uid, dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(String) : [] };
  });
  const byUid = new Map(nodes.map(n => [n.uid, n]));
  const ancestorsMap = new Map();
  const resolveAncestors = (uid, stack = new Set()) => {
    if (ancestorsMap.has(uid)) return ancestorsMap.get(uid);
    if (stack.has(uid)) return new Set();
    stack.add(uid);
    const set = new Set();
    for (const ref of byUid.get(uid)?.dependsOn || []) {
      const depUid = refToUid.get(ref);
      if (!depUid || depUid === uid) continue;
      set.add(depUid);
      for (const anc of resolveAncestors(depUid, stack)) set.add(anc);
    }
    stack.delete(uid);
    ancestorsMap.set(uid, set);
    return set;
  };
  for (const n of nodes) resolveAncestors(n.uid);
  return (i, j) => {
    const a = nodes[i]?.uid;
    const b = nodes[j]?.uid;
    if (!a || !b) return false;
    return Boolean(ancestorsMap.get(a)?.has(b) || ancestorsMap.get(b)?.has(a));
  };
}

/**
 * 确定性计算给定冲突图上的最大独立可并行子域数（超过 16 个节点时使用最小度贪心）。
 * 同时考量 writeScopes 重叠与任务 dependsOn 传递偏序，避免将纯串行链 A->B->C->D 误判为可并行。
 */
function countIndependentDomains(unitScopes, isOrdered = () => false) {
  const n = unitScopes.length;
  if (n <= 1) return { independentCount: n, couplingRatio: 0 };
  const adj = Array.from({ length: n }, () => new Set());
  let edges = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (isOrdered(i, j) || scopesConflict(unitScopes[i], unitScopes[j])) {
        adj[i].add(j);
        adj[j].add(i);
        edges++;
      }
    }
  }

  let independentCount = 0;
  if (n <= 16) {
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => adj[a].size - adj[b].size);
    // 以不同起点做最小度优先独立集并取最大值
    for (let start = 0; start < Math.min(n, 6); start++) {
      const rotated = [...order.slice(start), ...order.slice(0, start)];
      let mask = 0;
      let picked = 0;
      for (const node of rotated) {
        let conflict = false;
        for (const nbr of adj[node]) {
          if ((mask & (1 << nbr)) !== 0) {
            conflict = true;
            break;
          }
        }
        if (!conflict) {
          mask |= (1 << node);
          picked++;
        }
      }
      if (picked > independentCount) independentCount = picked;
    }
  } else {
    const remaining = new Set(Array.from({ length: n }, (_, i) => i));
    while (remaining.size > 0) {
      let best = -1;
      let bestDeg = Infinity;
      for (const node of remaining) {
        let deg = 0;
        for (const nbr of adj[node]) if (remaining.has(nbr)) deg++;
        if (deg < bestDeg) {
          bestDeg = deg;
          best = node;
        }
      }
      if (best < 0) break;
      independentCount++;
      const neighbors = [...adj[best]];
      remaining.delete(best);
      for (const nbr of neighbors) remaining.delete(nbr);
    }
  }

  const maxPossibleEdges = (n * (n - 1)) / 2;
  const couplingRatio = maxPossibleEdges > 0 ? Number((edges / maxPossibleEdges).toFixed(3)) : 0;
  return { independentCount, couplingRatio };
}

function computeLongestChainDepth(tasks = []) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 0;
  const uidOf = (t, idx) => String(t?.id || t?.key || `__idx_${idx}`);
  const refToUid = new Map();
  const nodes = tasks.map((t, idx) => {
    const uid = uidOf(t, idx);
    refToUid.set(uid, uid);
    if (t?.key) refToUid.set(String(t.key), uid);
    if (t?.id) refToUid.set(String(t.id), uid);
    return { uid, dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(String) : [] };
  });
  const byUid = new Map(nodes.map(n => [n.uid, n]));
  const memo = new Map();
  const visiting = new Set();
  const depth = uid => {
    if (memo.has(uid)) return memo.get(uid);
    if (visiting.has(uid)) return 1;
    visiting.add(uid);
    let maxParent = 0;
    for (const ref of byUid.get(uid)?.dependsOn || []) {
      const pUid = refToUid.get(ref);
      if (pUid && pUid !== uid && byUid.has(pUid)) {
        maxParent = Math.max(maxParent, depth(pUid));
      }
    }
    visiting.delete(uid);
    const val = maxParent + 1;
    memo.set(uid, val);
    return val;
  };
  let best = 0;
  for (const n of nodes) best = Math.max(best, depth(n.uid));
  return best;
}

/**
 * 基于工作单元、文件范围、依赖链深度、契约切片和并发上限评估任务拓扑，返回可审计的推荐执行档位。
 * - calibrationMode='default' 保持 v0.21 既有接口向后兼容；
 * - calibrationMode='calibrated' 基于 Track B/C 实证校准（避免 7–8 文件小仓误拆多 Worker）。
 */
export function assessTaskTopology({
  goal = '',
  targetFiles = [],
  modules = [],
  tasks = [],
  estimatedContextBytes = 0,
  maxConcurrent = 2,
  repoFileCount = null,
  calibrationMode = 'default',
} = {}) {
  const safeFiles = new Set();
  for (const f of Array.isArray(targetFiles) ? targetFiles : []) {
    if (typeof f === 'string' && f.trim()) safeFiles.add(normalizeScope(f));
  }

  const unitScopes = [];
  let hasContracts = false;
  let behavioralCheckCount = 0;

  if (Array.isArray(tasks) && tasks.length > 0) {
    for (const t of tasks) {
      const scopes = Array.isArray(t?.writeScopes) ? t.writeScopes.filter(s => typeof s === 'string' && s.trim()) : [];
      unitScopes.push(scopes);
      for (const s of scopes) safeFiles.add(normalizeScope(s));
      if (t?.contract && typeof t.contract === 'object') hasContracts = true;
      if (Array.isArray(t?.checks) && t.checks.some(c => c?.type === 'node_test' || c?.type === 'command_test')) {
        behavioralCheckCount++;
      }
    }
  } else if (Array.isArray(modules) && modules.length > 0) {
    for (const m of modules) {
      const files = Array.isArray(m?.files)
        ? m.files.filter(f => typeof f === 'string' && f.trim())
        : Array.isArray(m?.writeScopes)
          ? m.writeScopes.filter(f => typeof f === 'string' && f.trim())
          : [];
      unitScopes.push(files);
      for (const f of files) safeFiles.add(normalizeScope(f));
      if (m?.contract) hasContracts = true;
    }
  } else if (safeFiles.size > 0) {
    for (const f of safeFiles) unitScopes.push([f]);
  }

  const concreteFiles = [...safeFiles].filter(f => f !== '*');
  const fileCount = concreteFiles.length || safeFiles.size;
  const effectiveRepoFiles = Number.isInteger(repoFileCount) && repoFileCount > 0 ? repoFileCount : fileCount;
  const unitCount = unitScopes.length;
  const ctxBytes = Number.isFinite(Number(estimatedContextBytes)) && Number(estimatedContextBytes) >= 0
    ? Math.trunc(Number(estimatedContextBytes))
    : Buffer.byteLength(String(goal || ''), 'utf8');
  const conc = Number.isInteger(maxConcurrent) && maxConcurrent >= 1 ? maxConcurrent : 2;
  const longestChainDepth = Array.isArray(tasks) && tasks.length > 0 ? computeLongestChainDepth(tasks) : (fileCount > 0 ? 1 : 0);

  let independentDomains = 1;
  let couplingRatio = 1;
  if (unitCount === 0) {
    independentDomains = fileCount > 0 ? 1 : 0;
    couplingRatio = fileCount > 1 ? 1 : 0;
  } else if (unitCount === 1) {
    independentDomains = 1;
    couplingRatio = 1;
  } else {
    const isOrdered = Array.isArray(tasks) && tasks.length === unitCount
      ? buildTaskOrderChecker(tasks)
      : () => false;
    const graphRes = countIndependentDomains(unitScopes, isOrdered);
    independentDomains = graphRes.independentCount;
    couplingRatio = graphRes.couplingRatio;
  }

  const reasons = [];
  let recommendedMode;
  let coordinationTaxRisk = 'low';

  if (calibrationMode === 'calibrated') {
    if (fileCount <= 8 && effectiveRepoFiles <= 10 && independentDomains <= 2 && ctxBytes < 32000 && unitCount <= 2) {
      recommendedMode = 'direct-single';
      coordinationTaxRisk = 'low';
      reasons.push(`Calibrated small scope (targetFiles=${fileCount}, repoFiles=${effectiveRepoFiles}, domains=${independentDomains}); direct-single avoids Track B 2.3x coordination overhead.`);
    } else if (independentDomains >= 3 && fileCount >= 10 && conc >= 3 && (hasContracts || longestChainDepth <= 3)) {
      recommendedMode = 'multi-worker-dag';
      coordinationTaxRisk = 'controlled';
      reasons.push(`Calibrated DAG break-even satisfied: ${independentDomains} disjoint domains, ${fileCount} target files, maxConcurrent=${conc}, chainDepth=${longestChainDepth}.`);
    } else if (independentDomains >= 2 && fileCount >= 4 && conc >= 2) {
      recommendedMode = 'lean-pipeline';
      coordinationTaxRisk = effectiveRepoFiles <= 10 ? 'high' : 'medium';
      reasons.push(`Calibrated medium/small-repo safeguard (files=${fileCount}, repoFiles=${effectiveRepoFiles}, domains=${independentDomains}); lean 2-worker pipeline avoids over-sharding.`);
    } else {
      recommendedMode = 'direct-single';
      coordinationTaxRisk = 'low';
      reasons.push(`Insufficient independent parallelism (domains=${independentDomains}, conc=${conc}); direct-single minimizes wall time.`);
    }
  } else {
    if (fileCount <= 2 && !hasContracts && ctxBytes < 24000) {
      recommendedMode = 'direct-single';
      coordinationTaxRisk = 'low';
      reasons.push(`Small scope (${fileCount} file(s), ${ctxBytes} ctx bytes, no contracts); direct single-agent execution avoids coordination tax.`);
    } else if (independentDomains >= 2 && (fileCount >= 4 || (hasContracts && unitCount >= 2))) {
      if (conc >= 2) {
        recommendedMode = 'multi-worker-dag';
        coordinationTaxRisk = effectiveRepoFiles <= 8 && fileCount <= 8 ? 'high' : 'controlled';
        reasons.push(`Detected ${independentDomains} disjoint write domains across ${fileCount || unitCount} files/units with maxConcurrent=${conc}${hasContracts ? ' and explicit ContractSpec boundaries' : ''}; parallel DAG execution yields net advantage.`);
      } else {
        recommendedMode = 'lean-pipeline';
        coordinationTaxRisk = 'medium';
        reasons.push(`Detected ${independentDomains} disjoint domains, but maxConcurrent=${conc} prevents parallel speedup; downgraded to lean single-worktree pipeline.`);
      }
    } else {
      recommendedMode = 'lean-pipeline';
      coordinationTaxRisk = 'medium';
      reasons.push(`Medium/coupled scope (files=${fileCount}, independentDomains=${independentDomains}, coupling=${couplingRatio}, ctxBytes=${ctxBytes}); lean write+verify pipeline balances safety without parallel merge tax.`);
    }
  }

  return {
    recommendedMode,
    coordinationTaxRisk,
    metrics: {
      fileCount,
      repoFileCount: effectiveRepoFiles,
      unitCount,
      independentDomains,
      longestChainDepth,
      couplingRatio,
      estimatedContextBytes: ctxBytes,
      maxConcurrent: conc,
      hasContracts,
      behavioralCheckTasks: behavioralCheckCount,
      calibrationMode,
    },
    reasons,
  };
}
