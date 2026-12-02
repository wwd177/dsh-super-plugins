#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const opts = {
    repo: path.resolve(import.meta.dirname, '..'),
    fast: false,
    skipCoreSync: false,
    allowDevRoot: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (argv[i] === '--fast') opts.fast = true;
    else if (argv[i] === '--skip-core-sync') opts.skipCoreSync = true;
    else if (argv[i] === '--allow-dev-root') opts.allowDevRoot = true;
  }
  return opts;
}

const DEV_ONLY_ROOT_ENTRIES = new Set(['backup-before-v0151', 'build-release.mjs', '验收记录.md', '使用说明.md']);

function collectCleanTree(dir, base = dir, acc = [], rootSkip = null) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (dir === base && rootSkip && rootSkip.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) throw new Error(`Symbolic link forbidden: ${full}`);
    if (process.platform === 'win32' && st.isDirectory()) {
      const real = fs.realpathSync(full);
      if (real.toLowerCase() !== path.resolve(full).toLowerCase()) {
        throw new Error(`Directory junction forbidden: ${full} -> ${real}`);
      }
    }
    const rel = path.relative(base, full).replace(/\\/g, '/');
    if (st.isDirectory()) collectCleanTree(full, base, acc, rootSkip);
    else if (st.isFile()) acc.push({ full, rel });
  }
  return acc;
}

function assertCleanAndCopy(srcRoot, dstRoot, { allowDevRoot = false } = {}) {
  if (!allowDevRoot) {
    for (const devEntry of DEV_ONLY_ROOT_ENTRIES) {
      if (fs.existsSync(path.join(srcRoot, devEntry))) {
        throw new Error(`Forbidden dev-only root entry in release/CI mode (pass --allow-dev-root only for dev checkout): ${devEntry}`);
      }
    }
  }
  const files = collectCleanTree(srcRoot, srcRoot, [], allowDevRoot ? DEV_ONLY_ROOT_ENTRIES : null);
  const forbidden = [
    new RegExp(`${'w'}${'wf17'}`, 'i'),
    new RegExp(`${'Codex'}${'Workspace'}`, 'i'),
    new RegExp(`${'F'}:\\\\`, 'i'),
    new RegExp(`${'F'}:/`, 'i'),
  ];
  assert.ok(!fs.existsSync(path.join(srcRoot, '.github')), '.github directory forbidden in DSH source/release tree');
  for (const f of files) {
    if (f.rel.startsWith('.github/')) throw new Error(`Forbidden .github entry: ${f.rel}`);
    const buf = fs.readFileSync(f.full);
    if (!buf.includes(0)) {
      const text = buf.toString('utf8');
      for (const re of forbidden) {
        if (re.test(text)) throw new Error(`Privacy/portability leak in ${f.rel}: ${re}`);
      }
    }
    const dest = path.resolve(dstRoot, f.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf, { flag: 'wx' });
  }
  return files.length;
}

function createMockDshCli(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  const mockLogic = path.join(binDir, 'mock-dsh.mjs');
  fs.writeFileSync(mockLogic, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const args = process.argv.slice(2);',
    "const pIdx = args.indexOf('--profile');",
    "const profile = pIdx >= 0 ? args[pIdx + 1] : 'desktop';",
    "const dshHome = process.env.DSH_HOME || '';",
    "const pkgFile = path.join(dshHome, 'profiles', profile, 'package.json');",
    "const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));",
    'pkg.dependencies = pkg.dependencies || {};',
    'pkg.dsh = pkg.dsh || { profile: { bundles: [] } };',
    'pkg.dsh.profile = pkg.dsh.profile || { bundles: [] };',
    'pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];',
    "if (args.includes('add')) {",
    '  const specs = args.slice(args.indexOf("add") + 1);',
    '  const pairs = [["@local/dsh-superagent-menu", specs[0]], ["@local/dsh-super-teams", specs[1]]];',
    '  for (const [name, spec] of pairs) {',
    '    if (spec) pkg.dependencies[name] = spec;',
    '    if (!pkg.dsh.profile.bundles.includes(name)) pkg.dsh.profile.bundles.push(name);',
    '  }',
    '  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\\n", "utf8");',
    "  process.exit(0);",
    '}',
    "if (args.includes('remove')) {",
    '  for (const name of ["@local/dsh-superagent-menu", "@local/dsh-super-teams"]) {',
    '    delete pkg.dependencies[name];',
    '    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter(b => b !== name);',
    '  }',
    '  fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\\n", "utf8");',
    "  process.exit(0);",
    '}',
  ].join('\n'), 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'dsh.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${mockLogic}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(binDir, 'dsh');
  fs.writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockLogic}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(shPath, 0o755);
  return shPath;
}

