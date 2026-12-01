#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { readZipEntries, sha256, verifyDocsNoDrift } from './verify-release-manifest.mjs';

function parseArgs(argv) {
  const opts = { repo: path.resolve(import.meta.dirname, '..'), zip: '', skipTests: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) opts.repo = path.resolve(argv[++i]);
    else if (argv[i] === '--zip' && argv[i + 1]) opts.zip = path.resolve(argv[++i]);
    else if (argv[i] === '--skip-tests') opts.skipTests = true;
  }
  return opts;
}

function collectCleanFiles(dir, base = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) throw new Error(`Symbolic link forbidden in clean package: ${full}`);
    if (process.platform === 'win32' && st.isDirectory()) {
      const real = fs.realpathSync(full);
      if (real.toLowerCase() !== path.resolve(full).toLowerCase()) {
        throw new Error(`Directory junction forbidden in clean package: ${full}`);
      }
    }
    const rel = path.relative(base, full).replace(/\\/g, '/');
    if (st.isDirectory()) collectCleanFiles(full, base, acc);
    else if (st.isFile()) acc.push({ full, rel });
  }
  return acc;
}

function assertPrivacyClean(workDir, files) {
  const forbidden = [
    new RegExp(`${'w'}${'wf17'}`, 'i'),
    new RegExp(`${'Codex'}${'Workspace'}`, 'i'),
    new RegExp(`${'F'}:\\\\`, 'i'),
    new RegExp(`${'F'}:/`, 'i'),
  ];
  for (const file of files) {
    if (file.rel.startsWith('.github/')) {
      throw new Error(`Forbidden .github entry in release package: ${file.rel}`);
    }
    const buf = fs.readFileSync(file.full);
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    for (const re of forbidden) {
      if (re.test(text)) {
        throw new Error(`Portability/privacy leak in ${file.rel}: matched ${re}`);
      }
    }
  }
  assert.ok(!fs.existsSync(path.join(workDir, '.github')), '.github directory must not be present in package');
}

export async function verifyCleanPackage({ repo, zip = '', skipTests = false } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clean-pkg-'));
  const workDir = path.join(tmpRoot, 'pkg');
  try {
    fs.mkdirSync(workDir, { recursive: true });
    let sourceMode = 'repo-copy';
    if (zip) {
      sourceMode = 'zip';
      assert.ok(fs.existsSync(zip), `ZIP package not found: ${zip}`);
      const entries = readZipEntries(zip);
      const firstKey = entries.keys().next().value || '';
      const prefix = firstKey.includes('/') ? `${firstKey.split('/')[0]}/` : '';
      for (const [k, buf] of entries) {
        assert.ok(prefix === '' || k.startsWith(prefix), `Unexpected ZIP root prefix for entry: ${k}`);
        const rel = prefix ? k.slice(prefix.length) : k;
        if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) {
          throw new Error(`Unsafe ZIP entry path: ${k}`);
        }
        const dest = path.resolve(workDir, rel);
        const back = path.relative(workDir, dest);
        if (path.isAbsolute(back) || back === '..' || back.startsWith(`..${path.sep}`)) {
          throw new Error(`ZIP entry escapes clean directory: ${k}`);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
      }
    } else {
      const srcRoot = path.resolve(repo);
      for (const f of collectCleanFiles(srcRoot)) {
        const dest = path.join(workDir, f.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(f.full, dest);
      }
    }

    const cleanFiles = collectCleanFiles(workDir);
    assertPrivacyClean(workDir, cleanFiles);

    const sumsPath = path.join(workDir, 'SHA256SUMS.json');
    assert.ok(fs.existsSync(sumsPath), 'Clean package missing SHA256SUMS.json');
    const sums = JSON.parse(fs.readFileSync(sumsPath, 'utf8'));
    const actualPaths = cleanFiles.map(f => f.rel).filter(rel => rel !== 'SHA256SUMS.json').sort();
    const expectedPaths = Object.keys(sums.files || {}).sort();
    assert.deepEqual(actualPaths, expectedPaths, 'Clean package file set must match SHA256SUMS.json exactly');
    for (const rel of actualPaths) {
      const actualHash = sha256(fs.readFileSync(path.join(workDir, rel)));
      assert.equal(actualHash, sums.files[rel], `Clean package SHA-256 mismatch: ${rel}`);
    }

    const docsAudit = verifyDocsNoDrift(workDir);

    let executedTestFiles = [];
    if (!skipTests) {
      const pkg = JSON.parse(fs.readFileSync(path.join(workDir, 'package.json'), 'utf8'));
      const testScript = String(pkg?.scripts?.test || '');
      executedTestFiles = [...testScript.matchAll(/\.\/tests\/[A-Za-z0-9._-]+\.test\.mjs/g)].map(m => m[0]);
      assert.ok(executedTestFiles.length > 0, 'No test files found in clean package package.json');
      execFileSync(process.execPath, ['--no-warnings', '--test', '--test-concurrency=4', ...executedTestFiles], {
        cwd: workDir,
        encoding: 'utf8',
        windowsHide: true,
        stdio: 'pipe',
        maxBuffer: 32 * 1024 * 1024,
      });
    }

    return {
      ok: true,
      sourceMode,
      filesVerified: actualPaths.length,
      docsAudit,
      privacyAudit: '0 leaks / 0 symlinks',
      testsExecuted: executedTestFiles.length,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const result = await verifyCleanPackage(opts);
  console.log(JSON.stringify(result, null, 2));
}
