import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const SAFE_TEST_ENV_KEYS = Object.freeze([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'COLORTERM', 'NODE_NO_WARNINGS',
  'DOTNET_CLI_HOME', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE',
]);

export const SECRET_ENV_PREFIXES = Object.freeze([
  'GH_', 'GITHUB_', 'GIT_ASKPASS', 'NPM_TOKEN', 'AWS_', 'AZURE_', 'GCP_', 'GOOGLE_',
  'OPENAI_', 'ANTHROPIC_', 'DEEPSEEK_', 'HF_', 'DOCKER_', 'PYPI_', 'CARGO_REGISTRY_TOKEN',
  'SSH_', 'PGPASSWORD', 'DATABASE_URL', 'SECRET_', 'TOKEN_', 'API_KEY',
]);

export const SECRET_ENV_KEY_PATTERN = /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_?KEY|AUTH_?TOKEN|BEARER)(?:$|_)/i;

export const URL_CREDENTIAL_PATTERN = /\b([a-z][a-z0-9+.-]{1,24}:\/\/[^/\s:@"'`]{0,128}:)([^/\s@"'`]{1,256})(@)/gi;

const LOW_ENTROPY_NON_SECRETS = new Set([
  'true', 'false', 'null', 'none', 'undefined', 'default',
  'localhost', 'enabled', 'disabled', 'production', 'development',
]);

/**
 * 判定环境变量值中是否内嵌 URL 凭据（如 `https://user:pass@proxy.internal:8080`）。
 */
export function hasEmbeddedUrlCredentials(value) {
  if (typeof value !== 'string' || !value.includes('://') || !value.includes('@')) return false;
  URL_CREDENTIAL_PATTERN.lastIndex = 0;
  return URL_CREDENTIAL_PATTERN.test(value);
}

/**
 * 判定环境变量名是否属于敏感凭据或密钥键名。
 * 对 CODEX_ / DSH_ 前缀仅拦截明确包含凭据词段的键，避免误杀非敏感配置路径变量。
 */
export function isSecretEnvKey(key) {
  if (typeof key !== 'string' || !key.trim()) return false;
  const upper = key.trim().toUpperCase();
  if (SECRET_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))) return true;
  if ((upper.startsWith('CODEX_') || upper.startsWith('DSH_')) && /(?:KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|BEARER)/.test(upper)) {
    return true;
  }
  return SECRET_ENV_KEY_PATTERN.test(upper);
}

/**
 * 综合判断单个环境变量条目 `(key, value)` 是否携带敏感凭据（含 `HTTPS_PROXY` 等键名正常但值内嵌 URL 口令的情况）。
 */
export function isSecretEnvEntry(key, value) {
  if (isSecretEnvKey(key)) return true;
  if (typeof value === 'string' && hasEmbeddedUrlCredentials(value)) return true;
  return false;
}

/**
 * 采集宿主环境中所有敏感环境变量凭据原值及 URL 内嵌口令（长度不小于 6 且排除常见低熵非密文关键字，按长度降序去重）。
 */
export function collectHostSecretValues(sourceEnv = process.env) {
  if (!sourceEnv || typeof sourceEnv !== 'object') return [];
  const collected = new Set();
  const addSecret = val => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (trimmed.length >= 6 && !LOW_ENTROPY_NON_SECRETS.has(trimmed.toLowerCase())) {
      collected.add(trimmed);
    }
    if (val !== trimmed && val.length >= 6 && !LOW_ENTROPY_NON_SECRETS.has(val.toLowerCase())) {
      collected.add(val);
    }
  };
  for (const [key, rawVal] of Object.entries(sourceEnv)) {
    if (typeof rawVal !== 'string') continue;
    if (isSecretEnvKey(key)) {
      addSecret(rawVal);
    }
    if (rawVal.includes('://') && rawVal.includes('@')) {
      const urlRe = new RegExp(URL_CREDENTIAL_PATTERN.source, 'gi');
      let match;
      while ((match = urlRe.exec(rawVal)) !== null) {
        const userPrefix = match[1];
        const pass = match[2];
        addSecret(pass);
        try {
          const decoded = decodeURIComponent(pass);
          if (decoded !== pass) addSecret(decoded);
        } catch {}
        const protoIdx = userPrefix.indexOf('://');
        if (protoIdx >= 0) {
          addSecret(`${userPrefix.slice(protoIdx + 3)}${pass}`);
        }
      }
    }
  }
  return [...collected].sort((a, b) => b.length - a.length);
}

