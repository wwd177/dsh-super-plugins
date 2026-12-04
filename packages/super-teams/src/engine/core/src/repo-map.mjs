import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'work',
  '.next',
  'target',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx|py|go|rs)$|_test\.(?:py|go)$/i;
const MANIFEST_NAMES = new Set(['package.json', 'pnpm-workspace.yaml', 'Cargo.toml', 'pyproject.toml', 'go.mod']);
const CODE_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|py|rs|go)$/i;

function normalizeCompare(p) {
  const res = path.resolve(p);
  return process.platform === 'win32' ? res.toLowerCase() : res;
}

function assertSafeRealDir(dirPath, label) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error(`${label} must be a non-empty directory path`);
  }
  const st = fs.lstatSync(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} cannot be a symbolic link or non-directory: ${dirPath}`);
  }
  const real = fs.realpathSync(dirPath);
  if (normalizeCompare(real) !== normalizeCompare(dirPath)) {
    throw new Error(`${label} resolved through link/junction: ${dirPath} -> ${real}`);
  }
  return real;
}

function assertInsideRealRoot(realRoot, targetPath, label) {
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, realTarget);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
    throw new Error(`${label} escapes repository root: ${targetPath}`);
  }
  return realTarget;
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function extractPackageSummary(relPath, rawJson) {
  try {
    const pkg = JSON.parse(rawJson);
    const parts = [];
    if (pkg.name) parts.push(`name=${pkg.name}`);
    if (pkg.main) parts.push(`main=${pkg.main}`);
    if (pkg.module) parts.push(`module=${pkg.module}`);
    if (pkg.exports && typeof pkg.exports === 'object') {
      parts.push(`exports=${Object.keys(pkg.exports).slice(0, 6).join(',')}`);
    } else if (typeof pkg.exports === 'string') {
      parts.push(`exports=${pkg.exports}`);
    }
    if (pkg.scripts?.test) parts.push(`test="${String(pkg.scripts.test).slice(0, 60)}"`);
    return `${relPath}: ${parts.join(' ')}`.trim();
  } catch {
    return `${relPath} (invalid json)`;
  }
}

function extractTopLevelExports(relPath, content) {
  const ext = path.extname(relPath).toLowerCase();
  const names = [];
  const seen = new Set();
  const add = item => {
    const clean = String(item ?? '').trim();
    if (clean && !seen.has(clean) && names.length < 16) {
      seen.add(clean);
      names.push(clean);
    }
  };
  const lines = String(content ?? '').split(/\r?\n/).slice(0, 350);

  if (['.js', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
    for (const line of lines) {
      const m1 = /^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]{0,50})/.exec(line);
      if (m1) { add(`${m1[1]}(${m1[2].trim()})`); continue; }
      const m2 = /^\s*export\s+(?:class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (m2) { add(m2[1]); continue; }
      const m3 = /^\s*export\s*\{([^}]+)\}/.exec(line);
      if (m3) {
        for (const sym of m3[1].split(',').slice(0, 8)) {
          add(sym.trim().split(/\s+as\s+/)[0]);
        }
        continue;
      }
      const m4 = /^\s*export\s+default\s+(?:async\s+function\s+|class\s+)?([A-Za-z_$][\w$]*)?/.exec(line);
      if (m4) add(m4[1] ? `default:${m4[1]}` : 'default');
    }
  } else if (ext === '.py') {
    for (const line of lines) {
      const m = /^(?:async\s+def|def|class)\s+([A-Za-z_][\w]*)\s*(\([^)]{0,45}\))?/.exec(line);
      if (m && !m[1].startsWith('_')) add(m[2] ? `${m[1]}${m[2]}` : m[1]);
    }
  } else if (ext === '.rs') {
    for (const line of lines) {
      const m = /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait|mod|type|const)\s+([A-Za-z_][\w]*)/.exec(line);
      if (m) add(m[1]);
    }
  } else if (ext === '.go') {
    for (const line of lines) {
      const m = /^func\s+(?:\([^)]+\)\s+)?([A-Z][\w]*)\s*\(/.exec(line);
      if (m) add(m[1]);
    }
  }
  return names;
}

/**
 * 构建绑定仓库路径/基线提交的确定性轻量 Repo-Map（纯 Node 静态解析，零依赖，硬上限 <= maxBytes UTF-8）。
 * 优先保证根目录与 workspaces 子包入口、测试入口不被顶层符号列表截断。
 */
export function buildRepoMap({
  repoPath,
  baseCommit = null,
  maxBytes = 4096,
} = {}) {
  const realRepo = assertSafeRealDir(repoPath, 'repoPath');
  const cap = Number.isInteger(maxBytes) && maxBytes >= 512 ? Math.min(maxBytes, 16384) : 4096;

  const packageLines = [];
  const testEntries = [];
  const codeFiles = [];
  let walkedFiles = 0;
  let checkedDirEntries = 0;
  let budgetTruncated = false;
  const MAX_FILES = 4000;
  const MAX_DIR_ENTRIES = 6000;
  const hasBaseCommit = baseCommit !== null && baseCommit !== undefined && String(baseCommit).trim() !== '';
  const cleanBaseCommit = hasBaseCommit ? String(baseCommit).trim() : null;
  if (hasBaseCommit && !/^[0-9a-f]{7,64}$/i.test(cleanBaseCommit)) {
    throw Object.assign(
      new Error(`Invalid baseCommit OID for repo-map: "${cleanBaseCommit}"`),
      { code: 'REPO_MAP_INVALID_BASE_COMMIT' },
    );
  }

  const readCommittedBlob = oid => {
    try {
      return execFileSync('git', ['cat-file', '-p', oid], {
        cwd: realRepo,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 512 * 1024,
      });
    } catch {
      return null;
    }
  };

  let usedGitTree = false;
  let resolvedBaseCommit = null;
  if (cleanBaseCommit) {
    try {
      resolvedBaseCommit = execFileSync('git', ['rev-parse', '--verify', `${cleanBaseCommit}^{commit}`], {
        cwd: realRepo,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024,
      }).trim();
    } catch (err) {
      throw Object.assign(
        new Error(`Failed to resolve committed git tree ${cleanBaseCommit} for repo-map: ${err.message}`),
        { code: 'REPO_MAP_GIT_TREE_FAILED', baseCommit: cleanBaseCommit },
      );
    }

    usedGitTree = true;
    const MAX_GIT_LS_TREE_CALLS = 250;
    const queue = [{ oid: resolvedBaseCommit, prefix: '', depth: 0 }];
    let queueIdx = 0;
    let lsCalls = 0;

    while (queueIdx < queue.length) {
      if (walkedFiles >= MAX_FILES || checkedDirEntries >= MAX_DIR_ENTRIES || lsCalls >= MAX_GIT_LS_TREE_CALLS) {
        budgetTruncated = true;
        break;
      }
      const node = queue[queueIdx++];
      lsCalls++;
      let lsRaw;
      try {
        lsRaw = execFileSync('git', ['ls-tree', '-l', '-z', node.oid], {
          cwd: realRepo,
          encoding: 'utf8',
          windowsHide: true,
          maxBuffer: 64 * 1024 * 1024,
        });
      } catch (err) {
        throw Object.assign(
          new Error(`Failed to read git tree ${node.oid} (baseCommit ${resolvedBaseCommit}): ${err.message}`),
          { code: 'REPO_MAP_GIT_TREE_FAILED', baseCommit: resolvedBaseCommit },
        );
      }
      const records = lsRaw.split('\0').filter(Boolean);
      for (const rec of records) {
        if (walkedFiles >= MAX_FILES || checkedDirEntries >= MAX_DIR_ENTRIES) {
          budgetTruncated = true;
          break;
        }
        checkedDirEntries++;
        const tabIdx = rec.indexOf('\t');
        if (tabIdx < 0) continue;
        const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
        const entryName = rec.slice(tabIdx + 1).replace(/\\/g, '/');
        const mode = meta[0];
        const type = meta[1];
        const oid = meta[2];
        const sizeBytes = Number(meta[3]);
        // Skip symlinks (120000) and submodules/gitlinks (160000)
        if (mode === '120000' || mode === '160000') continue;
        const childRel = node.prefix ? `${node.prefix}/${entryName}` : entryName;
        if (type === 'tree') {
          if (SKIP_DIRS.has(entryName)) continue;
          if (node.depth >= 10) {
            budgetTruncated = true;
            continue;
          }
          queue.push({ oid, prefix: childRel, depth: node.depth + 1 });
          continue;
        }
        if (type !== 'blob') continue;
        const baseName = entryName.split('/').at(-1) || entryName;
        walkedFiles++;
        if (MANIFEST_NAMES.has(baseName)) {
          if (baseName === 'package.json' && Number.isFinite(sizeBytes) && sizeBytes <= 256 * 1024) {
            const raw = readCommittedBlob(oid);
            packageLines.push(raw !== null ? extractPackageSummary(childRel, raw) : childRel);
          } else {
            packageLines.push(childRel);
          }
        }
        if (TEST_FILE_RE.test(childRel)) {
          testEntries.push(childRel);
        } else if (CODE_EXT_RE.test(baseName) && (!Number.isFinite(sizeBytes) || sizeBytes <= 256 * 1024)) {
          codeFiles.push({ rel: childRel, oid });
        }
      }
    }
    if (queueIdx < queue.length) {
      budgetTruncated = true;
    }
  } else {
    const walk = (dir, rel, depth) => {
      if (depth > 10 || walkedFiles >= MAX_FILES || checkedDirEntries >= MAX_DIR_ENTRIES) {
        budgetTruncated = true;
        return;
      }
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (walkedFiles >= MAX_FILES || checkedDirEntries >= MAX_DIR_ENTRIES) {
          budgetTruncated = true;
          break;
        }
        checkedDirEntries++;
        if (SKIP_DIRS.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) continue; // 安全边界：绝不跟随仓库内 symlink/junction
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (st.isDirectory()) {
          const realChild = assertInsideRealRoot(realRepo, full, childRel);
          if (normalizeCompare(realChild) !== normalizeCompare(full)) continue;
          walk(full, childRel, depth + 1);
        } else if (st.isFile()) {
          assertInsideRealRoot(realRepo, full, childRel);
          walkedFiles++;
          if (MANIFEST_NAMES.has(ent.name)) {
            if (ent.name === 'package.json') {
              try {
                const raw = fs.readFileSync(full, 'utf8');
                packageLines.push(extractPackageSummary(childRel, raw));
              } catch {
                packageLines.push(childRel);
              }
            } else {
              packageLines.push(childRel);
            }
          }
          if (TEST_FILE_RE.test(childRel)) {
            testEntries.push(childRel);
          } else if (CODE_EXT_RE.test(ent.name) && st.size <= 256 * 1024) {
            codeFiles.push({ rel: childRel, full });
          }
        }
      }
    };

    walk(realRepo, '', 0);
  }

  const exportLines = [];
  for (const cf of codeFiles) {
    if (exportLines.length >= 80) break;
    let content = null;
    if (cf.oid) {
      content = readCommittedBlob(cf.oid);
    } else if (cf.full) {
      try { content = fs.readFileSync(cf.full, 'utf8'); } catch {}
    }
    if (content === null) continue;
    const syms = extractTopLevelExports(cf.rel, content);
    exportLines.push(syms.length ? `${cf.rel}: ${syms.join(', ')}` : cf.rel);
  }

  const effectiveBaseCommit = usedGitTree ? resolvedBaseCommit : null;
  const headerLines = [
    effectiveBaseCommit
      ? `REPO_MAP baseCommit=${effectiveBaseCommit} source=git-tree files=${walkedFiles} packages=${packageLines.length} tests=${testEntries.length}`
      : `REPO_MAP source=working-tree files=${walkedFiles} packages=${packageLines.length} tests=${testEntries.length}`,
  ];
  let out = headerLines.join('\n');
  let truncated = budgetTruncated;
  let pkgIncluded = 0;
  let testsIncluded = 0;
  let exportsIncluded = 0;

  const tryAppendSection = (title, items, onInclude) => {
    if (!items.length) return;
    const secHead = `\n[${title}]\n`;
    if (Buffer.byteLength(out + secHead, 'utf8') > cap) {
      truncated = true;
      return;
    }
    let next = out + secHead;
    for (let i = 0; i < items.length; i++) {
      const line = `${items[i]}\n`;
      if (Buffer.byteLength(next + line, 'utf8') > cap - 32) {
        truncated = true;
        break;
      }
      next += line;
      onInclude();
    }
    out = next;
  };

  tryAppendSection('PACKAGES_AND_ENTRYPOINTS', packageLines, () => { pkgIncluded++; });
  tryAppendSection('TEST_ENTRYPOINTS', testEntries, () => { testsIncluded++; });
  tryAppendSection('CODE_EXPORTS', exportLines, () => { exportsIncluded++; });

  if (truncated && Buffer.byteLength(out + '\n[TRUNCATED]', 'utf8') <= cap) {
    out += '\n[TRUNCATED]';
  }
  out = truncateUtf8Bytes(out, cap);

  const bytes = Buffer.byteLength(out, 'utf8');
  const sha256 = createHash('sha256').update(`${effectiveBaseCommit ?? ''}\n${usedGitTree ? 'git-tree' : 'working-tree'}\n${out}`, 'utf8').digest('hex');

  return {
    text: out,
    sha256,
    bytes,
    maxBytes: cap,
    truncated,
    baseCommit: effectiveBaseCommit,
    fileCount: walkedFiles,
    entrypointCount: packageLines.length + testEntries.length,
    coverage: {
      packageEntrypointsTotal: packageLines.length,
      packageEntrypointsIncluded: pkgIncluded,
      testFilesTotal: testEntries.length,
      testFilesIncluded: testsIncluded,
      codeFilesScanned: codeFiles.length,
      exportedFilesIncluded: exportsIncluded,
      checkedDirEntries,
      budgetTruncated,
      sourceMode: usedGitTree ? 'git-tree' : 'working-tree',
    },
  };
}
