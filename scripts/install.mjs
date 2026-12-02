#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const ENGINE_VERSION = '0.21.0-dsh.1';
const SUPERAGENT_VERSION = '1.26.0-dsh.1';
const SUPER_TEAMS_VERSION = '0.18.0-dsh.1';
const EXPECTED_CORE_VERSION = '0.20.0';

const PLUGIN_NAMES = ['@local/dsh-superagent-menu', '@local/dsh-super-teams'];
const SKILL_ENTRIES = [
  { name: 'superagent-workflow', package: 'superagent', version: SUPERAGENT_VERSION },
  { name: 'workflow-quality', package: 'superagent', version: SUPERAGENT_VERSION },
  { name: 'development-handoff', package: 'superagent', version: SUPERAGENT_VERSION },
  { name: 'super-teams', package: 'super-teams', version: SUPER_TEAMS_VERSION },
];

function parseArgs(argv) {
  const opts = {
    mode: 'install',
    profile: process.env.DSH_PROFILE || 'desktop',
    dshHome: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    dshCli: process.env.DSH_CLI || '',
    dshInstallDir: process.env.DSH_INSTALL_DIR || '',
    backupRoot: '',
    purgeData: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--verify') opts.mode = 'verify';
    else if (arg === '--preflight') opts.mode = 'preflight';
    else if (arg === '--doctor') opts.mode = 'doctor';
    else if (arg === '--uninstall') opts.mode = 'uninstall';
    else if (arg === '--install') opts.mode = 'install';
    else if (arg === '--purge-data') opts.purgeData = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--profile' && argv[i + 1]) opts.profile = argv[++i];
    else if (arg === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i];
    else if (arg === '--dsh-cli' && argv[i + 1]) opts.dshCli = argv[++i];
    else if (arg === '--dsh-install-dir' && argv[i + 1]) opts.dshInstallDir = argv[++i];
    else if (arg === '--backup-root' && argv[i + 1]) opts.backupRoot = argv[++i];
    else if (arg === '--profile' || arg === '--dsh-home' || arg === '--dsh-cli' || arg === '--dsh-install-dir' || arg === '--backup-root') {
      throw new Error(`Option ${arg} requires a value`);
    }
    else if (arg === '-h' || arg === '--help') {
      console.log([
        'Usage: node scripts/install.mjs [options]',
        '',
        'Modes:',
        '  --install              Install or upgrade SuperAgent + Super Teams + 4 skills (default)',
        '  --preflight            Read-only pre-install readiness audit (never creates or modifies files)',
        '  --verify               Verify existing installation integrity without modifying files',
        '  --doctor               Read-only combined readiness, installation, and Shared Core diagnostic',
        '  --uninstall            Remove SuperAgent + Super Teams plugins and 4 skills cleanly',
        '',
        'Options:',
        '  --profile <name>       Target DeepSeek Harness profile (default: desktop)',
        '  --dsh-home <dir>       DeepSeek Harness home directory (default: ~/.dsh or $DSH_HOME)',
        '  --dsh-cli <file>       Explicit path to dsh / dsh.cmd CLI binary',
        '  --dsh-install-dir <d>  DeepSeek Harness app installation directory',
        '  --purge-data           With --uninstall, delete ONLY profiles/<profile>/plugin-data/dsh-super-teams (never sibling profiles or legacy root plugin-data)',
        '  --json                 Emit machine-readable JSON output (ideal for AI agents)',
      ].join('\n'));
      process.exit(0);
    }
  }
  opts.profile = String(opts.profile || '').trim();
  if (!opts.profile || opts.profile === '.' || opts.profile === '..' || /[\/\\]|\.\.|[\x00-\x1f\x7f]/.test(opts.profile)) {
    throw new Error(`Invalid profile name "${opts.profile}": must be a single safe directory segment`);
  }
  opts.dshHome = path.resolve(opts.dshHome);
  return opts;
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function findOnPath(binNames) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

export function resolveDshCli({ dshCli, dshInstallDir }) {
  const candidates = [];
  if (dshCli) candidates.push(path.resolve(dshCli));
  if (dshInstallDir) {
    const base = path.resolve(dshInstallDir);
    if (process.platform === 'win32') {
      candidates.push(path.join(base, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    } else if (process.platform === 'darwin') {
      candidates.push(path.join(base, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'));
      candidates.push(path.join(base, 'resources', 'runtime', 'cli', 'bin', 'dsh'));
    } else {
      candidates.push(path.join(base, 'resources', 'runtime', 'cli', 'bin', 'dsh'));
    }
  }

  const fromPath = findOnPath(process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh']);
  if (fromPath) candidates.push(fromPath);

  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    candidates.push(
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(progFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
    );
  } else {
    candidates.push(
      '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh',
      '/opt/deepseek-harness/resources/runtime/cli/bin/dsh',
      '/usr/lib/deepseek-harness/resources/runtime/cli/bin/dsh',
      path.join(home, '.local', 'share', 'deepseek-harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'),
      path.join(home, '.local', 'bin', 'dsh'),
    );
  }

  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  throw new Error(
    `Could not locate DeepSeek Harness CLI (dsh / dsh.cmd). Pass --dsh-cli <path> or --dsh-install-dir <dir>. Checked: ${candidates.join(', ')}`
  );
}

function resolvePackageSourceRoot() {
  const candidates = [
    path.join(REPO_ROOT, 'packages'),
    REPO_ROOT,
  ];
  for (const root of candidates) {
    if (
      fs.existsSync(path.join(root, 'superagent', 'package.json')) &&
      fs.existsSync(path.join(root, 'super-teams', 'package.json'))
    ) {
      return root;
    }
  }
  throw new Error(`Cannot find superagent and super-teams package directories under ${REPO_ROOT}`);
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

function removeEntrySafe(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    // On Windows directory junctions, lstatSync().isSymbolicLink() is true; unlinkSync/rmdirSync removes only the junction reparse point.
    try {
      fs.unlinkSync(targetPath);
    } catch {
      fs.rmdirSync(targetPath);
    }
    return;
  }
  fs.rmSync(targetPath, { recursive: true, force: true });
}

async function removeEntryWithRetry(targetPath, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    try {
      removeEntrySafe(targetPath);
      return;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code) || i === attempts - 1) throw err;
      await sleepMs(40 * (i + 1));
    }
  }
}

async function renameWithRetry(srcPath, dstPath, attempts = 10) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code) || i === attempts - 1) throw err;
      await sleepMs(40 * (i + 1));
    }
  }
}

async function copyFileWithRetry(srcFile, dstFile, attempts = 8) {
  for (let i = 0; i < attempts; i++) {
    try {
      fs.copyFileSync(srcFile, dstFile);
      return;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code) || i === attempts - 1) throw err;
      await sleepMs(40 * (i + 1));
    }
  }
}

