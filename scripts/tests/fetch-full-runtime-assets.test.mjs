import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  ensureRuntimeNodeModules,
  parseCliArgs,
  resolveHfOrigins,
  verifyOutputDirectory,
} from '../fetch-full-runtime-assets.mjs';
import {
  HeartbeatGuard,
  IntegrityError,
  assertAllowedHttpsUrl,
  downloadVerifiedFile,
  extractVerifiedNpmTarball,
} from '../lib/full-runtime-io.mjs';
import {
  DEFAULT_REPO_ROOT,
  LOCKED_EMBEDDING_RUNTIME_PACKAGES,
  buildHfResolveUrl,
  buildNpmTarballUrl,
  loadFullRuntimeManifest,
  parseTsModelCatalog,
} from '../lib/full-runtime-manifest.mjs';
import { generateEmbeddingRuntimeNotices } from '../lib/full-runtime-notices.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FETCH_SCRIPT = path.resolve(__dirname, '..', 'fetch-full-runtime-assets.mjs');

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildRawTarHeader(name, sizeField, typeflag = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(sizeField, 124, Math.min(sizeField.length, 12), 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTarGz(entries) {
  const blocks = [];
  for (const { name, content, typeflag = '0', rawSize } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const sizeField = rawSize ?? `${data.length.toString(8).padStart(11, '0')}\0`;
    blocks.push(buildRawTarHeader(name, sizeField, typeflag));
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function makeFakeFetch(routes) {
  return async (url, init) => {
    const handler = routes[url];
    if (!handler) {
      return {
        status: 404,
        ok: false,
        statusText: 'Not Found',
        headers: new Headers(),
        body: null,
      };
    }
    return handler(url, init);
  };
}

function makeStreamResponse(buf, status = 200, headers = {}) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const hdrs = new Headers({ 'content-length': String(bytes.length), ...headers });
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
  return { status, ok: status >= 200 && status < 300, statusText: 'OK', headers: hdrs, body };
}

test('loadFullRuntimeManifest loads pure-upstream catalogs (Option A: zero partial MinerU)', () => {
  const lite = loadFullRuntimeManifest(DEFAULT_REPO_ROOT, { mode: 'lite' });
  assert.equal(lite.mode, 'lite');
  assert.equal(lite.targetKey, 'win32-x64');
  assert.equal(lite.runtime.packages.length, Object.keys(LOCKED_EMBEDDING_RUNTIME_PACKAGES).length);
  assert.equal(lite.runtime.packages.length, 41);
  assert.equal(lite.runtime.files.length, 2972);
  assert.equal(lite.embeddingModel, null);
  assert.equal(lite.rerankerModel, null);
  assert.match(lite.manifestSha256, /^[a-f0-9]{64}$/);

  const full = loadFullRuntimeManifest(DEFAULT_REPO_ROOT, { mode: 'full' });
  assert.equal(full.mode, 'full');
  assert.equal(full.embeddingModel.repo, 'onnx-community/embeddinggemma-2-ONNX');
  assert.equal(full.embeddingModel.files.length, 12);
  assert.equal(full.rerankerModel.repo, 'onnx-community/gte-multilingual-reranker-base');
  assert.equal(full.rerankerModel.files.length, 5);
  assert.equal('mineruModels' in full, false);
  assert.equal(full.totalFiles, 2972 + 12 + 5);
  assert.notEqual(full.manifestSha256, lite.manifestSha256);
});

test('URL builders, HTTPS allowlist, and HF-only --mirror normalization work fail-closed', () => {
  assert.equal(
    buildNpmTarballUrl('@huggingface/transformers', '4.3.2'),
    'https://registry.npmjs.org/@huggingface/transformers/-/transformers-4.3.2.tgz',
  );
  assert.equal(
    buildHfResolveUrl('onnx-community/embeddinggemma-2-ONNX', 'abc', 'onnx/model_quantized.onnx'),
    'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/abc/onnx/model_quantized.onnx',
  );

  assert.throws(() => assertAllowedHttpsUrl('http://huggingface.co/test'), /non-HTTPS/i);
  assert.throws(() => assertAllowedHttpsUrl('https://evil.example.com/file'), /allowlist/i);
  assert.throws(
    () => assertAllowedHttpsUrl('https://user:pass@huggingface.co/file'),
    /credentialed/i,
  );

  // B-8: --mirror normalizes origin (no trailing slash, dedupes cleanly) & blocks npmjs
  assert.deepEqual(resolveHfOrigins('https://hf-mirror.com/'), [
    'https://hf-mirror.com',
    'https://huggingface.co',
  ]);
  assert.deepEqual(resolveHfOrigins('https://huggingface.co/'), [
    'https://huggingface.co',
    'https://hf-mirror.com',
  ]);
  assert.throws(() => resolveHfOrigins('https://registry.npmjs.org'), /allowlist/i);
});

test('parseTsModelCatalog rejects missing revision', () => {
  assert.throws(
    () =>
      parseTsModelCatalog("export const MODEL = 'a/b';", {
        modelConst: 'MODEL',
        revisionConst: 'REVISION',
        label: 'test',
      }),
    /Failed to parse/,
  );
});

test('extractVerifiedNpmTarball enforces SHA-256, bomb cap, strict octal size, and pre-strip absolute/traversal guards', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-tar-test-'));
  try {
    const pkgJson = Buffer.from(JSON.stringify({ name: 'demo', version: '1.0.0', license: 'MIT' }));
    const license = Buffer.from('MIT License\n');
    const tgz = buildTarGz([
      { name: 'package/package.json', content: pkgJson },
      { name: 'package/LICENSE', content: license },
      { name: 'package/bin/darwin/foreign.dylib', content: Buffer.from('foreign') },
    ]);

    const expected = [
      { pkgRelPath: 'package.json', size: pkgJson.length, sha256: sha256(pkgJson) },
      { pkgRelPath: 'LICENSE', size: license.length, sha256: sha256(license) },
    ];
    const dest = path.join(tmpDir, 'ok');
    const res = extractVerifiedNpmTarball({
      tgzBuffer: tgz,
      packageDestDir: dest,
      expectedFiles: expected,
      pkgLabel: 'demo@1.0.0',
    });
    assert.equal(res.extractedFiles, 2);
    assert.equal(existsSync(path.join(dest, 'bin', 'darwin', 'foreign.dylib')), false);

    // B-2: maxOutputLength decompression bomb overflow must throw IntegrityError
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: tgz,
          packageDestDir: path.join(tmpDir, 'bomb'),
          expectedFiles: expected,
          pkgLabel: 'bomb@1.0.0',
          maxUncompressedBytes: 256,
        }),
      IntegrityError,
    );

    // B-2: Negative octal size must fail closed instead of infinite loop
    const negSizeTgz = buildTarGz([
      { name: 'package/LICENSE', content: '', rawSize: '-0000001000\0' },
    ]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: negSizeTgz,
          packageDestDir: path.join(tmpDir, 'neg'),
          expectedFiles: expected,
          pkgLabel: 'neg@1.0.0',
        }),
      IntegrityError,
    );

    // B-2: Invalid/NaN octal size must fail closed
    const nanSizeTgz = buildTarGz([
      { name: 'package/LICENSE', content: '', rawSize: 'notoctal89\0' },
    ]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: nanSizeTgz,
          packageDestDir: path.join(tmpDir, 'nan'),
          expectedFiles: expected,
          pkgLabel: 'nan@1.0.0',
        }),
      IntegrityError,
    );

    // B-2: Truncated TAR payload must fail closed
    const truncTar = Buffer.concat([
      buildRawTarHeader('package/LICENSE', `${(4096).toString(8).padStart(11, '0')}\0`),
      Buffer.alloc(128, 0x41),
    ]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: gzipSync(truncTar),
          packageDestDir: path.join(tmpDir, 'trunc'),
          expectedFiles: expected,
          pkgLabel: 'trunc@1.0.0',
        }),
      IntegrityError,
    );

    // B-7: Leading '/' absolute path must be rejected BEFORE stripping first segment
    const absTgz = buildTarGz([{ name: '/etc/passwd', content: 'root' }]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: absTgz,
          packageDestDir: path.join(tmpDir, 'abs'),
          expectedFiles: [
            { pkgRelPath: 'etc/passwd', size: 4, sha256: sha256(Buffer.from('root')) },
          ],
          pkgLabel: 'abs@1.0.0',
        }),
      IntegrityError,
    );

    // Traversal & symlink rejection
    const evilTgz = buildTarGz([{ name: 'package/../escape.txt', content: 'pwn' }]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: evilTgz,
          packageDestDir: path.join(tmpDir, 'evil'),
          expectedFiles: [{ pkgRelPath: 'package.json', size: 1, sha256: '0'.repeat(64) }],
          pkgLabel: 'evil@1.0.0',
        }),
      IntegrityError,
    );
    const symTgz = buildTarGz([{ name: 'package/LICENSE', content: '', typeflag: '2' }]);
    assert.throws(
      () =>
        extractVerifiedNpmTarball({
          tgzBuffer: symTgz,
          packageDestDir: path.join(tmpDir, 'sym'),
          expectedFiles: [{ pkgRelPath: 'LICENSE', size: license.length, sha256: sha256(license) }],
          pkgLabel: 'sym@1.0.0',
        }),
      IntegrityError,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile aborts stalled stream on idle timeout and falls back to next mirror (B-5)', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-dl-idle-'));
  try {
    const payload = Buffer.from('recovered-from-fallback-mirror');
    const url1 = 'https://huggingface.co/onnx-community/demo/resolve/rev/model.onnx';
    const url2 = 'https://hf-mirror.com/onnx-community/demo/resolve/rev/model.onnx';
    let stalledAttempts = 0;

    const fakeFetch = makeFakeFetch({
      [url1]: () => {
        stalledAttempts += 1;
        const stalledBody = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(Buffer.from('partial-')));
            // Intentionally never closes or enqueues again (stalled socket)
          },
        });
        return {
          status: 200,
          ok: true,
          statusText: 'OK',
          headers: new Headers({ 'content-length': String(payload.length) }),
          body: stalledBody,
        };
      },
      [url2]: () => makeStreamResponse(payload),
    });

    const guard = new HeartbeatGuard(30, 'test', () => {});
    const destPath = path.join(tmpDir, 'model.onnx');
    const res = await downloadVerifiedFile({
      urls: [url1, url2],
      destPath,
      expectedSize: payload.length,
      expectedSha256: sha256(payload),
      label: 'demo:model.onnx',
      guard,
      fetchImpl: fakeFetch,
      maxAttemptsPerUrl: 1,
      idleTimeoutMs: 60,
    });
    assert.equal(stalledAttempts, 1);
    assert.equal(res.status, 'downloaded');
    assert.equal(readFileSync(destPath, 'utf8'), payload.toString('utf8'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ensureRuntimeNodeModules extracts atomically, prunes stray files, and verifyOutputDirectory rejects stale mineru', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-rt-e2e-'));
  try {
    const pkgJson = Buffer.from(
      JSON.stringify({ name: 'demo-pkg', version: '1.2.3', license: 'Apache-2.0' }),
    );
    const license = Buffer.from('Apache License 2.0\n');
    const tgz = buildTarGz([
      { name: 'package/package.json', content: pkgJson },
      { name: 'package/LICENSE', content: license },
    ]);
    const url = buildNpmTarballUrl('demo-pkg', '1.2.3');
    const runtimeManifest = {
      targetKey: 'win32-x64',
      versions: { transformers: '4.3.2', ort: '1.31.1', sharp: '0.35.4' },
      ortComponentFilesCount: 1,
      packages: [
        {
          name: 'demo-pkg',
          version: '1.2.3',
          tarballUrl: url,
          totalBytes: pkgJson.length + license.length,
          files: [
            {
              pkgRelPath: 'package.json',
              runtimeRelPath: 'node_modules/demo-pkg/package.json',
              size: pkgJson.length,
              sha256: sha256(pkgJson),
            },
            {
              pkgRelPath: 'LICENSE',
              runtimeRelPath: 'node_modules/demo-pkg/LICENSE',
              size: license.length,
              sha256: sha256(license),
            },
          ],
        },
      ],
      files: [
        {
          path: 'node_modules/demo-pkg/package.json',
          size: pkgJson.length,
          sha256: sha256(pkgJson),
        },
        { path: 'node_modules/demo-pkg/LICENSE', size: license.length, sha256: sha256(license) },
      ],
    };

    const runtimeRoot = path.join(tmpDir, 'local-embedding', 'runtime');
    const noticesRoot = path.join(tmpDir, 'local-embedding', 'notices');
    const guard = new HeartbeatGuard(30, 'test', () => {});
    await ensureRuntimeNodeModules({
      runtimeRoot,
      runtimeManifest,
      guard,
      fetchImpl: makeFakeFetch({ [url]: () => makeStreamResponse(tgz) }),
    });
    generateEmbeddingRuntimeNotices({ runtimeRoot, noticesRoot, runtimeManifest });

    // B-1: verifyOutputDirectory must fail closed if stale local-embedding/mineru exists
    const fakeManifest = {
      mode: 'lite',
      targetKey: 'win32-x64',
      runtime: runtimeManifest,
      totalFiles: 2,
      totalBytes: pkgJson.length + license.length,
    };
    assert.equal((await verifyOutputDirectory(tmpDir, fakeManifest, guard)).verified, true);
    mkdirSync(path.join(tmpDir, 'local-embedding', 'mineru'), { recursive: true });
    await assert.rejects(() => verifyOutputDirectory(tmpDir, fakeManifest, guard), IntegrityError);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI --dry-run (full & lite) and --manifest-hash execute cleanly with zero partial MinerU', () => {
  const dryOut = execFileSync(process.execPath, [FETCH_SCRIPT, '--mode', 'full', '--dry-run'], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(dryOut, /fetch-full-runtime-assets \[DRY-RUN \| mode=full \| target=win32-x64\]/);
  assert.match(dryOut, /Runtime \(npm\)\s*:\s*41 packages, 2972 files/);
  assert.match(dryOut, /Embedding Model\s*:\s*onnx-community\/embeddinggemma-2-ONNX/);
  assert.match(dryOut, /Reranker Model\s*:\s*onnx-community\/gte-multilingual-reranker-base/);
  assert.doesNotMatch(dryOut, /MinerU ONNX/);

  const liteOut = execFileSync(process.execPath, [FETCH_SCRIPT, '--mode', 'lite', '--dry-run'], {
    cwd: DEFAULT_REPO_ROOT,
    encoding: 'utf8',
  });
  assert.match(liteOut, /mode=lite/);

  const hashOut = execFileSync(
    process.execPath,
    [FETCH_SCRIPT, '--mode', 'full', '--manifest-hash'],
    { cwd: DEFAULT_REPO_ROOT, encoding: 'utf8' },
  ).trim();
  assert.match(hashOut, /^[a-f0-9]{16}$/);

  const parsed = parseCliArgs(['--mode', 'lite', '--dry-run', '--concurrency', '3']);
  assert.equal(parsed.mode, 'lite');
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.targetKey, 'win32-x64');

  const parsedMac = parseCliArgs(['--target', 'darwin-arm64', '--dry-run']);
  assert.equal(parsedMac.targetKey, 'darwin-arm64');
  assert.throws(() => parseCliArgs(['--target', 'freebsd-x64']), /Unsupported --target/);

  for (const uncalibrated of ['darwin-arm64', 'darwin-x64', 'linux-x64']) {
    assert.throws(
      () => loadFullRuntimeManifest(DEFAULT_REPO_ROOT, { mode: 'lite', targetKey: uncalibrated }),
      /not calibrated/,
    );
  }
});
