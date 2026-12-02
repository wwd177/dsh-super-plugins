import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isSecretEnvEntry } from './process-isolation.mjs';

const SHA256_RE = /^[a-f0-9]{64}$/;
const hashBuf = buf => createHash('sha256').update(buf).digest('hex');

function normCompare(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}

function isSameOrInside(child, parent) {
  const c = normCompare(child);
  const p = normCompare(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function assertRegularDirOrFile(targetPath, label) {
  const st = fs.lstatSync(targetPath, { bigint: true });
  if (st.isSymbolicLink()) {
    throw Object.assign(new Error(`Symbolic link forbidden at ${label}: ${targetPath}`), { code: 'POOL_TAMPERED' });
  }
  if (st.isFile() && st.nlink !== 1n) {
    throw Object.assign(new Error(`Hardlink (nlink=${st.nlink}) forbidden at ${label}: ${targetPath}`), { code: 'POOL_TAMPERED' });
  }
  if (st.isDirectory()) {
    const real = fs.realpathSync(targetPath);
    if (normCompare(real) !== normCompare(targetPath)) {
      throw Object.assign(new Error(`Directory junction/reparse forbidden at ${label}: ${targetPath}`), { code: 'POOL_TAMPERED' });
    }
  }
  return st;
}

function collectTreeFiles(rootDir, { maxDepth = 32 } = {}) {
  const realRoot = fs.realpathSync(rootDir);
  if (normCompare(realRoot) !== normCompare(rootDir)) {
    throw Object.assign(new Error(`Directory root replaced or linked: ${rootDir}`), { code: 'POOL_TAMPERED' });
  }
  const files = {};
  const walk = (dir, rel, depth) => {
    if (depth > maxDepth) {
      throw Object.assign(new Error(`Pool directory exceeds depth ${maxDepth}: ${rel}`), { code: 'POOL_TAMPERED' });
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const st = assertRegularDirOrFile(full, `pool:${childRel}`);
      if (st.isDirectory()) {
        walk(full, childRel, depth + 1);
      } else if (st.isFile()) {
        const bytes = fs.readFileSync(full);
        files[childRel] = { sha256: hashBuf(bytes), bytes: bytes.length };
      }
    }
  };
  walk(realRoot, '', 0);
  return files;
}

function setReadOnlyRecursive(dirPath) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      setReadOnlyRecursive(full);
      try { fs.chmodSync(full, 0o555); } catch {}
    } else if (entry.isFile()) {
      try { fs.chmodSync(full, 0o444); } catch {}
    }
  }
  try { fs.chmodSync(dirPath, 0o555); } catch {}
}

/**
 * 计算 Node/ESM 物理祖先池键，绑定锁文件摘要、包管理器、平台与 Node ABI。
 */
export function computeNodePoolKey({
  repoPath,
  pmName = null,
  pmVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeAbi = process.versions.modules,
} = {}) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }
  const realRepo = fs.realpathSync(repoPath);
  const lockCandidates = [
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
  ];
  let lockfileName = null;
  let lockfileSha256 = null;
  let detectedPm = pmName;
  for (const [fname, defaultPm] of lockCandidates) {
    const full = path.join(realRepo, fname);
    if (fs.existsSync(full)) {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      lockfileName = fname;
      lockfileSha256 = hashBuf(fs.readFileSync(full));
      detectedPm ||= defaultPm;
      break;
    }
  }
  const material = {
    lockfileName: lockfileName ?? 'no-lockfile',
    lockfileSha256: lockfileSha256 ?? hashBuf(Buffer.from('no-lockfile')),
    pmName: detectedPm ?? 'npm',
    pmVersion: String(pmVersion || 'unknown'),
    platform: String(platform),
    arch: String(arch),
    nodeAbi: String(nodeAbi),
  };
  const poolHash = hashBuf(Buffer.from(JSON.stringify(material), 'utf8'));
  return {
    ...material,
    poolHash,
    poolKeyPrefix: poolHash.slice(0, 12),
  };
}

