#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const opts = { repo: process.cwd(), zip: '', remote: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (argv[i] === '--zip' && argv[i + 1]) opts.zip = argv[++i];
    else if (argv[i] === '--remote' && argv[i + 1]) opts.remote = argv[++i];
  }
  opts.repo = path.resolve(opts.repo);
  if (opts.zip) opts.zip = path.resolve(opts.zip);
  return opts;
}

export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

export function readZipEntries(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, `Invalid ZIP (missing EOCD): ${zipPath}`);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let ptr = buf.readUInt32LE(eocdOffset + 16);
  const rawEntries = new Map();
  for (let n = 0; n < totalEntries; n++) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, `Invalid central directory signature at ${ptr}`);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOffset = buf.readUInt32LE(ptr + 42);
    const fullName = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;
    if (fullName.endsWith('/')) continue;

    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, `Invalid local header at ${localOffset}`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) content = Buffer.from(compSlice);
    else if (method === 8) content = zlib.inflateRawSync(compSlice);
    else throw new Error(`Unsupported ZIP compression method ${method} for ${fullName}`);
    assert.equal(content.length, uncompSize, `ZIP size mismatch for ${fullName}`);
    rawEntries.set(fullName, content);
  }
  return rawEntries;
}

function parseSemverTuple(name) {
  const m = /^live-benchmark-v(\d+)\.(\d+)\.(\d+)\.md$/.exec(name);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemverDesc(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (tb[i] !== ta[i]) return tb[i] - ta[i];
  }
  return 0;
}

/**
 * 校对目标路径解析后必须严格落在 realRoot 内。
 */
function assertInsideRealRoot(realRoot, targetPath, label) {
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, realTarget);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
    throw new Error(`${label} resolves outside root directory`);
  }
  return realTarget;
}

/**
 * 校验并创建安全的解压父目录，写入前逐级拦截符号链接、Windows 目录 junction 与根外逃逸。
 */