const REDACTED_MARKER = '[REDACTED_SECRET]';

const PRIVATE_KEY_PATTERN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

const GENERIC_SECRET_PATTERNS = Object.freeze([
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
]);

function expandSecretVariants(secretValues, sourceEnv) {
  const baseValues = Array.isArray(secretValues) ? secretValues : collectHostSecretValues(sourceEnv);
  const variants = new Set();
  for (const raw of baseValues) {
    if (typeof raw !== 'string' || raw.length < 6) continue;
    variants.add(raw);
    try {
      const uriEncoded = encodeURIComponent(raw);
      if (uriEncoded.length >= 6) variants.add(uriEncoded);
    } catch {}
    try {
      const jsonEscaped = JSON.stringify(raw).slice(1, -1);
      if (jsonEscaped.length >= 6) variants.add(jsonEscaped);
    } catch {}
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

function replaceBufferSequence(haystack, needleBuf, replBuf) {
  if (!haystack.length || !needleBuf.length || haystack.length < needleBuf.length) return haystack;
  let idx = haystack.indexOf(needleBuf);
  if (idx < 0) return haystack;
  const parts = [];
  let pos = 0;
  while (idx >= 0) {
    if (idx > pos) parts.push(haystack.subarray(pos, idx));
    parts.push(replBuf);
    pos = idx + needleBuf.length;
    idx = haystack.indexOf(needleBuf, pos);
  }
  if (pos < haystack.length) parts.push(haystack.subarray(pos));
  return Buffer.concat(parts);
}

/**
 * 对文本执行双层凭据脱敏（精确匹配宿主敏感环境变量原值及其常见编码形式 + 常见密钥前缀、URL 内嵌口令与键值模式）。
 */
export function redactSecretsInText(input, { secretValues = null, sourceEnv = process.env } = {}) {
  if (input === null || input === undefined) return '';
  let text = typeof input === 'string' ? input : String(input);
  if (!text) return text;

  const sortedVariants = expandSecretVariants(secretValues, sourceEnv);
  for (const needle of sortedVariants) {
    if (text.includes(needle)) {
      text = text.split(needle).join(REDACTED_MARKER);
    }
  }

  if (text.includes('PRIVATE KEY-----')) {
    text = text.replace(PRIVATE_KEY_PATTERN, REDACTED_MARKER);
  }
  for (const pattern of GENERIC_SECRET_PATTERNS) {
    text = text.replace(pattern, REDACTED_MARKER);
  }
  if (text.includes('://') && text.includes('@')) {
    text = text.replace(new RegExp(URL_CREDENTIAL_PATTERN.source, 'gi'), `$1${REDACTED_MARKER}$3`);
  }
  text = text.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, `$1 ${REDACTED_MARKER}`);
  if (text.includes('=') || text.includes(':')) {
    text = text.replace(
      /\b([A-Za-z0-9_]{2,80})(["']?\s*[:=]\s*)(?:(["'])([^"'\r\n]{6,})\3|([^\s,;'"\r\n}]{6,}))/g,
      (match, keyName, sep, quote, quotedVal, bareVal) => {
        if (!isSecretEnvKey(keyName)) return match;
        const rawVal = quotedVal ?? bareVal ?? '';
        if (rawVal === REDACTED_MARKER) return match;
        return `${keyName}${sep}${quote ? `${quote}${REDACTED_MARKER}${quote}` : REDACTED_MARKER}`;
      },
    );
  }
  return text;
}

/**
 * 对字节 Buffer 执行零 NUL 绕过脱敏：即使输出夹杂 NUL (`0x00`) 或 UTF-16LE 编码凭据，也绝不放行明文。
 */
export function redactSecretsInBuffer(buf, opts = {}) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? '');
  if (!raw.length) return raw;
  if (!raw.includes(0)) {
    const text = raw.toString('utf8');
    const redacted = redactSecretsInText(text, opts);
    return redacted === text ? raw : Buffer.from(redacted, 'utf8');
  }

  const secretValues = opts?.secretValues ?? null;
  const sourceEnv = opts?.sourceEnv ?? process.env;
  const sortedVariants = expandSecretVariants(secretValues, sourceEnv);
  const replBuf = Buffer.from(REDACTED_MARKER, 'utf8');
  let work = raw;
  let mutated = false;
  for (const needle of sortedVariants) {
    for (const enc of ['utf8', 'utf16le']) {
      const needleBuf = Buffer.from(needle, enc);
      const next = replaceBufferSequence(work, needleBuf, replBuf);
      if (next !== work) {
        work = next;
        mutated = true;
      }
    }
  }

  // 对按 0x00 切分的各个非空 UTF-8 片段再执行通用模式与正则脱敏
  const segParts = [];
  let start = 0;
  let segMutated = false;
  for (let i = 0; i <= work.length; i++) {
    if (i === work.length || work[i] === 0) {
      if (i > start) {
        const seg = work.subarray(start, i);
        const segText = seg.toString('utf8');
        const segRed = redactSecretsInText(segText, opts);
        if (segRed !== segText) {
          segParts.push(Buffer.from(segRed, 'utf8'));
          segMutated = true;
        } else {
          segParts.push(seg);
        }
      }
      if (i < work.length) segParts.push(work.subarray(i, i + 1));
      start = i + 1;
    }
  }
  const segRedacted = segMutated ? Buffer.concat(segParts) : work;

  // 防拆字节兜底：检测剔除全部 NUL 字节后是否仍隐藏被 0x00 拆散的凭据模式（如 UTF-16LE `sk-...` 或 `DEEPSEEK_API_KEY=...`）
  const strippedBuf = Buffer.from(segRedacted.filter(b => b !== 0));
  if (strippedBuf.length) {
    const strippedText = strippedBuf.toString('utf8');
    const safeStripped = redactSecretsInText(strippedText, opts);
    if (safeStripped !== strippedText) {
      return Buffer.from(safeStripped, 'utf8');
    }
  }
  return (mutated || segMutated) ? segRedacted : raw;
}

/**
 * 强杀指定 PID 的整棵进程树（Windows 使用 taskkill /T /F；POSIX 使用负 PID 进程组）。
 */
export function killProcessTree(target) {
  const pid = typeof target === 'number' ? target : target?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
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
    return true;
  } catch {
    try {
      if (typeof target === 'object' && typeof target?.kill === 'function') target.kill('SIGKILL');
      else process.kill(pid, 'SIGKILL');
    } catch {}
    return false;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function isPersonalHomePath(dirEntry, realHome, realProfile) {
  if (!dirEntry) return false;
  const norm = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const check = candidate => {
    if (!candidate) return false;
    const base = norm(candidate);
    const cur = norm(dirEntry);
    return cur === base || cur.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
  };
  return check(realHome) || check(realProfile);
}

function safeRemoveOwnedDir(dirPath) {
  if (!dirPath) return;
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) return;
  fs.rmSync(dirPath, { recursive: true, force: true });
}

/**
 * 构造隔离的测试子进程环境变量，并落盘空 HOME / Git / npm 配置文件。
 * 彻底停止透传宿主机真实 HOME、USERPROFILE、APPDATA、LOCALAPPDATA 及各类 Token。
 * 当 Windows 下调用方传入深层 testTmpDir 导致路径接近 MAX_PATH 时，自动切换至系统短临时目录并随 cleanup() 安全回收。
 */
export function buildIsolatedTestEnv(testTmpDir, {
  extraEnv = {},
  toolchainRoots = [],
  stripPersonalPathEntries = false,
  preserveElectronAsNode = false,
  rejectSecretExtraEnv = true,
  stripSecretExtraEnv = false,
} = {}) {
  if (!testTmpDir || typeof testTmpDir !== 'string') {
    throw new Error('testTmpDir is required to build an isolated test environment');
  }
  const candidateIso = path.join(testTmpDir, 'isolated-home');
  const needsShortRoot = process.platform === 'win32' && (
    path.join(candidateIso, 'AppData', 'Roaming').length > 180 ||
    path.join(candidateIso, '.gitconfig.lock').length > 210 ||
    testTmpDir.length > 170
  );
  let ownedExternalRoot = null;
  let isolatedRoot = candidateIso;
  let effectiveTmpDir = testTmpDir;
  if (needsShortRoot) {
    ownedExternalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-h-'));
    isolatedRoot = path.join(ownedExternalRoot, 'h');
    effectiveTmpDir = path.join(ownedExternalRoot, 't');
  }
  const cleanup = () => {
    const target = ownedExternalRoot;
    ownedExternalRoot = null;
    if (target) {
      try { safeRemoveOwnedDir(target); } catch {}
    }
  };

  try {
    const lockPath = path.join(isolatedRoot, '.gitconfig.lock');
    const roamingPath = path.join(isolatedRoot, 'AppData', 'Roaming');
    if (process.platform === 'win32' && (lockPath.length >= 248 || roamingPath.length >= 248)) {
      throw new Error(`Isolated environment path exceeds Windows MAX_PATH safe budget (${Math.max(lockPath.length, roamingPath.length)} chars): ${lockPath}`);
    }
    const xdgConfig = path.join(isolatedRoot, '.config');
    const xdgData = path.join(isolatedRoot, '.local', 'share');
    const xdgCache = path.join(isolatedRoot, '.cache');
    const ghConfig = path.join(xdgConfig, 'gh');
    const npmCache = path.join(xdgCache, 'npm');
    const appData = roamingPath;
    const localAppData = path.join(isolatedRoot, 'AppData', 'Local');
    for (const dir of [effectiveTmpDir, isolatedRoot, xdgConfig, xdgData, xdgCache, ghConfig, npmCache, appData, localAppData]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const emptyGitConfig = path.join(isolatedRoot, '.gitconfig');
    const emptyNpmRc = path.join(isolatedRoot, '.npmrc');
    if (!fs.existsSync(emptyGitConfig)) fs.writeFileSync(emptyGitConfig, '', 'utf8');
    if (!fs.existsSync(emptyNpmRc)) fs.writeFileSync(emptyNpmRc, '', 'utf8');

    const env = {};
    const allowedUpper = new Set(SAFE_TEST_ENV_KEYS);
    let inheritedPath = '';
    for (const [key, val] of Object.entries(process.env)) {
      if (val === undefined) continue;
      const upper = key.toUpperCase();
      if (!allowedUpper.has(upper)) continue;
      if (isSecretEnvEntry(key, val)) continue;
      if (process.platform === 'win32' ? upper === 'PATH' : key === 'PATH') {
        if (!inheritedPath && val) inheritedPath = String(val);
        continue;
      }
      env[key] = val;
    }

    // Filter personal-directory entries from PATH when requested and prepend pinned toolchain roots.
    const rawPath = inheritedPath || process.env.PATH || (process.platform === 'win32' ? (process.env.Path || '') : '');
    const realHome = process.env.HOME;
    const realProfile = process.env.USERPROFILE;
    let pathParts = rawPath.split(path.delimiter).filter(Boolean);
    if (stripPersonalPathEntries) {
      pathParts = pathParts.filter(p => !isPersonalHomePath(p, realHome, realProfile));
    }
    if (Array.isArray(toolchainRoots) && toolchainRoots.length) {
      pathParts = [...toolchainRoots.filter(Boolean), ...pathParts];
    }
    if (pathParts.length) {
      env.PATH = pathParts.join(path.delimiter);
    }

    env.HOME = isolatedRoot;
    env.USERPROFILE = isolatedRoot;
    env.APPDATA = appData;
    env.LOCALAPPDATA = localAppData;
    env.XDG_CONFIG_HOME = xdgConfig;
    env.XDG_DATA_HOME = xdgData;
    env.XDG_CACHE_HOME = xdgCache;
    env.GH_CONFIG_DIR = ghConfig;
    env.GIT_CONFIG_GLOBAL = emptyGitConfig;
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_TERMINAL_PROMPT = '0';
    env.GIT_ASKPASS = '';
    env.SSH_AUTH_SOCK = '';
    env.NPM_CONFIG_USERCONFIG = emptyNpmRc;
    env.NPM_CONFIG_CACHE = npmCache;
    env.TMP = effectiveTmpDir;
    env.TEMP = effectiveTmpDir;
    env.TMPDIR = effectiveTmpDir;
    if (preserveElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }

    for (const [key, val] of Object.entries(extraEnv ?? {})) {
      if (isSecretEnvEntry(key, val)) {
        if (!stripSecretExtraEnv && rejectSecretExtraEnv) {
          throw Object.assign(
            new Error(`Refusing to inject secret environment variable into isolated process: ${key}`),
            { code: 'SECRET_ENV_FORBIDDEN', key },
          );
        }
        delete env[key];
        continue;
      }
      if (val === undefined || val === null) delete env[key];
      else env[key] = String(val);
    }
    return { env, isolatedRoot, emptyGitConfig, emptyNpmRc, ghConfig, tmpDir: effectiveTmpDir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function probeBinary(cmd, args = ['--version']) {
  const winCmd = process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd;
  try {
    const res = spawnSync(winCmd, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) {
      return { command: cmd, status: 'not_installed_on_host', detail: res.error.code || res.error.message };
    }
    const line = String(res.stdout || res.stderr || '').split(/\r?\n/).find(Boolean)?.trim() || '';
    if (res.status !== 0) {
      // e.g. Windows App Execution Alias or broken install
      return { command: cmd, status: 'unusable_on_host', exitCode: res.status, detail: line.slice(0, 200) };
    }
    return { command: cmd, status: 'verified', version: line.slice(0, 120) };
  } catch (err) {
    return { command: cmd, status: 'not_installed_on_host', detail: err.message };
  }
}

/**
 * 动态实测当前宿主机工具链可用性与真实 OS 安全隔离边界（绝不伪报隔离级别）。
 */
export function probeHostIsolationPosture({ dedicatedAccountEnvVar = 'SUPERAGENT_OS_ISOLATED' } = {}) {
  const dedicatedAccount = process.env[dedicatedAccountEnvVar] === '1';
  const toolchains = [
    { command: 'node', status: 'verified', version: process.version, execPath: process.execPath },
    probeBinary('git', ['--version']),
    probeBinary('npm', ['--version']),
    probeBinary('python', ['--version']),
    probeBinary('python3', ['--version']),
    probeBinary('pytest', ['--version']),
    probeBinary('cargo', ['--version']),
    probeBinary('go', ['version']),
    probeBinary('dotnet', ['--version']),
  ];
  return {
    platform: process.platform,
    arch: process.arch,
    isolationLevel: dedicatedAccount ? 'os_account_isolated' : 'env_and_config_isolated_same_os_user',
    credentialBoundary: 'env_whitelist_plus_output_redaction',
    boundaryDisclosure: dedicatedAccount
      ? 'Verification commands run under a dedicated low-privilege OS execution identity with strict env whitelist and output redaction.'
      : 'API credentials remain confined to adapter processes: verification and worktree service child processes inherit only whitelisted environment variables with isolated HOME/USERPROFILE/APPDATA/Git/npm configs and automatic output/retry secret redaction, while still executing under the same OS user identity (strong OS/kernel isolation requires a dedicated low-privilege OS account or container/VM).',
    processTreeCleanup: process.platform === 'win32' ? 'taskkill_tree' : 'process_group_sigkill',
    toolchains,
    measuredAt: new Date().toISOString(),
  };
}