function expandWorkspacePatternDirs(realRepo, patterns) {
  const dirs = new Set();
  for (const rawPat of patterns) {
    const pat = String(rawPat ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pat || pat.startsWith('!')) continue;
    if (pat.split('/').includes('..') || path.isAbsolute(pat)) {
      return { error: 'WORKSPACE_PATTERN_ESCAPES_REPO' };
    }
    if (pat.endsWith('/*')) {
      const parentRel = pat.slice(0, -2);
      const parentFull = path.join(realRepo, parentRel);
      if (fs.existsSync(parentFull) && fs.lstatSync(parentFull).isDirectory()) {
        for (const ent of fs.readdirSync(parentFull, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          const pkgFile = path.join(parentFull, ent.name, 'package.json');
          if (fs.existsSync(pkgFile)) {
            dirs.add(parentRel ? `${parentRel}/${ent.name}` : ent.name);
          }
        }
      }
    } else if (!pat.includes('*')) {
      const full = path.join(realRepo, pat);
      if (fs.existsSync(path.join(full, 'package.json'))) dirs.add(pat);
    } else {
      return { error: 'UNSUPPORTED_WORKSPACE_GLOB' };
    }
  }
  return { dirs: [...dirs].sort() };
}

function parseSimplePnpmWorkspaces(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const patterns = [];
  let inPackages = false;
  for (const line of lines) {
    const cleaned = line.replace(/#.*$/, '');
    if (!cleaned.trim()) continue;
    if (/^packages\s*:/.test(cleaned)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!/^\s+/.test(cleaned) && !cleaned.trim().startsWith('-')) break;
      const m = /^\s*-\s*['"]?([^'"]+)['"]?\s*$/.exec(cleaned);
      if (m) patterns.push(m[1].trim());
    }
  }
  return patterns;
}

/**
 * 检查仓库是否满足 ESM 零链接物理祖先池加速资格，并枚举本地 Workspace 包元数据。
 */
export function inspectNodeAccelerationEligibility(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { supported: false, accelerationUnsupportedReason: 'REPO_MISSING', workspaces: [] };
  }
  const realRepo = fs.realpathSync(repoPath);
  if (fs.existsSync(path.join(realRepo, '.pnp.cjs')) || fs.existsSync(path.join(realRepo, '.pnp.mjs'))) {
    return { supported: false, accelerationUnsupportedReason: 'YARN_PNP_UNSUPPORTED', workspaces: [] };
  }
  const pkgPath = path.join(realRepo, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    return { supported: false, accelerationUnsupportedReason: 'NO_PACKAGE_JSON', workspaces: [] };
  }
  let rootPkg;
  try {
    rootPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return { supported: false, accelerationUnsupportedReason: 'INVALID_PACKAGE_JSON', workspaces: [] };
  }

  let patterns = [];
  if (Array.isArray(rootPkg.workspaces)) {
    patterns = rootPkg.workspaces;
  } else if (rootPkg.workspaces && typeof rootPkg.workspaces === 'object' && Array.isArray(rootPkg.workspaces.packages)) {
    patterns = rootPkg.workspaces.packages;
  }
  const pnpmWsPath = path.join(realRepo, 'pnpm-workspace.yaml');
  if (!patterns.length && fs.existsSync(pnpmWsPath)) {
    patterns = parseSimplePnpmWorkspaces(fs.readFileSync(pnpmWsPath, 'utf8'));
  }

  const workspaces = [];
  const seenNames = new Set();
  if (patterns.length) {
    const expanded = expandWorkspacePatternDirs(realRepo, patterns);
    if (expanded.error) {
      return { supported: false, accelerationUnsupportedReason: expanded.error, workspaces: [] };
    }
    for (const relDir of expanded.dirs) {
      const wsPkgPath = path.join(realRepo, relDir, 'package.json');
      let wsPkg;
      try { wsPkg = JSON.parse(fs.readFileSync(wsPkgPath, 'utf8')); } catch { continue; }
      if (!wsPkg || typeof wsPkg.name !== 'string' || !wsPkg.name.trim()) continue;
      if (seenNames.has(wsPkg.name)) {
        return { supported: false, accelerationUnsupportedReason: 'DUPLICATE_WORKSPACE_NAME', workspaces: [] };
      }
      seenNames.add(wsPkg.name);
      workspaces.push({
        name: wsPkg.name.trim(),
        relDir,
        main: typeof wsPkg.main === 'string' ? wsPkg.main : null,
        exports: wsPkg.exports ?? null,
        bin: wsPkg.bin ?? null,
      });
    }
  }

  const poolKey = computeNodePoolKey({ repoPath: realRepo });
  return {
    supported: true,
    accelerationUnsupportedReason: null,
    poolKey,
    workspaces,
  };
}