export function ensureSafeExtractParent(rootDir, destFile) {
  const realRoot = fs.realpathSync(rootDir);
  const backDest = path.relative(realRoot, destFile);
  if (!backDest || path.isAbsolute(backDest) || backDest === '..' || backDest.startsWith(`..${path.sep}`)) {
    throw new Error(`Extraction target escapes root directory: ${destFile}`);
  }
  const parentDir = path.dirname(destFile);
  const relParent = path.relative(realRoot, parentDir);
  if (relParent) {
    let cur = realRoot;
    for (const seg of relParent.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      let st = null;
      try { st = fs.lstatSync(cur); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Refusing to extract through link or non-directory ancestor: ${cur}`);
        }
        if (process.platform === 'win32' && fs.realpathSync(cur).toLowerCase() !== path.resolve(cur).toLowerCase()) {
          throw new Error(`Refusing to extract through directory junction ancestor: ${cur}`);
        }
      } else {
        fs.mkdirSync(cur);
      }
    }
  }
  assertInsideRealRoot(realRoot, parentDir, 'Parent directory');
}

/**
 * 校验中英文 README 中所有相对 Markdown 链接目标存在，真实路径未逃逸仓库根，且基准链接未滞后于 docs/benchmarks/ 最新报告。
 */
export function verifyDocsNoDrift(repoRoot) {
  const root = path.resolve(repoRoot);
  assert.ok(!fs.lstatSync(root).isSymbolicLink(), `Repository root cannot be a symbolic link: ${root}`);
  const realRoot = fs.realpathSync(root);
  const benchDir = path.join(realRoot, 'docs', 'benchmarks');
  let latestBenchmark = null;
  if (fs.existsSync(benchDir)) {
    const candidates = fs.readdirSync(benchDir).filter(f => parseSemverTuple(f) !== null).sort(compareSemverDesc);
    latestBenchmark = candidates[0] || null;
  }

  const linkRe = /\[[^\]]*\]\(([^)]+)\)/g;
  const checkedLinks = [];
  for (const docRel of ['README.md', 'README.en.md']) {
    const docPath = path.join(realRoot, docRel);
    assert.ok(fs.existsSync(docPath), `Missing documentation file: ${docRel}`);
    assert.ok(!fs.lstatSync(docPath).isSymbolicLink(), `Documentation file cannot be a symbolic link: ${docRel}`);
    assertInsideRealRoot(realRoot, docPath, docRel);
    const text = fs.readFileSync(docPath, 'utf8');
    let match;
    let foundBenchRefs = [];
    while ((match = linkRe.exec(text)) !== null) {
      const rawTarget = match[1].trim().replace(/^<|>$/g, '');
      if (!rawTarget || /^(?:https?:|mailto:|data:|#)/i.test(rawTarget)) continue;
      const cleanRel = rawTarget.split(/[?#]/)[0];
      if (!cleanRel) continue;
      const resolved = path.resolve(path.dirname(docPath), cleanRel);
      const back = path.relative(realRoot, resolved);
      assert.ok(!path.isAbsolute(back) && back !== '..' && !back.startsWith(`..${path.sep}`), `Doc link escapes repository in ${docRel}: ${rawTarget}`);
      assert.ok(fs.existsSync(resolved), `Broken relative link in ${docRel}: ${rawTarget}`);
      assert.ok(!fs.lstatSync(resolved).isSymbolicLink(), `Doc link cannot target a symbolic link in ${docRel}: ${rawTarget}`);
      const realTarget = assertInsideRealRoot(realRoot, resolved, `${docRel} -> ${rawTarget}`);
      checkedLinks.push(`${docRel} -> ${cleanRel}`);
      const normRel = path.relative(realRoot, realTarget).replace(/\\/g, '/');
      if (/^docs\/benchmarks\/live-benchmark-v\d+\.\d+\.\d+\.md$/.test(normRel)) {
        foundBenchRefs.push(path.basename(normRel));
      }
    }
    if (latestBenchmark) {
      assert.ok(
        foundBenchRefs.includes(latestBenchmark),
        `${docRel} must reference latest benchmark docs/benchmarks/${latestBenchmark} (found: ${JSON.stringify(foundBenchRefs)})`,
      );
      const stale = foundBenchRefs.filter(b => b !== latestBenchmark);
      assert.deepEqual(
        stale,
        [],
        `${docRel} references stale benchmark file(s) ${JSON.stringify(stale)} instead of ${latestBenchmark}`,
      );
    }
  }
  return { ok: true, latestBenchmark, checkedLinksCount: checkedLinks.length };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const git = (args, encoding) => execFileSync('git', args, { cwd: opts.repo, encoding: encoding ?? 'buffer', maxBuffer: 64 * 1024 * 1024 });

  const dirty = git(['status', '--porcelain'], 'utf8').trim();
  assert.equal(dirty, '', `Working tree must be clean before verifying release manifest:\n${dirty}`);

  const docsAudit = verifyDocsNoDrift(opts.repo);

  const commit = git(['rev-parse', 'HEAD'], 'utf8').trim();
  const blobManifestBuf = git(['cat-file', 'blob', `${commit}:SHA256SUMS.json`]);
  const manifest = JSON.parse(blobManifestBuf.toString('utf8'));
  const manifestPaths = Object.keys(manifest.files || {}).sort();

  const lsOut = git(['ls-tree', '-r', '-z', '--name-only', commit]).toString('utf8');
  const trackedPaths = lsOut.split('\0').filter(p => p && p !== 'SHA256SUMS.json').sort();

  assert.deepEqual(manifestPaths, trackedPaths, 'SHA256SUMS.json path set must match git ls-tree HEAD exactly');

  for (const rel of trackedPaths) {
    const expected = manifest.files[rel];
    const blobHash = sha256(git(['cat-file', 'blob', `${commit}:${rel}`]));
    assert.equal(blobHash, expected, `Git blob SHA-256 mismatch at ${commit}:${rel}`);
    const diskHash = sha256(fs.readFileSync(path.join(opts.repo, rel)));
    assert.equal(diskHash, expected, `Checked-out working file SHA-256 mismatch: ${rel}`);
  }

  let matchedZip = 0;
  if (opts.zip) {
    const entries = readZipEntries(opts.zip);
    const firstKey = entries.keys().next().value || '';
    const prefix = firstKey.includes('/') ? `${firstKey.split('/')[0]}/` : '';
    const zipMap = new Map();
    for (const [k, v] of entries) {
      assert.ok(prefix === '' || k.startsWith(prefix), `Unexpected ZIP root entry ${k}`);
      zipMap.set(prefix ? k.slice(prefix.length) : k, v);
    }
    assert.ok(zipMap.has('SHA256SUMS.json'), 'ZIP missing SHA256SUMS.json');
    assert.equal(sha256(zipMap.get('SHA256SUMS.json')), sha256(blobManifestBuf), 'ZIP SHA256SUMS.json differs from committed SHA256SUMS.json');

    const zipPaths = [...zipMap.keys()].filter(p => p !== 'SHA256SUMS.json').sort();
    assert.deepEqual(zipPaths, trackedPaths, 'ZIP path set must match git ls-tree HEAD and SHA256SUMS.json exactly');
    for (const rel of trackedPaths) {
      assert.equal(sha256(zipMap.get(rel)), manifest.files[rel], `ZIP entry SHA-256 mismatch: ${rel}`);
      matchedZip++;
    }
  }

  let remoteMatched = null;
  if (opts.remote) {
    const remoteOid = git(['rev-parse', '--verify', opts.remote], 'utf8').trim();
    assert.equal(remoteOid, commit, `Remote ref ${opts.remote} (${remoteOid}) != HEAD (${commit})`);
    remoteMatched = remoteOid;
  }

  console.log(JSON.stringify({
    ok: true,
    commit,
    entries: manifestPaths.length,
    matchedBlob: trackedPaths.length,
    matchedDisk: trackedPaths.length,
    docsAudit,
    ...(opts.zip ? { matchedZip } : {}),
    ...(remoteMatched ? { remote: opts.remote, remoteMatched } : {}),
  }, null, 2));
}