export async function runDshLocalCiGate(opts = {}) {
  const repoRoot = path.resolve(opts.repo || path.resolve(import.meta.dirname, '..'));
  const coreSyncScript = path.resolve(repoRoot, '../superagent-engine-core/scripts/sync-core.mjs');
  let coreSyncChecked = false;
  if (!opts.skipCoreSync && fs.existsSync(coreSyncScript)) {
    execFileSync(process.execPath, [coreSyncScript, '--check'], { stdio: 'pipe', encoding: 'utf8', windowsHide: true });
    coreSyncChecked = true;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ci-gate-'));
  try {
    const cleanRepo = path.join(tmpRoot, 'repo');
    fs.mkdirSync(cleanRepo, { recursive: true });
    const filesCopied = assertCleanAndCopy(repoRoot, cleanRepo, { allowDevRoot: Boolean(opts.allowDevRoot) });

    // 1. Cold-start 8-tool enumeration in zero-node_modules clean environment
    const schemaUrl = pathToFileURL(path.join(cleanRepo, 'packages', 'super-teams', 'dist', 'tool-schemas.mjs')).href;
    const coldOut = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import { primaryToolSchemas } from ${JSON.stringify(schemaUrl)}; console.log(JSON.stringify(primaryToolSchemas.map(t => t.name)));`],
      { cwd: cleanRepo, encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_PATH: '' } }
    );
    const toolNames = JSON.parse(coldOut.trim());
    assert.equal(toolNames.length, 8, `Expected exactly 8 primary DSH tools on cold start, got ${toolNames.length}`);

    // 2. Test suite in clean directory
    const pkg = JSON.parse(fs.readFileSync(path.join(cleanRepo, 'package.json'), 'utf8'));
    const allTestFiles = [...String(pkg?.scripts?.test || '').matchAll(/\.\/tests\/[A-Za-z0-9._-]+\.test\.mjs/g)].map(m => m[0]);
    const selectedTests = opts.fast
      ? allTestFiles.filter(f => f.includes('v0210') || f.includes('board.test')).slice(0, 2)
      : allTestFiles;
    if (selectedTests.length > 0) {
      execFileSync(process.execPath, ['--no-warnings', '--test', '--test-concurrency=2', ...selectedTests], {
        cwd: cleanRepo,
        stdio: 'pipe',
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      });
    }

    // 3. Mock-CLI preflight (nonexistent dir read-only check) + install + verify + doctor + uninstall lifecycle
    const installScript = path.join(cleanRepo, 'scripts', 'install.mjs');
    const missingHome = path.join(tmpRoot, 'nonexistent-dsh-home');
    const cliBin = createMockDshCli(path.join(tmpRoot, 'bin'));
    const missingRun = spawnSync(process.execPath, [installScript, '--preflight', '--dsh-home', missingHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(missingRun.status, 1, 'Preflight on missing dshHome must exit with status 1');
    const preMissing = JSON.parse(String(missingRun.stdout || '{}').trim().replace(/^\uFEFF/, '') || '{}');
    assert.equal(preMissing.readyToInstall, false, 'Preflight must report false when dshHome does not exist');
    assert.equal(fs.existsSync(missingHome), false, 'Read-only preflight must NEVER create missing dshHome');

    const dshHome = path.join(tmpRoot, 'dsh-home');
    fs.mkdirSync(path.join(dshHome, 'profiles', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(dshHome, 'profiles', 'desktop', 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { '@example/unrelated': '1.0.0' },
      dsh: { profile: { bundles: ['@example/unrelated'] } },
    }, null, 2), 'utf8');

    const preReady = JSON.parse(execFileSync(process.execPath, [installScript, '--preflight', '--dsh-home', dshHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(preReady.ok, true);

    const installed = JSON.parse(execFileSync(process.execPath, [installScript, '--dsh-home', dshHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(installed.ok, true);

    const verified = JSON.parse(execFileSync(process.execPath, [installScript, '--verify', '--dsh-home', dshHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(verified.ok, true);
    assert.equal(verified.skills.length, 4);

    const doctored = JSON.parse(execFileSync(process.execPath, [installScript, '--doctor', '--dsh-home', dshHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(doctored.ok, true);
    assert.equal(doctored.installedCore.ok, true);

    const uninstalled = JSON.parse(execFileSync(process.execPath, [installScript, '--uninstall', '--dsh-home', dshHome, '--dsh-cli', cliBin, '--json'], {
      cwd: cleanRepo,
      encoding: 'utf8',
      windowsHide: true,
    }));
    assert.equal(uninstalled.ok, true);
    assert.equal(uninstalled.sharedAssetsPreserved, false);

    return {
      ok: true,
      platform: process.platform,
      node: process.versions.node,
      filesCopied,
      coreSyncChecked,
      coldStartToolCount: toolNames.length,
      testsExecuted: selectedTests.length,
      mockLifecycle: 'preflight(missing+ready)->install->verify->doctor->uninstall OK',
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  try {
    const out = await runDshLocalCiGate(opts);
    console.log(JSON.stringify(out, null, 2));
  } catch (err) {
    // Allow exit code 1 from non-zero preflight JSON only inside internal helper, never top-level failure
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }
}