async function syncPlainTreeInPlace(srcDir, dstDir, allowedRoot = null) {
  const srcFull = path.resolve(srcDir);
  const dstFull = path.resolve(dstDir);
  if (allowedRoot) {
    assertSafeDeletionTarget(fs.realpathSync(allowedRoot), dstFull);
  }
  try {
    const st = fs.lstatSync(dstFull);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      await removeEntryWithRetry(dstFull);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(dstFull, { recursive: true });

  const expected = new Map();
  for (const entry of fs.readdirSync(srcFull, { withFileTypes: true })) {
    expected.set(entry.name, entry.isDirectory());
  }

  for (const existing of fs.readdirSync(dstFull, { withFileTypes: true })) {
    const dstChild = path.join(dstFull, existing.name);
    let childIsSymlink = existing.isSymbolicLink();
    try {
      childIsSymlink = fs.lstatSync(dstChild).isSymbolicLink();
    } catch {}
    if (childIsSymlink || !expected.has(existing.name) || expected.get(existing.name) !== existing.isDirectory()) {
      await removeEntryWithRetry(dstChild);
    }
  }

  for (const entry of fs.readdirSync(srcFull, { withFileTypes: true })) {
    const srcChild = path.join(srcFull, entry.name);
    const dstChild = path.join(dstFull, entry.name);
    if (entry.isDirectory()) {
      await syncPlainTreeInPlace(srcChild, dstChild, allowedRoot);
    } else if (entry.isFile()) {
      try {
        if (fs.lstatSync(dstChild).isSymbolicLink()) await removeEntryWithRetry(dstChild);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      await copyFileWithRetry(srcChild, dstChild);
    }
  }
}

async function replaceDirectoryAtomicOrInPlace(stagedDir, dstDir, allowedRoot = null) {
  if (allowedRoot) {
    assertSafeDeletionTarget(fs.realpathSync(allowedRoot), dstDir);
  }
  try {
    const st = fs.lstatSync(dstDir);
    if (st.isSymbolicLink()) await removeEntryWithRetry(dstDir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  try {
    await removeEntryWithRetry(dstDir);
    await renameWithRetry(stagedDir, dstDir);
  } catch (err) {
    if (!TRANSIENT_FS_CODES.has(err?.code) && err?.code !== 'EXDEV') throw err;
    await syncPlainTreeInPlace(stagedDir, dstDir, allowedRoot);
    try { await removeEntryWithRetry(stagedDir); } catch {}
  }
}

function copyPlainTree(srcDir, dstDir) {
  const srcFull = path.resolve(srcDir);
  const dstFull = path.resolve(dstDir);
  fs.mkdirSync(dstFull, { recursive: true });
  for (const entry of fs.readdirSync(srcFull, { withFileTypes: true })) {
    const srcChild = path.join(srcFull, entry.name);
    const dstChild = path.join(dstFull, entry.name);
    if (entry.isDirectory()) {
      copyPlainTree(srcChild, dstChild);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcChild, dstChild);
    }
  }
}

function collectRelativeFiles(rootDir, current = rootDir, out = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) collectRelativeFiles(rootDir, full, out);
    else if (entry.isFile()) out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
  }
  return out;
}

function killCliProcessTree(child) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 8000,
      });
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

async function runDshCli(dshCli, args, dshHome = null) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.ELECTRON_RUN_AS_NODE;
  if (dshHome) cleanEnv.DSH_HOME = dshHome;

  const parsedTimeout = Number(process.env.DSH_CLI_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? Math.max(50, parsedTimeout) : 120000;

  let cmd;
  let spawnArgs;
  let spawnOpts;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(dshCli)) {
    // Pass executable and arguments via environment variables so cmd.exe performs single-pass
    // expansion without re-expanding literal %VAR% tokens or breaking on spaces/metacharacters.
    cleanEnv.DSH_CLI_BIN = dshCli;
    const argRefs = args.map((val, idx) => {
      const key = `DSH_CLI_ARG_${idx}`;
      cleanEnv[key] = String(val);
      return `"%${key}%"`;
    });
    const cmdLine = `"%DSH_CLI_BIN%" ${argRefs.join(' ')}`.trim();
    cmd = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', `"${cmdLine}"`];
    spawnOpts = {
      env: cleanEnv,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    };
  } else {
    cmd = dshCli;
    spawnArgs = args;
    spawnOpts = {
      env: cleanEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    };
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(cmd, spawnArgs, spawnOpts);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnErr = null;
    let settled = false;
    let exitWaitTimer = null;

    child.stdout?.on('data', chunk => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', chunk => {
      if (stderr.length < 1024 * 1024) stderr += chunk.toString('utf8');
    });

    const finalize = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (exitWaitTimer) clearTimeout(exitWaitTimer);
      if (timedOut) {
        reject(new Error(`dsh CLI timed out after ${timeoutMs}ms and process tree was terminated:\n${(stdout + '\n' + stderr).trim()}`.trim()));
        return;
      }
      if (spawnErr) {
        reject(new Error(`dsh CLI failed to start: ${spawnErr.message}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`dsh CLI exited with status ${code}:\n${(stdout + '\n' + stderr).trim()}`.trim()));
        return;
      }
      resolve({ status: 0, stdout, stderr });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killCliProcessTree(child);
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      // Await full child termination before resolving/rejecting so caller lock release never races live CLI I/O.
      exitWaitTimer = setTimeout(() => finalize(null), 3000);
      exitWaitTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on('error', err => {
      spawnErr = err;
      if (child.exitCode !== null || child.pid === undefined) finalize(null);
    });
    child.on('close', code => {
      finalize(code);
    });
  });
}

function snapshotProtectedFiles(dshHome) {
  const list = [];
  for (const name of ['.credentials.yaml', '.env', 'cordis.patch.yml']) {
    const file = path.join(dshHome, name);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      list.push({ path: file, sha256: sha256File(file) });
    }
  }
  return list;
}

function assertProtectedUnchanged(protectedList) {
  for (const item of protectedList) {
    const current = sha256File(item.path);
    if (current !== item.sha256) {
      throw new Error(`Protected user file was unexpectedly modified: ${item.path}`);
    }
  }
}

function findNearestExistingAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      const st = fs.lstatSync(cur);
      return { ancestor: cur, exists: true, lstat: st };
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return { ancestor: cur, exists: false, lstat: null };
    cur = parent;
  }
}

function inspectPathNoLinks(targetPath, label) {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const rel = path.relative(root, resolved);
  let cur = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') return { exists: false, safe: true, checkedUpTo: cur };
      return { exists: true, safe: false, error: `Cannot inspect ${label} (${cur}): ${err.message}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { exists: true, safe: false, error: `${label} contains a symlink or non-directory at ${cur}` };
    }
    if (process.platform === 'win32') {
      const real = fs.realpathSync(cur);
      if (real.toLowerCase() !== path.resolve(cur).toLowerCase()) {
        return { exists: true, safe: false, error: `${label} traverses a Windows directory junction at ${cur} -> ${real}` };
      }
    }
  }
  return { exists: true, safe: true, resolved };
}

