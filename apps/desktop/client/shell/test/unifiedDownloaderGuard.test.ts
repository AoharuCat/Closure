import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createManifestArtifactStore,
  type ArtifactManifestFile,
} from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import {
  expandGitHubMirrorUrls,
  expandHfMirrorUrls,
  expandMirrorUrls,
  GITHUB_MIRROR_PREFIXES,
  HF_MIRROR_ORIGINS,
} from '@closure/shell-core/tools/artifactMirrors';
import {
  AtomicDirSwapError,
  atomicSwapDirectory,
  atomicSwapDirectorySync,
} from '@closure/shell-core/tools/atomicDirSwap';
import {
  downloadVerifiedArtifactToFile,
  parseContentRangeHeader,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';

const here = path.dirname(fileURLToPath(import.meta.url));
const shellMainRoot = path.resolve(here, '../main');
const repoRoot = path.resolve(here, '../../../../..');

const DOWNLOAD_ENGINE_ALLOWLIST = new Set([
  'tools/verifiedArtifactDownloader.ts',
  'tools/verifiedRangeTransfer.ts',
  'tools/artifactMirrors.ts',
  'tools/atomicDirSwap.ts',
  'tools/verifiedTarExtractor.ts',
  'tools/downloadSpeedTracker.ts',
  'net/systemFetch.ts',
  'ipc/updateIpc.ts',
]);

const REQUIRED_DOWNLOAD_CONSUMERS = [
  'packages/pi-runtime-host/src/model/localLlama/h2oRangeDownload.ts',
  'packages/pi-runtime-host/src/model/localEmbedding/artifactStore.ts',
  'packages/pi-runtime-host/src/model/localLlama/llamaRuntimeDownloader.ts',
  'packages/media-research/src/research/managedTools.ts',
  'packages/media-research/src/research/mineruResourceDownloader.ts',
  'packages/media-research/src/imageStudio/optionalLocalVisualTools.ts',
  'packages/media-research/src/imageStudio/communityDictionaryDownloader.ts',
] as const;

function collectMainTsFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectMainTsFiles(full, rel));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(rel);
    }
  }
  return out.sort();
}