/**
 * 核验物理祖先池完整性与零链接约束；若发现增删篡改或池Hash不匹配则抛出 `POOL_TAMPERED`。
 */
export function verifyPoolIntegrity(poolDir, expectedPoolHash) {
  if (!poolDir || !fs.existsSync(poolDir)) {
    throw Object.assign(new Error(`Node ancestor pool does not exist: ${poolDir}`), { code: 'POOL_MISSING' });
  }
  assertRegularDirOrFile(poolDir, 'poolDir');
  const metaPath = path.join(poolDir, 'pool-meta.json');
  const manifestPath = path.join(poolDir, 'pool-manifest.json');
  const nmDir = path.join(poolDir, 'node_modules');
  assertRegularDirOrFile(metaPath, 'pool-meta.json');
  assertRegularDirOrFile(manifestPath, 'pool-manifest.json');
  assertRegularDirOrFile(nmDir, 'pool node_modules');

  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  if (!SHA256_RE.test(meta?.poolHash ?? '') || meta.poolHash !== expectedPoolHash) {
    throw Object.assign(new Error(`Node ancestor pool hash mismatch (expected ${expectedPoolHash}, got ${meta?.poolHash})`), { code: 'POOL_TAMPERED' });
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expectedFiles = manifest?.files && typeof manifest.files === 'object' ? manifest.files : null;
  if (!expectedFiles) {
    throw Object.assign(new Error('Invalid pool-manifest.json'), { code: 'POOL_TAMPERED' });
  }
  const actualFiles = collectTreeFiles(nmDir);
  const expectedKeys = Object.keys(expectedFiles).sort();
  const actualKeys = Object.keys(actualFiles).sort();
  if (expectedKeys.length !== actualKeys.length || expectedKeys.some((k, i) => k !== actualKeys[i])) {
    throw Object.assign(new Error('Node ancestor pool file list modified after freeze'), { code: 'POOL_TAMPERED' });
  }
  for (const key of expectedKeys) {
    if (actualFiles[key].sha256 !== expectedFiles[key].sha256 || actualFiles[key].bytes !== expectedFiles[key].bytes) {
      throw Object.assign(new Error(`Node ancestor pool tampered at node_modules/${key}`), { code: 'POOL_TAMPERED' });
    }
  }
  return { ok: true, poolDir: fs.realpathSync(poolDir), poolHash: meta.poolHash, fileCount: actualKeys.length };
}

function removeWorkspacePkgsFromPool(nmDir, workspaces = []) {
  for (const ws of workspaces) {
    const parts = ws.name.split('/');
    const target = path.join(nmDir, ...parts);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
  }
}

/**
 * 按完整 64 位 `poolHash` 定位或原子创建只读物理祖先池（显式探测防 48-bit 短前缀碰撞）。
 */
export async function ensureNodeAncestorPool({
  dataDir,
  repoPath,
  poolKeyInfo = null,
  workspaces = [],
  populatePoolFn = null,
  readOnly = true,
} = {}) {
  const keyInfo = poolKeyInfo ?? computeNodePoolKey({ repoPath });
  const poolsRoot = path.join(path.resolve(dataDir), 'wt-pools');
  fs.mkdirSync(poolsRoot, { recursive: true });

  // 防短前缀碰撞：按 n-<12> -> n-<12>-2 -> n-<12>-3 匹配完整 64 位 poolHash
  let chosenDir = null;
  for (let suffix = 1; suffix <= 64; suffix++) {
    const slotName = suffix === 1 ? `n-${keyInfo.poolKeyPrefix}` : `n-${keyInfo.poolKeyPrefix}-${suffix}`;
    const candDir = path.join(poolsRoot, slotName);
    if (!fs.existsSync(candDir)) {
      chosenDir = candDir;
      break;
    }
    const metaPath = path.join(candDir, 'pool-meta.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta.poolHash === keyInfo.poolHash) {
        const verified = verifyPoolIntegrity(candDir, keyInfo.poolHash);
        return { ...verified, created: false, slotName };
      }
    }
  }
  if (!chosenDir) {
    throw new Error('Exhausted pool slots while resolving prefix collision');
  }
  if (typeof populatePoolFn !== 'function') {
    throw Object.assign(new Error(`Node ancestor pool ${keyInfo.poolHash.slice(0, 12)} is not provisioned and no populatePoolFn was supplied`), { code: 'POOL_NOT_PROVISIONED' });
  }

  const stagingDir = path.join(poolsRoot, `.tmp-${randomUUID().slice(0, 12)}`);
  const stagingNm = path.join(stagingDir, 'node_modules');
  fs.mkdirSync(stagingNm, { recursive: true });
  try {
    await populatePoolFn(stagingNm, keyInfo);
    removeWorkspacePkgsFromPool(stagingNm, workspaces);
    const files = collectTreeFiles(stagingNm);
    for (const ws of workspaces) {
      const checkPrefix = `${ws.name}/`;
      if (Object.keys(files).some(k => k === ws.name || k.startsWith(checkPrefix))) {
        throw Object.assign(new Error(`Pool still contains workspace package ${ws.name}`), { code: 'WORKSPACE_PACKAGE_IN_POOL' });
      }
    }
    fs.writeFileSync(
      path.join(stagingDir, 'pool-meta.json'),
      JSON.stringify({ ...keyInfo, createdAt: new Date().toISOString(), workspaceNames: workspaces.map(w => w.name) }, null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(stagingDir, 'pool-manifest.json'),
      JSON.stringify({ version: 1, poolHash: keyInfo.poolHash, files }, null, 2) + '\n',
      'utf8',
    );
    if (readOnly) {
      setReadOnlyRecursive(stagingNm);
      try { fs.chmodSync(path.join(stagingDir, 'pool-meta.json'), 0o444); } catch {}
      try { fs.chmodSync(path.join(stagingDir, 'pool-manifest.json'), 0o444); } catch {}
    }
    try {
      fs.renameSync(stagingDir, chosenDir);
    } catch (err) {
      if (!fs.existsSync(chosenDir)) throw err;
    }
    const verified = verifyPoolIntegrity(chosenDir, keyInfo.poolHash);
    return { ...verified, created: true, slotName: path.basename(chosenDir) };
  } finally {
    if (fs.existsSync(stagingDir)) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function buildRegisterHookScript({ poolDir, targetRootDir, overlayDir, workspaces }) {
  const realPoolNm = fs.realpathSync(path.join(poolDir, 'node_modules'));
  const realTargetRoot = fs.realpathSync(targetRootDir);
  const realOverlay = fs.realpathSync(overlayDir);
  const wsMap = {};
  for (const ws of workspaces) {
    wsMap[ws.name] = ws.relDir;
  }
  return `import fs from 'node:fs';
import path from 'node:path';
import moduleApi, { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const POOL_NM = ${JSON.stringify(realPoolNm)};
const TARGET_ROOT = ${JSON.stringify(realTargetRoot)};
const OVERLAY_ROOT = ${JSON.stringify(realOverlay)};
const WORKSPACES = ${JSON.stringify(wsMap)};

function normCmp(p) {
  const r = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
}
function inside(child, parent) {
  const c = normCmp(child);
  const p = normCmp(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
function matchExportTarget(entry, conds) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const m = matchExportTarget(item, conds);
      if (m) return m;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    for (const key of Object.keys(entry)) {
      if (conds.includes(key)) {
        const m = matchExportTarget(entry[key], conds);
        if (m) return m;
      }
    }
  }
  return null;
}
function resolveWorkspacePackage(pkgName, subpath, mode) {
  const relDir = WORKSPACES[pkgName];
  if (!relDir) return null;
  const wsDir = fs.realpathSync(path.join(TARGET_ROOT, relDir));
  const pkg = JSON.parse(fs.readFileSync(path.join(wsDir, 'package.json'), 'utf8'));
  const conds = mode === 'require' ? ['node', 'require', 'default'] : ['node', 'import', 'default'];
  const subKey = subpath ? './' + subpath : '.';
  let relTarget = null;
  if (pkg.exports !== undefined && pkg.exports !== null) {
    const exps = pkg.exports;
    if (typeof exps === 'string' || Array.isArray(exps)) {
      if (subKey !== '.') {
        const err = new Error("Package subpath '" + subKey + "' is not defined by \\"exports\\" in " + path.join(wsDir, 'package.json'));
        err.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
        throw err;
      }
      relTarget = matchExportTarget(exps, conds);
    } else if (typeof exps === 'object') {
      const hasSubKeys = Object.keys(exps).some(k => k.startsWith('.'));
      if (!hasSubKeys) {
        if (subKey !== '.') {
          const err = new Error("Package subpath '" + subKey + "' is not defined by \\"exports\\" in " + path.join(wsDir, 'package.json'));
          err.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
          throw err;
        }
        relTarget = matchExportTarget(exps, conds);
      } else if (Object.prototype.hasOwnProperty.call(exps, subKey)) {
        relTarget = matchExportTarget(exps[subKey], conds);
      } else {
        for (const [pat, val] of Object.entries(exps)) {
          const star = pat.indexOf('*');
          if (star === -1) continue;
          const prefix = pat.slice(0, star);
          const suffix = pat.slice(star + 1);
          if (subKey.startsWith(prefix) && subKey.endsWith(suffix) && subKey.length >= prefix.length + suffix.length) {
            const matched = matchExportTarget(val, conds);
            if (matched) {
              const mid = subKey.slice(prefix.length, subKey.length - suffix.length);
              relTarget = matched.replaceAll('*', mid);
              break;
            }
          }
        }
      }
    }
    if (!relTarget) {
      const err = new Error("Package subpath '" + subKey + "' is not defined by \\"exports\\" in " + path.join(wsDir, 'package.json'));
      err.code = 'ERR_PACKAGE_PATH_NOT_EXPORTED';
      throw err;
    }
  } else {
    relTarget = subKey === '.' ? (pkg.main || './index.js') : subKey;
  }
  const full = path.resolve(wsDir, relTarget);
  if (!inside(full, wsDir) || !fs.existsSync(full)) {
    const err = new Error("Cannot resolve workspace export '" + pkgName + (subpath ? '/' + subpath : '') + "' inside " + wsDir);
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  }
  const realFull = fs.realpathSync(full);
  if (!inside(realFull, wsDir)) {
    const err = new Error('Workspace export resolved outside worktree directory');
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  }
  return realFull;
}
function splitBareSpecifier(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('file:') || spec.startsWith('data:') || spec.startsWith('\\\\') || /^[A-Za-z]:/.test(spec)) {
    return null;
  }
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    if (parts.length < 2) return null;
    return { pkg: parts[0] + '/' + parts[1], subpath: parts.slice(2).join('/') };
  }
  const idx = spec.indexOf('/');
  return idx < 0 ? { pkg: spec, subpath: '' } : { pkg: spec.slice(0, idx), subpath: spec.slice(idx + 1) };
}
function assertResolvedInsidePoolOrTarget(resolvedPath, spec) {
  let real;
  try { real = fs.realpathSync(resolvedPath); } catch { real = path.resolve(resolvedPath); }
  if (!inside(real, TARGET_ROOT) && !inside(real, POOL_NM) && !inside(real, OVERLAY_ROOT)) {
    const err = new Error("ANCESTOR_POOL_ESCAPE_BLOCKED: Bare specifier '" + spec + "' resolved outside pool/worktree to " + real);
    err.code = 'ERR_MODULE_NOT_FOUND';
    throw err;
  }
}

if (typeof moduleApi.registerHooks === 'function') {
  moduleApi.registerHooks({
    resolve(specifier, context, nextResolve) {
      const bare = splitBareSpecifier(specifier);
      if (bare && Object.prototype.hasOwnProperty.call(WORKSPACES, bare.pkg)) {
        const resolved = resolveWorkspacePackage(bare.pkg, bare.subpath, 'import');
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
      const out = nextResolve(specifier, context);
      if (bare && out?.url?.startsWith('file:')) {
        assertResolvedInsidePoolOrTarget(fileURLToPath(out.url), specifier);
      }
      return out;
    },
  });
}

const ModuleCtor = createRequire(import.meta.url)('node:module');
const origResolve = ModuleCtor._resolveFilename;
ModuleCtor._resolveFilename = function wrappedResolveFilename(request, parent, isMain, options) {
  const bare = splitBareSpecifier(request);
  if (bare && Object.prototype.hasOwnProperty.call(WORKSPACES, bare.pkg)) {
    return resolveWorkspacePackage(bare.pkg, bare.subpath, 'require');
  }
  const resolved = origResolve.call(this, request, parent, isMain, options);
  if (bare && typeof resolved === 'string' && path.isAbsolute(resolved)) {
    assertResolvedInsidePoolOrTarget(resolved, request);
  }
  return resolved;
};
`;
}

/**
 * 为指定 Worktree 或独立验证目录在树外构建只读 Workspace 解析钩子与包 `bin/` 包装器。
 */
export function prepareWorkspaceOverlayEnv({
  poolDir,
  targetRootDir,
  overlayDir,
  workspaces = [],
} = {}) {
  if (fs.existsSync(overlayDir)) {
    throw new Error(`Overlay directory already exists: ${overlayDir}`);
  }
  fs.mkdirSync(overlayDir, { recursive: false });
  try {
    const binDir = path.join(overlayDir, 'bin');
    fs.mkdirSync(binDir, { recursive: false });
    const registerFile = path.join(overlayDir, 'ws-register.mjs');
    fs.writeFileSync(registerFile, buildRegisterHookScript({ poolDir, targetRootDir, overlayDir, workspaces }), 'utf8');

    for (const ws of workspaces) {
      if (!ws.bin) continue;
      const binEntries = typeof ws.bin === 'string'
        ? [[ws.name.includes('/') ? ws.name.split('/')[1] : ws.name, ws.bin]]
        : (typeof ws.bin === 'object' ? Object.entries(ws.bin) : []);
      for (const [cmdName, relScript] of binEntries) {
        if (!/^[a-zA-Z0-9._-]+$/.test(cmdName) || typeof relScript !== 'string') continue;
        const targetScript = path.resolve(targetRootDir, ws.relDir, relScript);
        if (!isSameOrInside(targetScript, path.join(targetRootDir, ws.relDir))) continue;
        const loaderHref = pathToFileURL(registerFile).href;
        // POSIX 包装器
        const shPath = path.join(binDir, cmdName);
        fs.writeFileSync(
          shPath,
          `#!/bin/sh\nexec "${process.execPath}" --import="${loaderHref}" "${targetScript}" "$@"\n`,
          { encoding: 'utf8', mode: 0o755 },
        );
        if (process.platform === 'win32') {
          const cmdPath = path.join(binDir, `${cmdName}.cmd`);
          fs.writeFileSync(
            cmdPath,
            `@echo off\r\n"${process.execPath}" "--import=${loaderHref}" "${targetScript}" %*\r\n`,
            'utf8',
          );
        }
      }
    }

    return {
      overlayDir,
      registerFile,
      binDir,
      extraEnv: {
        NODE_OPTIONS: `--import=${pathToFileURL(registerFile).href}`,
      },
      prependPathDirs: [binDir, path.join(poolDir, 'node_modules', '.bin')],
    };
  } catch (err) {
    try { fs.rmSync(overlayDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

const CARGO_CREDENTIAL_FILENAMES = new Set([
  'credentials',
  'credentials.toml',
  'config',
  'config.toml',
  '.netrc',
]);

/**
 * 构建引擎托管的多语言外部只读缓存与每 attempt 独立构建目录环境变量，严格防凭据文件与写域混串。
 */
export function buildPolyglotCacheEnv({
  dataDir,
  attemptShortId,
  ecosystems = [],
} = {}) {
  const root = path.resolve(dataDir);
  const poolsRoot = path.join(root, 'cache-pools');
  const attemptCacheDir = path.join(root, 'cache-work', String(attemptShortId));
  fs.mkdirSync(poolsRoot, { recursive: true });
  const ecoSet = new Set(Array.isArray(ecosystems) ? ecosystems.map(e => String(e).toLowerCase()) : []);
  if (ecoSet.has('rust')) {
    const cargoHomeCheck = path.join(poolsRoot, 'cargo-home');
    if (fs.existsSync(cargoHomeCheck)) {
      for (const ent of fs.readdirSync(cargoHomeCheck, { withFileTypes: true })) {
        if (CARGO_CREDENTIAL_FILENAMES.has(ent.name.toLowerCase())) {
          throw Object.assign(
            new Error(`Refusing shared CARGO_HOME containing potential credential/config file: ${ent.name}`),
            { code: 'CREDENTIAL_FILE_IN_CACHE', file: ent.name },
          );
        }
      }
    }
  }
  fs.mkdirSync(attemptCacheDir, { recursive: true });

  const env = {};
  const sharedCacheDirs = [];

  try {
    if (ecoSet.has('python')) {
      const pipCache = path.join(poolsRoot, 'pip');
      const uvCache = path.join(poolsRoot, 'uv');
      const venvDir = path.join(attemptCacheDir, 'venv');
      fs.mkdirSync(pipCache, { recursive: true });
      fs.mkdirSync(uvCache, { recursive: true });
      fs.mkdirSync(venvDir, { recursive: true });
      env.PIP_CACHE_DIR = pipCache;
      env.UV_CACHE_DIR = uvCache;
      env.VIRTUAL_ENV = venvDir;
      sharedCacheDirs.push(pipCache, uvCache);
    }

    if (ecoSet.has('rust')) {
      const cargoHome = path.join(poolsRoot, 'cargo-home');
      const cargoTarget = path.join(attemptCacheDir, 'cargo-target');
      fs.mkdirSync(cargoHome, { recursive: true });
      fs.mkdirSync(cargoTarget, { recursive: true });
      for (const ent of fs.readdirSync(cargoHome, { withFileTypes: true })) {
        if (CARGO_CREDENTIAL_FILENAMES.has(ent.name.toLowerCase())) {
          throw Object.assign(
            new Error(`Refusing shared CARGO_HOME containing potential credential/config file: ${ent.name}`),
            { code: 'CREDENTIAL_FILE_IN_CACHE', file: ent.name },
          );
        }
      }
      env.CARGO_HOME = cargoHome;
      env.CARGO_TARGET_DIR = cargoTarget;
      sharedCacheDirs.push(cargoHome);
    }

    if (ecoSet.has('go')) {
      const goMod = path.join(poolsRoot, 'go-mod');
      const goBuild = path.join(attemptCacheDir, 'go-build');
      const goTmp = path.join(attemptCacheDir, 'go-tmp');
      fs.mkdirSync(goMod, { recursive: true });
      fs.mkdirSync(goBuild, { recursive: true });
      fs.mkdirSync(goTmp, { recursive: true });
      env.GOMODCACHE = goMod;
      env.GOCACHE = goBuild;
      env.GOTMPDIR = goTmp;
      sharedCacheDirs.push(goMod);
    }

    for (const [k, v] of Object.entries(env)) {
      if (isSecretEnvEntry(k, v)) {
        throw Object.assign(new Error(`Secret env entry forbidden in cache env: ${k}`), { code: 'SECRET_ENV_FORBIDDEN', key: k });
      }
    }

    return {
      env,
      attemptCacheDir,
      sharedCacheDirs,
    };
  } catch (err) {
    try { fs.rmSync(attemptCacheDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}