function verifyCoreLockInRoot(coreDir) {
  const lockPath = path.join(coreDir, 'core-lock.json');
  if (!fs.existsSync(lockPath)) {
    return { ok: false, error: `Missing core-lock.json in ${coreDir}` };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const files = lock.files || {};
  for (const [rel, expectedSha] of Object.entries(files)) {
    const target = path.join(coreDir, rel);
    if (!fs.existsSync(target) || fs.lstatSync(target).isSymbolicLink()) {
      return { ok: false, error: `Missing or symlinked core file: ${rel}` };
    }
    const actualSha = sha256File(target);
    if (actualSha !== expectedSha) {
      return { ok: false, error: `SHA-256 mismatch in core/${rel}` };
    }
  }
  const digestInput = Object.keys(files).sort().map(k => `${k}:${files[k]}\n`).join('');
  const computedBundleSha = crypto.createHash('sha256').update(Buffer.from(digestInput, 'utf8')).digest('hex');
  if (computedBundleSha !== lock.bundleSha256) {
    return { ok: false, error: `bundleSha256 mismatch (expected ${lock.bundleSha256}, computed ${computedBundleSha})` };
  }
  return {
    ok: true,
    coreVersion: lock.coreVersion,
    protocol: lock.protocol,
    fileCount: Object.keys(files).length,
    bundleSha256: lock.bundleSha256,
  };
}

/**
 * 纯只读安装前就绪预检：绝不创建 dshHome、profile、锁文件或任何临时文件。
 */
export function runPreflight(opts) {
  const dshHome = path.resolve(opts.dshHome);
  const profile = opts.profile;
  const remediations = [];
  const checks = {};

  const nodeParts = process.versions.node.split('.').map(Number);
  const nodeOk = nodeParts[0] > 22 || (nodeParts[0] === 22 && nodeParts[1] >= 13);
  checks.runtime = {
    ok: nodeOk,
    nodeVersion: process.versions.node,
    isElectronAsNode: Boolean(process.versions.electron),
    platform: process.platform,
    arch: process.arch,
  };
  if (!nodeOk) remediations.push('Upgrade Node.js to >=22.13.0 or invoke via DeepSeek Harness bundled Electron runtime (./install.ps1 or ./install.sh).');

  let sourceRoot = null;
  try {
    sourceRoot = resolvePackageSourceRoot();
    const repoCore = verifyCoreLockInRoot(path.join(sourceRoot, 'super-teams', 'src', 'engine', 'core'));
    checks.packageSource = { ok: repoCore.ok, sourceRoot, core: repoCore };
    if (!repoCore.ok) remediations.push(`Repair repository package source: ${repoCore.error}`);
  } catch (err) {
    checks.packageSource = { ok: false, error: err.message };
    remediations.push(`Ensure superagent and super-teams package directories exist under ${REPO_ROOT}.`);
  }

  try {
    const cliPath = resolveDshCli(opts);
    checks.dshCli = { ok: true, path: cliPath };
  } catch (err) {
    checks.dshCli = { ok: false, error: err.message };
    remediations.push('Launch/install DeepSeek Harness or supply --dsh-install-dir <dir> / --dsh-cli <path>.');
  }

  const dshHomeExists = fs.existsSync(dshHome);
  const dshHomeLinkAudit = dshHomeExists ? inspectPathNoLinks(dshHome, 'dshHome') : inspectPathNoLinks(path.dirname(dshHome), 'dshHome parent');
  const nearest = findNearestExistingAncestor(dshHome);
  let writable = false;
  if (nearest.exists) {
    try {
      fs.accessSync(nearest.ancestor, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
  }
  checks.dshHome = {
    ok: dshHomeExists && dshHomeLinkAudit.safe && writable,
    path: dshHome,
    exists: dshHomeExists,
    linkSafe: dshHomeLinkAudit.safe,
    nearestExistingAncestor: nearest.ancestor,
    writable,
    ...(dshHomeLinkAudit.error ? { error: dshHomeLinkAudit.error } : {}),
  };
  if (!dshHomeExists) {
    remediations.push(`dshHome (${dshHome}) does not exist yet; open DeepSeek Harness once to initialize your profile.`);
  } else if (!dshHomeLinkAudit.safe) {
    remediations.push(dshHomeLinkAudit.error);
  } else if (!writable) {
    remediations.push(`Grant write permissions to ${nearest.ancestor}.`);
  }

  const profileManifestPath = path.join(dshHome, 'profiles', profile, 'package.json');
  const profileExists = dshHomeExists && fs.existsSync(profileManifestPath);
  checks.profile = {
    ok: profileExists,
    profile,
    manifestPath: profileManifestPath,
    exists: profileExists,
  };
  if (dshHomeExists && !profileExists) {
    remediations.push(`Profile "${profile}" missing (${profileManifestPath}). Open DeepSeek Harness Desktop once to initialize this profile.`);
  }

  let lockActive = false;
  let lockHolder = null;
  if (dshHomeExists) {
    const lockPath = path.join(dshHome, '.dsh-super-plugins.lock');
    try {
      const lst = fs.lstatSync(lockPath);
      if (lst.isSymbolicLink()) {
        lockActive = true;
        lockHolder = { warning: 'Unsafe lock symlink present', path: lockPath };
      } else {
        const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (parsed && Number.isInteger(parsed.pid) && isPidAlive(parsed.pid)) {
          lockActive = true;
          lockHolder = { pid: parsed.pid, mode: parsed.mode ?? 'unknown', profile: parsed.profile ?? 'unknown' };
        }
      }
    } catch {}
  }
  checks.installLock = { ok: !lockActive, active: lockActive, ...(lockHolder ? { holder: lockHolder } : {}) };
  if (lockActive) remediations.push('Wait for the active installer/uninstaller process holding .dsh-super-plugins.lock to finish.');

  let alreadyInstalled = false;
  let installedSummary = null;
  let installedVersions = null;
  if (profileExists) {
    try {
      installedSummary = verifyInstallation({ dshHome, profile });
      alreadyInstalled = true;
      const stageRoot = path.join(dshHome, 'local-packages', 'dsh-super-plugins');
      const saPkg = readJsonSafe(path.join(stageRoot, 'superagent', 'package.json'));
      const stPkg = readJsonSafe(path.join(stageRoot, 'super-teams', 'package.json'));
      const verFile = path.join(stageRoot, 'super-teams', 'src', 'engine', 'version.mjs');
      let installedEngineVersion = null;
      if (fs.existsSync(verFile)) {
        const verText = fs.readFileSync(verFile, 'utf8');
        const m = verText.match(/ENGINE_VERSION\s*=\s*['"]([^'"]+)['"]/);
        if (m) installedEngineVersion = m[1];
      }
      const installedLock = readJsonSafe(path.join(stageRoot, 'super-teams', 'src', 'engine', 'core', 'core-lock.json'));
      installedVersions = {
        engine: installedEngineVersion,
        superagent: saPkg?.version ?? null,
        superTeams: stPkg?.version ?? null,
        sharedCore: installedLock?.coreVersion ?? null,
      };
    } catch {
      alreadyInstalled = false;
    }
  }
  checks.existingInstallation = {
    installed: alreadyInstalled,
    ...(installedSummary ? { versions: installedVersions, plugins: installedSummary.plugins } : {}),
  };

  const readyToInstall = Boolean(
    checks.runtime.ok &&
    checks.packageSource.ok &&
    checks.dshCli.ok &&
    checks.dshHome.ok &&
    checks.profile.ok &&
    checks.installLock.ok
  );

  return {
    ok: readyToInstall,
    mode: 'preflight',
    readyToInstall,
    readOnly: true,
    platform: process.platform,
    dshHome,
    profile,
    targetVersions: {
      engine: ENGINE_VERSION,
      superagent: SUPERAGENT_VERSION,
      superTeams: SUPER_TEAMS_VERSION,
      sharedCore: EXPECTED_CORE_VERSION,
    },
    checks,
    remediations,
  };
}

/**
 * 纯只读综合诊断：结合 preflight、插件与技能 SHA-256 校验及 Shared Core 锁验证。
 */
export function runDoctor(opts) {
  const preflight = runPreflight(opts);
  const dshHome = path.resolve(opts.dshHome);
  const profile = opts.profile;
  let verification = null;
  let verificationError = null;
  let coreVerification = null;

  if (preflight.checks.profile.exists) {
    try {
      verification = verifyInstallation({ dshHome, profile });
    } catch (err) {
      verificationError = err.message;
    }
    const installedCoreDir = path.join(dshHome, 'local-packages', 'dsh-super-plugins', 'super-teams', 'src', 'engine', 'core');
    if (fs.existsSync(installedCoreDir)) {
      coreVerification = verifyCoreLockInRoot(installedCoreDir);
    }
  }

  const profileDataDir = path.join(dshHome, 'profiles', profile, 'plugin-data', 'dsh-super-teams');
  const legacySharedDataDir = path.join(dshHome, 'plugin-data', 'dsh-super-teams');
  const engineDbPath = path.join(profileDataDir, 'engine.sqlite');
  const overallOk = Boolean(preflight.readyToInstall && verification?.ok && coreVerification?.ok !== false);

  return {
    ok: overallOk,
    mode: 'doctor',
    readOnly: true,
    platform: process.platform,
    dshHome,
    profile,
    preflight,
    installation: verification ? { ok: true, plugins: verification.plugins, skills: verification.skills } : { ok: false, error: verificationError || 'Not installed yet' },
    installedCore: coreVerification,
    dataState: {
      profileDataDir,
      profileDataExists: fs.existsSync(profileDataDir),
      engineSqliteExists: fs.existsSync(engineDbPath),
      legacySharedDataExists: fs.existsSync(legacySharedDataDir),
    },
  };
}

function verifyInstallation({ dshHome, profile }) {
  const profileManifestPath = path.join(dshHome, 'profiles', profile, 'package.json');
  if (!fs.existsSync(profileManifestPath)) {
    throw new Error(`Profile manifest missing: ${profileManifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(profileManifestPath, 'utf8'));
  const stageRoot = path.join(dshHome, 'local-packages', 'dsh-super-plugins');
  const stageRootReal = fs.existsSync(stageRoot) ? fs.realpathSync(stageRoot) : path.resolve(stageRoot);
  const stageRootNorm = (process.platform === 'win32' ? stageRootReal.toLowerCase() : stageRootReal).replace(/\\/g, '/');

  for (const pkgName of PLUGIN_NAMES) {
    const dep = String(manifest?.dependencies?.[pkgName] || '');
    const rawTarget = dep.replace(/^(?:link|file):/, '');
    const depResolved = rawTarget ? path.resolve(path.dirname(profileManifestPath), rawTarget) : '';
    const depReal = depResolved && fs.existsSync(depResolved) ? fs.realpathSync(depResolved) : path.resolve(rawTarget);
    const depNorm = (process.platform === 'win32' ? depReal.toLowerCase() : depReal).replace(/\\/g, '/');
    if (!/^(?:link|file):/.test(dep) || (depNorm !== stageRootNorm && !depNorm.startsWith(`${stageRootNorm}/`))) {
      throw new Error(`Expected ${pkgName} dependency to point inside "${stageRootNorm}", got "${dep}"`);
    }
    const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [];
    if (!bundles.includes(pkgName)) {
      throw new Error(`Plugin ${pkgName} is missing from dsh.profile.bundles in ${profileManifestPath}`);
    }
  }

  const skillRoot = path.join(dshHome, 'skills');
  const skillRootReal = fs.existsSync(skillRoot) ? fs.realpathSync(skillRoot) : skillRoot;
  const verifiedSkills = [];

  for (const entry of SKILL_ENTRIES) {
    const installedDir = path.join(skillRoot, entry.name);
    const stagedDir = path.join(stageRoot, entry.package, 'skills', entry.name);
    if (!fs.existsSync(installedDir)) {
      throw new Error(`Installed skill directory missing: ${installedDir}`);
    }
    const lstat = fs.lstatSync(installedDir);
    if (!lstat.isDirectory() || lstat.isSymbolicLink()) {
      throw new Error(`Installed skill must be a regular directory (not symlink/junction): ${installedDir}`);
    }
    const real = fs.realpathSync(installedDir);
    const rel = path.relative(skillRootReal, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Installed skill realpath escaped ${skillRootReal}: ${real}`);
    }

    const stagedFiles = collectRelativeFiles(stagedDir);
    const actualFiles = collectRelativeFiles(installedDir);
    if (actualFiles.length !== stagedFiles.length || actualFiles.some((f, idx) => f !== stagedFiles[idx])) {
      const stagedSet = new Set(stagedFiles);
      const stray = actualFiles.filter(f => !stagedSet.has(f));
      const missing = stagedFiles.filter(f => !actualFiles.includes(f));
      throw new Error(`Skill file inventory mismatch in ${entry.name} (stray=[${stray.join(',')}], missing=[${missing.join(',')}])`);
    }
    for (const relFile of stagedFiles) {
      const sHash = sha256File(path.join(stagedDir, relFile));
      const dPath = path.join(installedDir, relFile);
      if (!fs.existsSync(dPath)) {
        throw new Error(`Missing file in installed skill: ${entry.name}/${relFile}`);
      }
      const dHash = sha256File(dPath);
      if (sHash !== dHash) {
        throw new Error(`SHA-256 mismatch in skill file ${entry.name}/${relFile}`);
      }
    }
    const stagedPkg = readJsonSafe(path.join(stageRoot, entry.package, 'package.json'));
    verifiedSkills.push({
      name: entry.name,
      version: stagedPkg?.version ?? entry.version,
      path: installedDir,
      fileCount: stagedFiles.length,
    });
  }

  return {
    ok: true,
    mode: 'verify',
    platform: process.platform,
    dshHome,
    profile,
    stagedPackages: stageRoot,
    plugins: Object.fromEntries(PLUGIN_NAMES.map(n => [n, manifest.dependencies[n]])),
    skills: verifiedSkills,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

let ownProcessBirth = null;
function getProcessBirth(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid && ownProcessBirth) return ownProcessBirth;
  let birth = null;
  try {
    if (process.platform === 'win32') {
      const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const res = spawnSync(
        ps,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`],
        { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      if (res.status === 0) {
        const txt = String(res.stdout || '').trim();
        if (/^\d+$/.test(txt)) birth = txt;
      }
    } else if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen >= 0) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        if (fields[19] && /^\d+$/.test(fields[19])) birth = fields[19];
      }
    } else if (process.platform === 'darwin') {
      const res = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (res.status === 0) {
        const txt = String(res.stdout || '').trim();
        if (txt) birth = txt;
      }
    }
  } catch {
    birth = null;
  }
  if (pid === process.pid && birth) ownProcessBirth = birth;
  return birth;
}

function withGuardDb(guardPath, fn) {
  const guard = new DatabaseSync(guardPath);
  try {
    guard.exec('PRAGMA busy_timeout=1500; BEGIN EXCLUSIVE');
    try {
      const value = fn();
      guard.exec('COMMIT');
      return value;
    } catch (err) {
      try { guard.exec('ROLLBACK'); } catch {}
      throw err;
    }
  } finally {
    guard.close();
  }
}

async function withDshHomeLock(dshHome, { createHome = false, mode, profile }, fn) {
  if (createHome) {
    fs.mkdirSync(dshHome, { recursive: true });
  } else if (!fs.existsSync(dshHome)) {
    return await fn(dshHome);
  }
  const dshHomeReal = fs.realpathSync(dshHome);
  const lockPath = path.join(dshHomeReal, '.dsh-super-plugins.lock');
  const guardPath = path.join(dshHomeReal, '.dsh-super-plugins.lock-guard.sqlite');
  const nonce = crypto.randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    birth: getProcessBirth(process.pid),
    nonce,
    mode,
    profile,
    startedAt: new Date().toISOString(),
  }) + '\n';
  const waitLimit = Number(process.env.DSH_LOCK_WAIT_MS);
  const waitMs = Number.isFinite(waitLimit) && waitLimit > 0 ? waitLimit : 30000;
  const deadline = Date.now() + waitMs;
  let acquired = false;
  let lastHolderSummary = '';

  while (Date.now() < deadline) {
    let outcome = 'busy';
    try {
      outcome = withGuardDb(guardPath, () => {
        let st = null;
        try {
          st = fs.lstatSync(lockPath);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        if (st) {
          if (st.isSymbolicLink()) {
            throw new Error(`Refusing unsafe lock symlink at ${lockPath}`);
          }
          const raw = fs.readFileSync(lockPath, 'utf8');
          let info = null;
          if (raw.trim()) {
            try {
              const parsed = JSON.parse(raw);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) info = parsed;
            } catch {
              info = null;
            }
          }

          let isStale = false;
          if (info && Number.isInteger(info.pid) && info.pid > 0) {
            if (!isPidAlive(info.pid)) {
              isStale = true;
            } else if (info.birth) {
              const curBirth = getProcessBirth(info.pid);
              if (curBirth !== null && curBirth !== String(info.birth)) {
                isStale = true;
              }
            }
            // Live PIDs (and live PIDs whose birth cannot be verified) are NEVER evicted by age.
          } else if (Date.now() - st.mtimeMs > 3000) {
            isStale = true;
          }

          if (!isStale) {
            lastHolderSummary = info
              ? `pid=${info.pid}, mode=${info.mode ?? 'unknown'}, profile=${info.profile ?? 'unknown'}`
              : 'unparsed lock file';
            return 'busy';
          }
          fs.unlinkSync(lockPath);
        }

        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeFileSync(fd, payload, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        return 'acquired';
      });
    } catch (err) {
      if (/Refusing unsafe lock symlink/.test(err.message)) throw err;
      if (/locked|busy/i.test(err.message)) outcome = 'busy';
      else throw err;
    }
    if (outcome === 'acquired') {
      acquired = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!acquired) {
    throw new Error(`Timed out waiting for DSH installation lock at ${lockPath}${lastHolderSummary ? ` (${lastHolderSummary})` : ''}. Another install or uninstall process is currently modifying ${dshHomeReal}.`);
  }
  try {
    return await fn(dshHomeReal);
  } finally {
    try {
      withGuardDb(guardPath, () => {
        try {
          const st = fs.lstatSync(lockPath);
          if (st.isSymbolicLink()) return;
          const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (current?.nonce === nonce) fs.unlinkSync(lockPath);
        } catch {}
      });
    } catch {}
  }
}

function getDirIdentity(dirPath) {
  const st = fs.statSync(dirPath, { bigint: true });
  const realpath = fs.realpathSync(dirPath);
  return { devIno: `${st.dev}:${st.ino}`, realpath };
}

function manifestReferencesOurPlugins(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const map = manifest[field];
    if (map && typeof map === 'object' && PLUGIN_NAMES.some(name => Object.hasOwn(map, name))) {
      return true;
    }
  }
  const bundles = manifest?.dsh?.profile?.bundles;
  return Array.isArray(bundles) && PLUGIN_NAMES.some(name => bundles.includes(name));
}

function inspectProfilesUsage(dshHomeReal, targetProfile) {
  const profilesRoot = path.join(dshHomeReal, 'profiles');
  if (!fs.existsSync(profilesRoot)) {
    return {
      profilesReadError: null,
      targetStillReferences: false,
      remainingProfiles: [],
      unknownProfiles: [],
    };
  }
  let entries;
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch (err) {
    return {
      profilesReadError: err.message || String(err),
      targetStillReferences: true,
      remainingProfiles: [],
      unknownProfiles: ['<profiles-root>'],
    };
  }

  let targetIdentity = null;
  const targetDir = path.join(profilesRoot, targetProfile);
  try {
    if (fs.existsSync(targetDir)) {
      targetIdentity = getDirIdentity(targetDir);
    }
  } catch {
    return {
      profilesReadError: `Cannot resolve target profile directory identity: ${targetDir}`,
      targetStillReferences: true,
      remainingProfiles: [],
      unknownProfiles: [targetProfile],
    };
  }

  let targetStillReferences = false;
  const remainingProfiles = [];
  const unknownProfiles = [];
  const seenOtherIdentities = new Set();

  for (const entry of entries) {
    const entryPath = path.join(profilesRoot, entry.name);
    let st;
    let ident;
    try {
      fs.lstatSync(entryPath);
      st = fs.statSync(entryPath, { bigint: true });
      if (!st.isDirectory()) continue;
      ident = getDirIdentity(entryPath);
    } catch {
      unknownProfiles.push(entry.name);
      continue;
    }

    const isTarget =
      entry.name === targetProfile ||
      (targetIdentity && ident.realpath === targetIdentity.realpath && ident.devIno === targetIdentity.devIno);

    const pkgPath = path.join(entryPath, 'package.json');
    let parsedManifest = null;
    let manifestValid = false;
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedManifest = parsed;
        manifestValid = true;
      }
    } catch {
      manifestValid = false;
    }

    if (isTarget) {
      if (!manifestValid || manifestReferencesOurPlugins(parsedManifest)) {
        targetStillReferences = true;
      }
      continue;
    }

    const dedupKey = `${ident.devIno}|${ident.realpath}`;
    if (seenOtherIdentities.has(dedupKey)) continue;
    seenOtherIdentities.add(dedupKey);

    if (!manifestValid) {
      unknownProfiles.push(entry.name);
      continue;
    }
    if (manifestReferencesOurPlugins(parsedManifest)) {
      remainingProfiles.push(entry.name);
    }
  }

  return {
    profilesReadError: null,
    targetStillReferences,
    remainingProfiles,
    unknownProfiles,
  };
}

function assertSafeDeletionTarget(dshHomeReal, targetPath) {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(dshHomeReal, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing deletion outside DSH home (${dshHomeReal}): ${resolved}`);
  }
  const parentDir = path.dirname(resolved);
  const segments = path.relative(dshHomeReal, parentDir).split(path.sep).filter(Boolean);
  let cur = dshHomeReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let lst;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`Refusing deletion beneath non-regular ancestor directory: ${cur}`);
    }
  }
  if (fs.existsSync(parentDir)) {
    const parentReal = fs.realpathSync(parentDir);
    const parentRel = path.relative(dshHomeReal, parentReal);
    if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
      throw new Error(`Refusing deletion whose resolved parent escaped DSH home: ${parentReal}`);
    }
  }
  return true;
}