describe('Unified VerifiedArtifactDownloader architectural guardrails', () => {
  it('blocks duplicate Content-Range parsers and hand-rolled HTTP Range download loops outside the tools/ allowlist', () => {
    const mainFiles = collectMainTsFiles(shellMainRoot);
    expect(mainFiles.length).toBeGreaterThan(20);

    const duplicateRangeParsers: string[] = [];
    const duplicateRangeLoops: string[] = [];
    const duplicateMirrorPrefixes: string[] = [];

    for (const rel of mainFiles) {
      if (DOWNLOAD_ENGINE_ALLOWLIST.has(rel)) continue;
      const source = readFileSync(path.join(shellMainRoot, rel), 'utf8');

      if (/\b(?:function|const|let|var)\s+parseContentRangeHeader\b/.test(source)) {
        duplicateRangeParsers.push(rel);
      }
      if (/\bRange['"]?\s*:\s*`bytes=\$\{|\bbytes=\$\{[^}]+\}-/.test(source)) {
        duplicateRangeLoops.push(rel);
      }
      if (/\bconst\s+GITHUB_MIRROR_PREFIXES\b|https:\/\/ghfast\.top\//.test(source)) {
        duplicateMirrorPrefixes.push(rel);
      }
    }

    expect(duplicateRangeParsers).toEqual([]);
    expect(duplicateRangeLoops).toEqual([]);
    expect(duplicateMirrorPrefixes).toEqual([]);
  });

  it('requires every artifact/model/tool downloader consumer to delegate to tools/verifiedArtifactDownloader', () => {
    for (const rel of REQUIRED_DOWNLOAD_CONSUMERS) {
      const source = readFileSync(path.join(repoRoot, rel), 'utf8');
      expect(
        /from\s+['"][^'"]*tools\/verifiedArtifactDownloader['"]/.test(source),
        `Expected ${rel} to import from tools/verifiedArtifactDownloader`,
      ).toBe(true);
    }
  });
});

describe('Unified downloader shared primitives & generalized manifest store', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expands HF and GitHub mirrors cleanly from single-source artifactMirrors', () => {
    expect(HF_MIRROR_ORIGINS).toEqual(['https://hf-mirror.com', 'https://huggingface.co']);
    expect(GITHUB_MIRROR_PREFIXES[0]).toBe('');
    expect(GITHUB_MIRROR_PREFIXES).toContain('https://ghfast.top/');

    expect(expandHfMirrorUrls('https://huggingface.co/org/repo/resolve/main/model.onnx')).toEqual([
      'https://hf-mirror.com/org/repo/resolve/main/model.onnx',
      'https://huggingface.co/org/repo/resolve/main/model.onnx',
    ]);
    expect(expandHfMirrorUrls('org/repo/resolve/rev/a.bin')).toEqual([
      'https://hf-mirror.com/org/repo/resolve/rev/a.bin',
      'https://huggingface.co/org/repo/resolve/rev/a.bin',
    ]);
    expect(
      expandGitHubMirrorUrls(['https://github.com/org/repo/releases/download/v1/app.zip']),
    ).toEqual([
      'https://github.com/org/repo/releases/download/v1/app.zip',
      'https://ghfast.top/https://github.com/org/repo/releases/download/v1/app.zip',
      'https://gh-proxy.com/https://github.com/org/repo/releases/download/v1/app.zip',
      'https://mirror.ghproxy.com/https://github.com/org/repo/releases/download/v1/app.zip',
    ]);
    expect(
      expandMirrorUrls([
        'https://huggingface.co/a/b/resolve/main/w.onnx',
        'https://github.com/o/r/releases/download/v1/bin.zip',
      ]),
    ).toHaveLength(6);
  });

  it('performs crash-safe 4-step atomicSwapDirectory (async & sync) with automatic rollback on failure', async () => {
    const root = makeTempDir('closure-atomic-swap-');
    const target = path.join(root, 'target');
    const stage1 = path.join(root, 'stage1');
    await mkdir(target, { recursive: true });
    await mkdir(stage1, { recursive: true });
    await writeFile(path.join(target, 'ver.txt'), 'v1');
    await writeFile(path.join(stage1, 'ver.txt'), 'v2');

    await expect(
      atomicSwapDirectory(stage1, target, {
        afterSwap: async () => {
          throw new Error('manifest-commit-failed');
        },
      }),
    ).rejects.toBeInstanceOf(AtomicDirSwapError);
    expect(await readFile(path.join(target, 'ver.txt'), 'utf8')).toBe('v1');

    const stage2 = path.join(root, 'stage2');
    await mkdir(stage2, { recursive: true });
    await writeFile(path.join(stage2, 'ver.txt'), 'v2-ok');
    const res = await atomicSwapDirectory(stage2, target);
    expect(res.movedPrevious).toBe(true);
    expect(await readFile(path.join(target, 'ver.txt'), 'utf8')).toBe('v2-ok');

    const stage3 = path.join(root, 'stage3');
    await mkdir(stage3, { recursive: true });
    writeFileSync(path.join(stage3, 'ver.txt'), 'v3-sync');
    atomicSwapDirectorySync(stage3, target);
    expect(readFileSync(path.join(target, 'ver.txt'), 'utf8')).toBe('v3-sync');
  });

  it('supports RFC 9110 Range 206 resume across mirrors and reports speedBytesPerSec in downloadVerifiedArtifactToFile', async () => {
    expect(parseContentRangeHeader('bytes 4-9/10')).toEqual({ start: 4, end: 9, total: 10 });
    const root = makeTempDir('closure-unified-range-');
    const destPath = path.join(root, 'weights.onnx');
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const sha256 = createHash('sha256').update(payload).digest('hex');

    const seenRanges: Array<{ url: string; range: string | null }> = [];
    const speeds: Array<number | null | undefined> = [];

    const result = await downloadVerifiedArtifactToFile({
      urls: [
        'https://hf-mirror.com/org/model/resolve/main/weights.onnx',
        'https://huggingface.co/org/model/resolve/main/weights.onnx',
      ],
      destPath,
      resume: true,
      expectedBytes: payload.byteLength,
      expectedSha256: sha256,
      allowedDomains: ['hf-mirror.com', 'huggingface.co'],
      guard: async () => {},
      onProgress: (_received, _total, speed) => {
        speeds.push(speed);
      },
      fetchFn: async (url, init) => {
        const range = new Headers(init?.headers).get('range');
        seenRanges.push({ url, range });
        if (url.startsWith('https://hf-mirror.com/')) {
          let emitted = false;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (!emitted) {
                emitted = true;
                ctrl.enqueue(payload.subarray(0, 10));
              } else {
                ctrl.error(new Error('mirror-reset'));
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          });
        }
        const offset = Number(range!.slice('bytes='.length, -1));
        const rest = payload.subarray(offset);
        return new Response(rest, {
          status: 206,
          headers: {
            'content-length': String(rest.byteLength),
            'content-range': `bytes ${offset}-${payload.byteLength - 1}/${payload.byteLength}`,
          },
        });
      },
    });

    expect(result.sha256).toBe(sha256);
    expect(result.byteLength).toBe(payload.byteLength);
    expect(seenRanges).toEqual([
      { url: 'https://hf-mirror.com/org/model/resolve/main/weights.onnx', range: null },
      { url: 'https://huggingface.co/org/model/resolve/main/weights.onnx', range: 'bytes=10-' },
    ]);
    expect(readFileSync(destPath)).toEqual(payload);
    expect(existsSync(`${destPath}.part`)).toBe(false);
    expect(speeds.length).toBeGreaterThan(0);
  });

  it('allows instantiating a generic manifest ArtifactStore catalog (e.g. mineru-weights) with Range resume & verification', async () => {
    const root = makeTempDir('closure-manifest-store-');
    const fixtures: Record<string, Buffer> = {
      'layout/model.onnx': Buffer.from('MINERU-LAYOUT-ONNX-WEIGHTS-DATA'),
      'ocr/det.onnx': Buffer.from('MINERU-OCR-DET-ONNX-WEIGHTS-DATA'),
    };
    const files: ArtifactManifestFile[] = Object.entries(fixtures).map(([filePath, buf]) => ({
      path: filePath,
      size: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    }));

    const store = createManifestArtifactStore({
      id: 'mineru-weights-test-v4.4.6',
      stagingPrefix: '.mineru-weights-',
      files,
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'installed', 'mineru-weights'),
      buildUrls: (file, mirrors) =>
        expandHfMirrorUrls(`opendatalab/MinerU/resolve/v4.4.6/${file.path}`, mirrors),
      urlGuard: async () => {},
      logError: vi.fn(),
      fetchFn: async (url) => {
        const key = Object.keys(fixtures).find((k) => url.endsWith(`/${k}`))!;
        const body = fixtures[key]!;
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'content-length': String(body.byteLength) },
        });
      },
    });

    await store.download('mineru-weights-test-v4.4.6');
    expect(store.snapshot).toMatchObject({
      catalogId: 'mineru-weights-test-v4.4.6',
      phase: 'downloaded',
      totalFiles: 2,
      verifiedFiles: 2,
      errorCode: null,
    });
    const verifiedDir = await store.getVerifiedDirectory();
    expect(await readFile(path.join(verifiedDir, 'layout/model.onnx'))).toEqual(
      fixtures['layout/model.onnx'],
    );
    expect(await readFile(path.join(verifiedDir, 'ocr/det.onnx'))).toEqual(
      fixtures['ocr/det.onnx'],
    );
  });

  it('keeps ArtifactStore receivedBytes bounded <= totalBytes across mirror fallback 206 -> 200 resets', async () => {
    const root = makeTempDir('closure-manifest-retry-progress-');
    const bodyA = Buffer.from('FILE-A-PAYLOAD-0123456789');
    const bodyB = Buffer.from('FILE-B-PAYLOAD-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789');
    const fixtures: Record<string, Buffer> = { 'a.bin': bodyA, 'b.bin': bodyB };
    const files: ArtifactManifestFile[] = Object.entries(fixtures).map(([filePath, buf]) => ({
      path: filePath,
      size: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    }));
    const expectedTotal = bodyA.byteLength + bodyB.byteLength;
    let cutPrimaryB = true;

    const store = createManifestArtifactStore({
      id: 'mineru-retry-progress-test',
      files,
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'installed'),
      buildUrls: (file, mirrors) =>
        expandHfMirrorUrls(`opendatalab/MinerU/resolve/v4.4.6/${file.path}`, mirrors),
      urlGuard: async () => {},
      logError: vi.fn(),
      fetchFn: async (url) => {
        const key = url.endsWith('/a.bin') ? 'a.bin' : 'b.bin';
        const body = fixtures[key]!;
        if (key === 'b.bin' && url.startsWith('https://hf-mirror.com/') && cutPrimaryB) {
          cutPrimaryB = false;
          let sent = false;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (!sent) {
                sent = true;
                ctrl.enqueue(new Uint8Array(body.subarray(0, 20)));
              } else {
                ctrl.error(new Error('primary-mirror-reset'));
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(body.byteLength) },
          });
        }
        // Fallback mirror ignores Range header and replies with full 200 OK from byte 0.
        return new Response(new Uint8Array(body), {
          status: 200,
          headers: { 'content-length': String(body.byteLength) },
        });
      },
    });

    const observedReceived: number[] = [];
    const off = store.subscribe((snap) => {
      if (snap.receivedBytes !== null) observedReceived.push(snap.receivedBytes);
    });
    await store.download('mineru-retry-progress-test');
    off();

    expect(store.snapshot.phase).toBe('downloaded');
    expect(store.snapshot.receivedBytes).toBe(expectedTotal);
    expect(observedReceived.every((bytes) => bytes <= expectedTotal)).toBe(true);
    expect(Math.max(...observedReceived)).toBe(expectedTotal);
  });
});