async function performInstall(opts) {
  return await withDshHomeLock(opts.dshHome, { createHome: true, mode: 'install', profile: opts.profile }, async dshHomeReal => {
    return await performInstallLocked({ ...opts, dshHome: dshHomeReal });
  });
}

async function performInstallLocked(opts) {
  const { dshHome, profile } = opts;
  const dshCli = resolveDshCli(opts);
  const pkgSourceRoot = resolvePackageSourceRoot();
  const profileDir = path.join(dshHome, 'profiles', profile);
  const profileManifestPath = path.join(profileDir, 'package.json');

  for (const [label, checkPath] of [
    ['dshHome', dshHome],
    ['profileDir', profileDir],
  ]) {
    const linkCheck = inspectPathNoLinks(checkPath, label);
    if (!linkCheck.safe) throw new Error(linkCheck.error);
  }

  if (!fs.existsSync(profileManifestPath)) {
    throw new Error(
      `DeepSeek Harness profile "${profile}" not found at ${profileManifestPath}. Open DeepSeek Harness once to initialize your profile first.`
    );
  }

  const protectedBefore = snapshotProtectedFiles(dshHome);
  const beforeManifest = JSON.parse(fs.readFileSync(profileManifestPath, 'utf8'));

  const backupParent = path.join(dshHome, 'profile-backups', 'dsh-super-plugins');
  fs.mkdirSync(backupParent, { recursive: true });
  const safeProfile = String(profile).replace(/[^a-zA-Z0-9._-]/g, '_');
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 17);
  const randSuffix = crypto.randomBytes(3).toString('hex');
  const backupRoot = opts.backupRoot
    ? path.resolve(opts.backupRoot)
    : path.join(backupParent, `${safeProfile}-${stamp}-${randSuffix}`);
  if (opts.backupRoot) fs.mkdirSync(backupRoot, { recursive: true });
  else fs.mkdirSync(backupRoot, { recursive: false });

  for (const fname of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml']) {
    const f = path.join(profileDir, fname);
    if (fs.existsSync(f)) fs.copyFileSync(f, path.join(backupRoot, fname));
  }

  // 1. Atomically stage self-contained package copies inside <dshHome>/local-packages before swapping
  const localPackagesDir = path.join(dshHome, 'local-packages');
  if (fs.existsSync(localPackagesDir)) {
    const lpAudit = inspectPathNoLinks(localPackagesDir, 'local-packages');
    if (!lpAudit.safe) throw new Error(lpAudit.error);
  }
  fs.mkdirSync(localPackagesDir, { recursive: true });
  assertSafeDeletionTarget(dshHome, path.join(localPackagesDir, 'dsh-super-plugins'));
  const stageRoot = path.join(localPackagesDir, 'dsh-super-plugins');
  const tempStageRoot = path.join(localPackagesDir, `.staging-dsh-super-plugins-${process.pid}-${randSuffix}`);
  const prevStageBackup = path.join(localPackagesDir, `.backup-dsh-super-plugins-${process.pid}-${randSuffix}`);
  removeEntrySafe(tempStageRoot);
  fs.mkdirSync(tempStageRoot, { recursive: true });
  for (const pkg of ['superagent', 'super-teams']) {
    const src = path.join(pkgSourceRoot, pkg);
    const dst = path.join(tempStageRoot, pkg);
    copyPlainTree(src, dst);
    if (!fs.existsSync(path.join(dst, 'package.json'))) {
      removeEntrySafe(tempStageRoot);
      throw new Error(`Staging incomplete for package ${pkg}`);
    }
  }

  // 2. Back up any pre-existing skills before replacing
  const skillRootRaw = path.join(dshHome, 'skills');
  const skillLinkAudit = inspectPathNoLinks(skillRootRaw, 'skills root');
  if (!skillLinkAudit.safe) throw new Error(skillLinkAudit.error);
  fs.mkdirSync(skillRootRaw, { recursive: true });
  const skillRoot = fs.realpathSync(skillRootRaw);
  assertSafeDeletionTarget(dshHome, skillRoot);
  const previousSkills = [];
  for (const entry of SKILL_ENTRIES) {
    const dst = path.join(skillRoot, entry.name);
    if (fs.existsSync(dst)) {
      const st = fs.lstatSync(dst);
      previousSkills.push({
        name: entry.name,
        wasSymbolicLink: st.isSymbolicLink(),
      });
      if (fs.existsSync(path.join(dst, 'SKILL.md'))) {
        copyPlainTree(dst, path.join(backupRoot, `skill-${entry.name}`));
      }
    }
  }
  fs.writeFileSync(path.join(backupRoot, 'previous-skills.json'), JSON.stringify(previousSkills, null, 2) + '\n', 'utf8');

  const hadPrevStage = fs.existsSync(stageRoot);
  const usageBeforeInstall = !hadPrevStage ? inspectProfilesUsage(dshHome, profile) : null;
  let movedPrevStage = false;
  let inPlaceStageBackup = false;
  const activeTempSkills = [];
  if (hadPrevStage) {
    try {
      await renameWithRetry(stageRoot, prevStageBackup);
      movedPrevStage = true;
    } catch (err) {
      if (!TRANSIENT_FS_CODES.has(err?.code)) throw err;
      copyPlainTree(stageRoot, prevStageBackup);
      inPlaceStageBackup = true;
    }
  }
  try {
    if (inPlaceStageBackup) {
      await syncPlainTreeInPlace(tempStageRoot, stageRoot, dshHome);
      await removeEntryWithRetry(tempStageRoot).catch(() => {});
    } else {
      await renameWithRetry(tempStageRoot, stageRoot);
    }

    // 3. Register both self-contained packages via native dsh plugin manager
    const agentSpec = 'link:' + path.join(stageRoot, 'superagent').replace(/\\/g, '/');
    const teamsSpec = 'link:' + path.join(stageRoot, 'super-teams').replace(/\\/g, '/');
    await runDshCli(dshCli, ['plugin', '--profile', profile, 'add', agentSpec, teamsSpec], dshHome);

    // 4. Stage outside skills/ (avoids triggering fs.watch on temp dirs) and replace atomically with in-place fallback
    const skillLocks = {};
    for (const entry of SKILL_ENTRIES) {
      const src = path.join(stageRoot, entry.package, 'skills', entry.name);
      const dst = path.join(skillRoot, entry.name);
      const tempSkillDst = path.join(dshHome, `.staging-skill-${entry.name}-${process.pid}-${randSuffix}`);
      await removeEntryWithRetry(tempSkillDst);
      activeTempSkills.push(tempSkillDst);
      copyPlainTree(src, tempSkillDst);

      const expectedFiles = collectRelativeFiles(src);
      const files = {};
      for (const rel of expectedFiles) {
        const h = sha256File(path.join(src, rel));
        const dh = sha256File(path.join(tempSkillDst, rel));
        if (h !== dh) {
          await removeEntryWithRetry(tempSkillDst);
          throw new Error(`Skill hash verification failed for ${entry.name}/${rel}`);
        }
        files[rel] = h;
      }
      await replaceDirectoryAtomicOrInPlace(tempSkillDst, dst, dshHome);
      const actualFiles = collectRelativeFiles(dst);
      if (actualFiles.length !== expectedFiles.length || actualFiles.some((rel, idx) => rel !== expectedFiles[idx] || sha256File(path.join(dst, rel)) !== files[rel])) {
        throw new Error(`Installed skill verification mismatch after swap for ${entry.name}`);
      }
      skillLocks[entry.name] = {
        package: entry.package,
        version: entry.version,
        installedPath: dst,
        stagedSourcePath: src,
        files,
      };
    }

    fs.writeFileSync(
      path.join(stageRoot, 'skill-lock.json'),
      JSON.stringify({
        generatedAt: new Date().toISOString(),
        engineVersion: ENGINE_VERSION,
        superagentVersion: SUPERAGENT_VERSION,
        superTeamsVersion: SUPER_TEAMS_VERSION,
        skills: skillLocks,
      }, null, 2) + '\n',
      'utf8'
    );
    await removeEntryWithRetry(prevStageBackup);
  } catch (err) {
    for (const tmpSkill of activeTempSkills) {
      try { removeEntrySafe(tmpSkill); } catch {}
    }
    try { removeEntrySafe(tempStageRoot); } catch {}
    if (hadPrevStage && fs.existsSync(prevStageBackup)) {
      if (movedPrevStage) {
        try { removeEntrySafe(stageRoot); } catch {}
        try { fs.renameSync(prevStageBackup, stageRoot); } catch {}
      } else if (inPlaceStageBackup) {
        try { await syncPlainTreeInPlace(prevStageBackup, stageRoot, dshHome); } catch {}
        try { removeEntrySafe(prevStageBackup); } catch {}
      }
    } else if (
      !hadPrevStage &&
      usageBeforeInstall &&
      !usageBeforeInstall.profilesReadError &&
      usageBeforeInstall.remainingProfiles.length === 0 &&
      usageBeforeInstall.unknownProfiles.length === 0
    ) {
      try {
        if (assertSafeDeletionTarget(dshHome, stageRoot)) removeEntrySafe(stageRoot);
      } catch {}
    }
    for (const entry of SKILL_ENTRIES) {
      const dst = path.join(skillRoot, entry.name);
      const backedSkill = path.join(backupRoot, `skill-${entry.name}`);
      if (fs.existsSync(backedSkill)) {
        try {
          await removeEntryWithRetry(dst);
          copyPlainTree(backedSkill, dst);
        } catch {}
      }
    }
    throw err;
  }

  // 5. Verify unrelated plugins/bundles & protected credentials remain 100% untouched
  const afterManifest = JSON.parse(fs.readFileSync(profileManifestPath, 'utf8'));
  for (const [depName, depVal] of Object.entries(beforeManifest.dependencies || {})) {
    if (PLUGIN_NAMES.includes(depName)) continue;
    if (afterManifest.dependencies?.[depName] !== depVal) {
      throw new Error(`Unrelated plugin dependency changed unexpectedly: ${depName}`);
    }
  }
  for (const bundle of beforeManifest?.dsh?.profile?.bundles || []) {
    if (!afterManifest?.dsh?.profile?.bundles?.includes(bundle)) {
      throw new Error(`Existing bundle disappeared from profile: ${bundle}`);
    }
  }
  assertProtectedUnchanged(protectedBefore);

  // Prune older backups beyond latest 2
  if (fs.existsSync(backupParent)) {
    const dirs = fs.readdirSync(backupParent, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, full: path.join(backupParent, d.name), mtime: fs.statSync(path.join(backupParent, d.name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of dirs.slice(2)) {
      try { fs.rmSync(old.full, { recursive: true, force: true }); } catch {}
    }
  }

  const verification = verifyInstallation({ dshHome, profile });
  const profileDataDir = path.join(dshHome, 'profiles', profile, 'plugin-data', 'dsh-super-teams');
  const legacySharedDataDir = path.join(dshHome, 'plugin-data', 'dsh-super-teams');
  const legacySharedExists = fs.existsSync(legacySharedDataDir);
  const report = {
    ok: true,
    mode: 'install',
    platform: process.platform,
    dshCli,
    dshHome,
    profile,
    backup: backupRoot,
    dataScope: 'profile-only',
    profileDataDir,
    ...(legacySharedExists
      ? {
          legacySharedDataPreserved: legacySharedDataDir,
          warnings: [
            `Legacy pre-profile shared data directory exists outside profile scope and was preserved untouched: ${legacySharedDataDir}`,
          ],
        }
      : {}),
    versions: {
      engine: ENGINE_VERSION,
      superagent: SUPERAGENT_VERSION,
      superTeams: SUPER_TEAMS_VERSION,
    },
    plugins: verification.plugins,
    skills: verification.skills,
    restartRequired: true,
  };
  fs.writeFileSync(path.join(backupRoot, 'installation.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  return report;
}

async function performUninstall(opts) {
  return await withDshHomeLock(opts.dshHome, { createHome: false, mode: 'uninstall', profile: opts.profile }, async dshHomeReal => {
    return await performUninstallLocked({ ...opts, dshHome: dshHomeReal });
  });
}

async function performUninstallLocked(opts) {
  const { dshHome, profile, purgeData } = opts;
  const dshCli = resolveDshCli(opts);
  const protectedBefore = snapshotProtectedFiles(dshHome);

  try {
    await runDshCli(dshCli, ['plugin', '--profile', profile, 'remove', ...PLUGIN_NAMES], dshHome);
  } catch (err) {
    if (!/not installed|unknown|not found/i.test(err.message)) throw err;
  }

  const usage = inspectProfilesUsage(dshHome, profile);
  if (usage.targetStillReferences) {
    throw new Error(`Uninstall failed: profile "${profile}" still references SuperAgent/Super Teams plugins or manifests cannot be verified after removal.`);
  }

  // Clean up orphaned node_modules/@local plugin junctions left behind by pnpm remove inside targetProfile
  for (const pkgShort of ['dsh-superagent-menu', 'dsh-super-teams']) {
    const nmLink = path.join(dshHome, 'profiles', profile, 'node_modules', '@local', pkgShort);
    try {
      if (fs.lstatSync(nmLink).isSymbolicLink() && assertSafeDeletionTarget(dshHome, nmLink)) {
        removeEntrySafe(nmLink);
      }
    } catch {}
  }

  const shouldPreserveShared =
    Boolean(usage.profilesReadError) ||
    usage.remainingProfiles.length > 0 ||
    usage.unknownProfiles.length > 0;

  let sharedAssetsPreserved = true;
  let preservedReason = null;
  if (!shouldPreserveShared) {
    const targets = [
      ...SKILL_ENTRIES.map(entry => path.join(dshHome, 'skills', entry.name)),
      path.join(dshHome, 'local-packages', 'dsh-super-plugins'),
    ];
    const failures = [];
    for (const targetPath of targets) {
      try {
        if (assertSafeDeletionTarget(dshHome, targetPath)) {
          await removeEntryWithRetry(targetPath);
        }
      } catch (err) {
        failures.push(`${targetPath}: ${err.message}`);
      }
    }
    if (failures.length > 0) {
      const remainingOnDisk = targets.filter(p => fs.existsSync(p));
      throw new Error(`Failed while removing shared assets (${failures.join('; ')}). Remaining paths: ${remainingOnDisk.join(', ')}`);
    }
    sharedAssetsPreserved = false;
  } else {
    preservedReason = usage.profilesReadError
      ? `profiles_read_error: ${usage.profilesReadError}`
      : usage.unknownProfiles.length > 0
        ? `unreadable_or_unknown_profiles: ${usage.unknownProfiles.join(', ')}`
        : `referenced_by_other_profiles: ${usage.remainingProfiles.join(', ')}`;
  }

  const profileDataDir = path.join(dshHome, 'profiles', profile, 'plugin-data', 'dsh-super-teams');
  const legacySharedDataDir = path.join(dshHome, 'plugin-data', 'dsh-super-teams');
  const legacySharedExists = fs.existsSync(legacySharedDataDir);
  if (purgeData) {
    if (assertSafeDeletionTarget(dshHome, profileDataDir)) {
      await removeEntryWithRetry(profileDataDir);
    }
  }

  assertProtectedUnchanged(protectedBefore);
  return {
    ok: true,
    mode: 'uninstall',
    platform: process.platform,
    dshHome,
    profile,
    dataScope: 'profile-only',
    profileDataDir,
    purgedData: purgeData,
    purgedDataPath: purgeData ? profileDataDir : null,
    ...(legacySharedExists
      ? {
          legacySharedDataPreserved: legacySharedDataDir,
          warnings: [
            `Legacy pre-profile shared data directory exists outside profile scope and was preserved untouched: ${legacySharedDataDir}`,
          ],
        }
      : {}),
    sharedAssetsPreserved,
    remainingProfiles: usage.remainingProfiles,
    unknownProfiles: usage.unknownProfiles,
    ...(preservedReason ? { preservedReason } : {}),
    restartRequired: true,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const result = opts.mode === 'verify'
      ? verifyInstallation(opts)
      : opts.mode === 'preflight'
        ? runPreflight(opts)
        : opts.mode === 'doctor'
          ? runDoctor(opts)
          : opts.mode === 'uninstall'
            ? await performUninstall(opts)
            : await performInstall(opts);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (opts.mode === 'preflight') {
      console.log(`[${result.readyToInstall ? 'OK' : 'WARN'}] DSH Preflight (${result.platform}) | readyToInstall=${result.readyToInstall} | node=${result.checks.runtime.nodeVersion} | cli=${result.checks.dshCli.ok ? result.checks.dshCli.path : 'missing'} | profile=${result.checks.profile.ok}`);
      for (const rem of result.remediations) console.log(`  - ${rem}`);
    } else if (opts.mode === 'doctor') {
      console.log(`[${result.ok ? 'OK' : 'WARN'}] DSH Doctor (${result.platform}) | installed=${result.installation.ok} | core=${result.installedCore?.coreVersion ?? 'n/a'} | db=${result.dataState.engineSqliteExists}`);
      for (const rem of result.preflight?.remediations || []) console.log(`  - ${rem}`);
    } else if (opts.mode === 'verify') {
      console.log(`[OK] Verified SuperAgent + Super Teams installation in ${result.dshHome} (profile: ${result.profile}, ${result.skills.length} regular skills verified).`);
    } else if (opts.mode === 'uninstall') {
      console.log(`[OK] Uninstalled SuperAgent + Super Teams from ${result.dshHome} (profile: ${result.profile}). Restart DeepSeek Harness to apply.`);
    } else {
      console.log(`[OK] Installed SuperAgent ${SUPERAGENT_VERSION} + Super Teams ${SUPER_TEAMS_VERSION} (Engine ${ENGINE_VERSION}) into ${result.dshHome} (profile: ${result.profile}).`);
      console.log(`     Backup saved to: ${result.backup}`);
      console.log(`     Please restart DeepSeek Harness once to load the updated plugins and Team Workbench.`);
    }
    if ((opts.mode === 'preflight' || opts.mode === 'doctor') && !result.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    if (opts.json) {
      console.error(JSON.stringify({ ok: false, mode: opts.mode, error: err.message || String(err) }, null, 2));
    } else {
      console.error(`[ERROR] ${err.message || err}`);
    }
    process.exit(1);
  }
}
