import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ClientRequest, IncomingMessage } from 'node:http';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronState = vi.hoisted(() => ({
  themeSource: 'system' as 'system' | 'light' | 'dark',
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  userData: '',
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => electronState.userData || path.join(tmpdir(), 'polish-a1-userdata'),
  },
  BrowserWindow: {
    fromWebContents: () => null,
  },
  nativeTheme: {
    get themeSource() {
      return electronState.themeSource;
    },
    set themeSource(value: 'system' | 'light' | 'dark') {
      electronState.themeSource = value;
    },
    prefersReducedTransparency: false,
    on: vi.fn(),
  },
  ipcMain: {
    handle: (ch: string, fn: (...args: unknown[]) => unknown) => {
      electronState.ipcHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      electronState.ipcHandlers.delete(ch);
    },
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/model/localEmbedding/catalog', async () => {
  const { createHash: hash } = await import('node:crypto');
  const files = [
    { path: 'config.json', body: 'embedding-config-range-payload-0123456789' },
    {
      path: 'onnx/model.onnx',
      body: 'embedding-onnx-weights-range-payload-abcdefghijklmnopqrstuvwxyz',
    },
  ];
  return {
    MODEL: 'fixture/embedding-gemma-2',
    REVISION: 'b'.repeat(40),
    ARTIFACT_ID: 'fixture-embedding-a1',
    ARTIFACT_FILES: files.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.body),
      sha256: hash('sha256').update(f.body).digest('hex'),
    })),
  };
});

vi.mock('../main/model/localReranker/catalog', async () => {
  const { createHash: hash } = await import('node:crypto');
  const files = [
    { path: 'config.json', body: 'reranker-config-range-payload-0123456789' },
    { path: 'onnx/model_quantized.onnx', body: 'reranker-onnx-payload-0123456789' },
  ];
  return {
    GTE_MODEL: 'fixture/gte-reranker',
    GTE_REVISION: 'c'.repeat(40),
    GTE_FILES: files.map((f) => ({
      path: f.path,
      size: Buffer.byteLength(f.body),
      sha256: hash('sha256').update(f.body).digest('hex'),
    })),
  };
});

import {
  CLOSURE_H2O_GGUF_URL_ENV,
  DEFAULT_H2O_GGUF_URL,
  H2O_CATALOG_PRESET,
  H2O_GGUF_EXPECTED_BYTES,
  H2O_GGUF_EXPECTED_SHA256,
  HF_MIRROR_H2O_GGUF_URL,
  resolveH2oCatalogPreset,
  resolveH2oExpectedSha256,
} from '../main/model/localLlama/h2oCatalogPreset';
import { parseContentRangeHeader } from '../main/model/localLlama/h2oRangeDownload';
import { H2oResourceService } from '../main/model/localLlama/h2oResourceService';
import {
  ArtifactStore,
  DEFAULT_ARTIFACT_MIRROR_ORIGINS,
  RERANK_ARTIFACT_ID,
} from '../main/model/localEmbedding/artifactStore';
import { assertPublicHttpUrl } from '../main/research/netGuard';
import {
  applyNativeThemeSource,
  computeHexRelativeLuminance,
  resolveNativeThemeSource,
} from '../main/windowMaterialRuntime';
import { registerConfigIpc } from '../main/ipc/configIpc';
import {
  IPC_CHANNEL_REGISTRY,
  getIpcChannelPolicy,
} from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  makeAtlasCommand,
  redoAtlasCommand,
  resolveAtlasLinearHistoryStacks,
  undoAtlasCommand,
} from '../../../../../packages/shared-contracts/src/atlas/commands';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const offlinePublicUrlGuard = (targetUrl: string, signal?: AbortSignal) =>
  assertPublicHttpUrl(targetUrl, [], async () => ['93.184.216.34'], signal);

describe('Wave A1 (1A + 2A + 4A + 12A-backend) — Infra & Security Polish', () => {
  const tempRoots: string[] = [];
  const activeServices: H2oResourceService[] = [];

  function makeTempDir(prefix = 'polish-a1-'): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  beforeEach(() => {
    electronState.themeSource = 'system';
    electronState.ipcHandlers.clear();
  });

  afterEach(async () => {
    while (activeServices.length > 0) {
      await activeServices.pop()!.close();
    }
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  // ─── 1A: H2O exact SHA-256 / bytes + HTTP Range resume ───

  it('1A-1: H2O preset pins official HF LFS bytes & SHA-256 and clears preset hash on custom non-H2O URL without sha env', () => {
    expect(H2O_GGUF_EXPECTED_BYTES).toBe(2_708_808_736);
    expect(H2O_GGUF_EXPECTED_SHA256).toBe(
      '5ec969c6edbad5f1750141742f635cc7f01576bf9432151f730f0a6c30042768',
    );
    expect(H2O_CATALOG_PRESET.expectedBytes).toBe(2_708_808_736);
    expect(H2O_CATALOG_PRESET.expectedSha256).toBe(
      '5ec969c6edbad5f1750141742f635cc7f01576bf9432151f730f0a6c30042768',
    );

    // Default falls back to official preset SHA-256 & bytes
    expect(resolveH2oExpectedSha256(undefined, {})).toBe(H2O_GGUF_EXPECTED_SHA256);
    const defaultResolved = resolveH2oCatalogPreset({ env: {} });
    expect(defaultResolved.expectedSha256).toBe(H2O_GGUF_EXPECTED_SHA256);
    expect(defaultResolved.expectedBytes).toBe(H2O_GGUF_EXPECTED_BYTES);

    // Mirror URL of same official filename retains official SHA-256 & bytes
    const mirrorPreset = resolveH2oCatalogPreset({
      env: { [CLOSURE_H2O_GGUF_URL_ENV]: HF_MIRROR_H2O_GGUF_URL },
    });
    expect(mirrorPreset.expectedSha256).toBe(H2O_GGUF_EXPECTED_SHA256);
    expect(mirrorPreset.expectedBytes).toBe(H2O_GGUF_EXPECTED_BYTES);

    // Custom different filename without explicit sha256 does not falsely apply H2O preset SHA/bytes
    const customPreset = resolveH2oCatalogPreset({
      env: { [CLOSURE_H2O_GGUF_URL_ENV]: 'https://hf-mirror.com/org/other-model.gguf' },
    });
    expect(customPreset.expectedSha256).toBeUndefined();
    expect(customPreset.expectedBytes).toBeUndefined();
  });

  it('1A-2: H2O download supports HTTP Range 206 resume, 200 full overwrite fallback, 416 complete verification & corrupt retry, and full-file SHA-256 enforcement', async () => {
    expect(parseContentRangeHeader('bytes 10-19/20')).toEqual({ start: 10, end: 19, total: 20 });
    expect(parseContentRangeHeader('bytes */20')).toEqual({ start: null, end: null, total: 20 });
    expect(parseContentRangeHeader('items 0-5/10')).toBeNull();

    const root = makeTempDir('h2o-range-');
    const payload = Buffer.concat([
      Buffer.from('GGUF\x03\x00\x00\x00'),
      Buffer.from('0123456789ABCDEF'.repeat(4)),
    ]);
    const sha256 = createHash('sha256').update(payload).digest('hex');

    // Case A: Mid-stream network cut preserves .part -> second download sends Range: bytes=<offset>- -> 206 appends -> SHA-256 verified!
    const modelsDirA = path.join(root, 'm-206');
    let callsA = 0;
    const seenRangesA: Array<string | null> = [];
    const svcA = new H2oResourceService({
      modelsDir: modelsDirA,
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      expectedSha256: sha256,
      expectedBytes: payload.byteLength,
      fetchImpl: vi.fn(async (_input, init) => {
        callsA += 1;
        const rangeHeader = new Headers(init?.headers).get('range');
        seenRangesA.push(rangeHeader);
        if (callsA === 1) {
          // Yield first 20 bytes, then drop stream on next pull
          let pulled = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (pulled === 0) {
                pulled = 1;
                ctrl.enqueue(payload.subarray(0, 20));
              } else {
                ctrl.error(new Error('network reset'));
              }
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          });
        }
        expect(rangeHeader).toBe('bytes=20-');
        const rest = payload.subarray(20);
        return new Response(rest, {
          status: 206,
          headers: {
            'content-length': String(rest.byteLength),
            'content-range': `bytes 20-${payload.byteLength - 1}/${payload.byteLength}`,
          },
        });
      }),
    });
    activeServices.push(svcA);

    const firstA = await svcA.download();
    expect(firstA.ok).toBe(false);
    expect(existsSync(svcA.partFilePath)).toBe(true);
    expect(readFileSync(svcA.partFilePath)).toEqual(payload.subarray(0, 20));

    const secondA = await svcA.download();
    expect(secondA.ok).toBe(true);
    expect(seenRangesA).toEqual([null, 'bytes=20-']);
    expect(existsSync(svcA.partFilePath)).toBe(false);
    expect(readFileSync(svcA.weightsFilePath)).toEqual(payload);

    // Case B: Server ignores Range and replies 200 OK -> overwrites from 0 cleanly
    const modelsDirB = path.join(root, 'm-200');
    mkdirSync(modelsDirB, { recursive: true });
    const svcB = new H2oResourceService({
      modelsDir: modelsDirB,
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      expectedSha256: sha256,
      expectedBytes: payload.byteLength,
      fetchImpl: vi.fn(async (_input, init) => {
        expect(new Headers(init?.headers).get('range')).toBe('bytes=12-');
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      }),
    });
    activeServices.push(svcB);
    writeFileSync(svcB.partFilePath, payload.subarray(0, 12));
    expect((await svcB.download()).ok).toBe(true);
    expect(readFileSync(svcB.weightsFilePath)).toEqual(payload);

    // Case C: Existing complete .part (without expectedBytes known) triggers 416 bytes */N -> verified directly via full-file SHA-256!
    const modelsDirC = path.join(root, 'm-416-ok');
    mkdirSync(modelsDirC, { recursive: true });
    const svcC = new H2oResourceService({
      modelsDir: modelsDirC,
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      expectedSha256: sha256,
      fetchImpl: vi.fn(async (_input, init) => {
        expect(new Headers(init?.headers).get('range')).toBe(`bytes=${payload.byteLength}-`);
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${payload.byteLength}` },
        });
      }),
    });
    activeServices.push(svcC);
    writeFileSync(svcC.partFilePath, payload);
    expect((await svcC.download()).ok).toBe(true);
    expect(readFileSync(svcC.weightsFilePath)).toEqual(payload);

    // Case D: Corrupt .part triggers 416 -> deletes corrupt .part and retries cleanly from byte 0
    const modelsDirD = path.join(root, 'm-416-corrupt');
    mkdirSync(modelsDirD, { recursive: true });
    let callsD = 0;
    const svcD = new H2oResourceService({
      modelsDir: modelsDirD,
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      expectedSha256: sha256,
      fetchImpl: vi.fn(async (_input, init) => {
        callsD += 1;
        if (callsD === 1) {
          expect(new Headers(init?.headers).get('range')).toBe(`bytes=${payload.byteLength}-`);
          return new Response(null, {
            status: 416,
            headers: { 'content-range': `bytes */${payload.byteLength}` },
          });
        }
        expect(new Headers(init?.headers).get('range')).toBeNull();
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      }),
    });
    activeServices.push(svcD);
    writeFileSync(svcD.partFilePath, Buffer.alloc(payload.byteLength, 0x58));
    expect((await svcD.download()).ok).toBe(true);
    expect(callsD).toBe(2);
    expect(readFileSync(svcD.weightsFilePath)).toEqual(payload);

    // Case E (P2 #3): HTTP 200 with short Content-Length mismatching expectedBytes fails fast with download-size-mismatch and removes .part
    const modelsDirE = path.join(root, 'm-200-short-cl');
    mkdirSync(modelsDirE, { recursive: true });
    const shortBody = Buffer.from('GGUF\x03\x00\x00\x00SHORT');
    const svcE = new H2oResourceService({
      modelsDir: modelsDirE,
      downloadUrl: DEFAULT_H2O_GGUF_URL,
      expectedSha256: sha256,
      expectedBytes: payload.byteLength,
      fetchImpl: vi.fn(
        async () =>
          new Response(shortBody, {
            status: 200,
            headers: { 'content-length': String(shortBody.byteLength) },
          }),
      ),
    });
    activeServices.push(svcE);
    writeFileSync(svcE.partFilePath, payload.subarray(0, 12));
    const resE = await svcE.download();
    expect(resE.ok).toBe(false);
    if (!resE.ok) {
      expect(resE.error).toContain('download-size-mismatch');
    }
    expect(existsSync(svcE.partFilePath)).toBe(false);
    expect(existsSync(svcE.weightsFilePath)).toBe(false);
  });

  // ─── 1A: ArtifactStore hf-mirror.com <-> huggingface.co fallback + HTTP Range resume ───

  it('1A-3: ArtifactStore prioritizes hf-mirror.com with huggingface.co fallback and resumes .partial via HTTP Range 206', async () => {
    expect(DEFAULT_ARTIFACT_MIRROR_ORIGINS).toEqual([
      'https://hf-mirror.com',
      'https://huggingface.co',
    ]);
    const root = makeTempDir('artifact-range-');
    const bodies: Record<string, Buffer> = {
      'config.json': Buffer.from('embedding-config-range-payload-0123456789'),
      'onnx/model.onnx': Buffer.from(
        'embedding-onnx-weights-range-payload-abcdefghijklmnopqrstuvwxyz',
      ),
    };
    const seenCalls: Array<{ origin: string; file: string; range?: string }> = [];
    let cutOnce = true;

    const request = (
      url: URL,
      listener: (response: IncomingMessage) => void,
      headers?: Readonly<Record<string, string>>,
    ): ClientRequest => {
      const file = Object.keys(bodies).find((k) => url.pathname.endsWith(`/${k}`))!;
      const body = bodies[file]!;
      const range = headers?.Range;
      seenCalls.push({ origin: url.origin, file, range });

      const carrier = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          if (!carrier.destroyed) {
            carrier.destroyed = true;
            queueMicrotask(() => carrier.emit('close'));
          }
          return carrier;
        },
      });

      queueMicrotask(() => {
        const stream = new PassThrough();
        // 1. hf-mirror fails on config.json -> triggers automatic fallback to huggingface.co
        if (url.origin === 'https://hf-mirror.com' && file === 'config.json') {
          Object.assign(stream, { statusCode: 502, headers: {} });
          listener(stream as unknown as IncomingMessage);
          stream.end();
          return;
        }
        // 2. hf-mirror cuts onnx/model.onnx after 15 bytes -> fallback huggingface.co resumes from bytes=15- with 206!
        if (file === 'onnx/model.onnx' && cutOnce) {
          cutOnce = false;
          Object.assign(stream, {
            statusCode: 200,
            headers: { 'content-length': String(body.length) },
          });
          listener(stream as unknown as IncomingMessage);
          stream.write(body.subarray(0, 15));
          setTimeout(() => {
            if (!stream.destroyed) stream.destroy(new Error('mid-stream cut'));
          }, 30);
          return;
        }
        if (range && range.startsWith('bytes=')) {
          const offset = Number(range.slice('bytes='.length, -1));
          const slice = body.subarray(offset);
          Object.assign(stream, {
            statusCode: 206,
            headers: {
              'content-length': String(slice.length),
              'content-range': `bytes ${offset}-${body.length - 1}/${body.length}`,
            },
          });
          listener(stream as unknown as IncomingMessage);
          stream.end(slice);
          return;
        }
        Object.assign(stream, {
          statusCode: 200,
          headers: { 'content-length': String(body.length) },
        });
        listener(stream as unknown as IncomingMessage);
        stream.end(body);
      });
      return carrier as unknown as ClientRequest;
    };

    const store = new ArtifactStore({
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'writable'),
      request,
      urlGuard: offlinePublicUrlGuard,
      logError: vi.fn(),
    });
    await store.download('fixture-embedding-a1');
    expect(store.snapshot.phase).toBe('downloaded');
    expect(seenCalls).toEqual([
      { origin: 'https://hf-mirror.com', file: 'config.json', range: undefined },
      { origin: 'https://huggingface.co', file: 'config.json', range: undefined },
      { origin: 'https://hf-mirror.com', file: 'onnx/model.onnx', range: undefined },
      { origin: 'https://huggingface.co', file: 'onnx/model.onnx', range: 'bytes=15-' },
    ]);

    // Reranker family also shares hf-mirror.com -> huggingface.co fallback
    const rerankCalls: string[] = [];
    const rerankBodies: Record<string, Buffer> = {
      'config.json': Buffer.from('reranker-config-range-payload-0123456789'),
      'onnx/model_quantized.onnx': Buffer.from('reranker-onnx-payload-0123456789'),
    };
    const reranker = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'r-pkg'),
      writableRoot: path.join(root, 'r-writable'),
      urlGuard: offlinePublicUrlGuard,
      logError: vi.fn(),
      request(url, listener) {
        rerankCalls.push(url.origin);
        const name = Object.keys(rerankBodies).find((k) => url.pathname.endsWith(`/${k}`))!;
        const rerankBody = rerankBodies[name]!;
        const carrier = Object.assign(new EventEmitter(), {
          destroyed: false,
          destroy() {
            if (!carrier.destroyed) {
              carrier.destroyed = true;
              queueMicrotask(() => carrier.emit('close'));
            }
            return carrier;
          },
        });
        queueMicrotask(() => {
          const stream = new PassThrough();
          if (url.origin === 'https://hf-mirror.com' && name === 'config.json') {
            Object.assign(stream, { statusCode: 503, headers: {} });
            listener(stream as unknown as IncomingMessage);
            stream.end();
            return;
          }
          Object.assign(stream, {
            statusCode: 200,
            headers: { 'content-length': String(rerankBody.length) },
          });
          listener(stream as unknown as IncomingMessage);
          stream.end(rerankBody);
        });
        return carrier as unknown as ClientRequest;
      },
    });
    await reranker.download(RERANK_ARTIFACT_ID);
    expect(rerankCalls).toEqual([
      'https://hf-mirror.com',
      'https://huggingface.co',
      'https://hf-mirror.com',
    ]);
  });

  // ─── 2A: Packaged CDP gate & prepare-local-runtimes.mjs decoupling ───

  it('2A: main/index.ts blocks CLOSURE_CDP_PORT in packaged production builds and prepare-local-runtimes.mjs removes closure-stable hardcoding', () => {
    const mainIndexSrc = readFileSync(
      path.join(repoRoot, 'apps/desktop/client/shell/main/index.ts'),
      'utf8',
    );
    expect(mainIndexSrc).toContain('__CLOSURE_ENABLE_PACKAGED_TEST_CDP__');
    expect(mainIndexSrc).toContain(
      'const allowPackagedTestCdp = PACKAGED_TEST_CDP_BUILD && backgroundWindow',
    );
    expect(mainIndexSrc).not.toContain('const allowPackagedBackgroundCdp = backgroundWindow');

    const prepScriptPath = path.join(repoRoot, 'scripts/prepare-local-runtimes.mjs');
    const prepSrc = readFileSync(prepScriptPath, 'utf8');
    expect(prepSrc).not.toContain('closure-stable');
    expect(prepSrc).toContain('local-embedding-0.5.0');

    // Missing source without --skip-embedding exits non-zero with clear guidance
    const missingSource = path.join(makeTempDir('prep-miss-'), 'does-not-exist');
    let stderr = '';
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [prepScriptPath, '--dry-run', '--source', missingSource], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      exitCode = e.status ?? 1;
      stderr = e.stderr ?? '';
    }
    expect(exitCode).toBe(2);
    expect(stderr).toContain('--source');
    expect(stderr).toContain('CLOSURE_LOCAL_EMBEDDING_SOURCE');
    expect(stderr).toContain('--skip-embedding');
  });

  // ─── 4A: sandboxPolicy 'main-only' -> 'allow-global-in-sandbox' ───

  it('4A: channelRegistry has 0 legacy main-only policies and exposes allow-global-in-sandbox', () => {
    const policies = IPC_CHANNEL_REGISTRY.map((entry) => entry.sandboxPolicy);
    expect(policies).not.toContain('main-only');
    expect(policies.filter((p) => p === 'allow-global-in-sandbox').length).toBeGreaterThanOrEqual(
      69,
    );
    expect(getIpcChannelPolicy('observability:command')?.sandboxPolicy).toBe(
      'allow-global-in-sandbox',
    );
  });

  // ─── 12A-backend: customTheme persistence + nativeTheme luminance sync + Atlas linear Undo/Redo ───

  it('12A-1: customTheme persists cleanly in preferences.yaml and drives nativeTheme.themeSource by WCAG surface luminance (<0.5 dark, >=0.5 light)', async () => {
    expect(computeHexRelativeLuminance('#000000')).toBeCloseTo(0, 5);
    expect(computeHexRelativeLuminance('#ffffff')).toBeCloseTo(1, 5);
    expect(
      resolveNativeThemeSource('light', {
        enabled: true,
        accent: '#586657',
        surface: '#181a1c',
        ink: '#f2f2f2',
      }),
    ).toBe('dark');
    expect(
      resolveNativeThemeSource('dark', {
        enabled: true,
        accent: '#586657',
        surface: '#faf9f7',
        ink: '#1a1c1b',
      }),
    ).toBe('light');
    expect(
      resolveNativeThemeSource('dark', {
        enabled: false,
        accent: '#586657',
        surface: '#faf9f7',
        ink: '#1a1c1b',
      }),
    ).toBe('dark');
    expect(resolveNativeThemeSource('system', undefined)).toBe('system');

    const home = makeTempDir('prefs-custom-theme-');
    electronState.userData = path.join(home, 'userData');
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    registerConfigIpc();

    const mainFrame = { isDestroyed: () => false };
    const ev = { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
    const save = electronState.ipcHandlers.get('config:save-user-preferences')!;
    const load = electronState.ipcHandlers.get('config:load-user-preferences')!;

    // Enable dark custom theme while base theme is 'light' -> nativeTheme switches to 'dark'
    await save(ev, {
      theme: 'light',
      locale: 'zh-CN',
      customTheme: { enabled: true, accent: '#586657', surface: '#1a1c1e', ink: '#f4f4f2' },
    });
    expect(electronState.themeSource).toBe('dark');
    const loaded1 = (await load(ev)) as {
      customTheme?: { enabled: boolean; accent: string; surface: string; ink: string };
    };
    expect(loaded1.customTheme).toEqual({
      enabled: true,
      accent: '#586657',
      surface: '#1a1c1e',
      ink: '#f4f4f2',
    });

    // Switch to light custom surface -> nativeTheme switches to 'light'
    await save(ev, {
      theme: 'dark',
      locale: 'zh-CN',
      customTheme: { enabled: true, accent: '#2b5f75', surface: '#f7f5f0', ink: '#1c1d1f' },
    });
    expect(electronState.themeSource).toBe('light');

    // Disable customTheme -> nativeTheme restores base theme ('dark')
    await save(ev, {
      theme: 'dark',
      locale: 'zh-CN',
      customTheme: { enabled: false, accent: '#2b5f75', surface: '#f7f5f0', ink: '#1c1d1f' },
    });
    expect(electronState.themeSource).toBe('dark');
    applyNativeThemeSource('system', undefined);
    expect(electronState.themeSource).toBe('system');
  });

  it('12A-2: Atlas commands enforce classic linear Undo/Redo stack: new edit truncates redo, consecutive undos redo LIFO, repeated Undo<->Redo loops work', () => {
    let ws = buildBootstrapAtlasWorkspace('proj-linear', 'author-1', 'Linear Atlas');
    const actor = { id: 'author-1', kind: 'author' as const };
    const putObj = (opId: string, objectId: string, title: string) => {
      const existing = ws.objects[objectId];
      const res = applyAtlasCommand(
        ws,
        makeAtlasCommand(ws, { operationId: opId, projectId: ws.projectId, actor }, [
          {
            op: 'put',
            collection: 'objects',
            id: objectId,
            value: existing
              ? { ...existing, title }
              : {
                  objectId,
                  version: 0,
                  kind: 'settlement',
                  title,
                  domainId: 'domain-main',
                  frameId: 'frame-main',
                  sourceRefs: [],
                  adoption: 'adopted',
                },
          },
        ]),
      );
      expect(res.receipt.status).toBe('applied');
      ws = res.workspace;
    };

    // Seed hall & kitchen
    putObj('op-seed', 'hall', 'Hall 0');
    putObj('op-seed-k', 'kitchen', 'Kitchen 0');

    // 1. Consecutive edits on hall + kitchen + hall again -> consecutive Undo -> LIFO Redo
    putObj('op-1', 'hall', 'Hall 1');
    putObj('op-2', 'kitchen', 'Kitchen 1');
    putObj('op-3', 'hall', 'Hall 2');

    const u3 = undoAtlasCommand(ws, 'op-3', {
      operationId: 'u-3',
      projectId: ws.projectId,
      baseRevision: ws.revision,
      actor,
    });
    expect(u3.receipt.status).toBe('applied');
    ws = u3.workspace;
    expect(ws.objects.hall?.title).toBe('Hall 1');

    const u2 = undoAtlasCommand(ws, 'op-2', {
      operationId: 'u-2',
      projectId: ws.projectId,
      baseRevision: ws.revision,
      actor,
    });
    expect(u2.receipt.status).toBe('applied');
    ws = u2.workspace;
    expect(ws.objects.kitchen?.title).toBe('Kitchen 0');

    const u1 = undoAtlasCommand(ws, 'op-1', {
      operationId: 'u-1',
      projectId: ws.projectId,
      baseRevision: ws.revision,
      actor,
    });
    expect(u1.receipt.status).toBe('applied');
    ws = u1.workspace;
    expect(ws.objects.hall?.title).toBe('Hall 0');

    // Out-of-order Redo (trying op-3 before op-1) MUST be rejected!
    const badOrder = redoAtlasCommand(ws, 'op-3', {
      operationId: 'r-bad',
      projectId: ws.projectId,
      baseRevision: ws.revision,
      actor,
    });
    expect(badOrder.receipt.status).toBe('conflict');

    // LIFO Redo: op-1 -> op-2 -> op-3
    for (const [idx, targetOp] of ['op-1', 'op-2', 'op-3'].entries()) {
      const r = redoAtlasCommand(ws, targetOp, {
        operationId: `r-lifo-${idx}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(r.receipt.status).toBe('applied');
      ws = r.workspace;
    }
    expect(ws.objects.hall?.title).toBe('Hall 2');
    expect(ws.objects.kitchen?.title).toBe('Kitchen 1');

    // 2. Repeated Undo <-> Redo cycles (3 full cycles without stale redoOf lockup!)
    for (let cycle = 1; cycle <= 3; cycle++) {
      const stacksBeforeUndo = resolveAtlasLinearHistoryStacks(ws);
      const undoRes = undoAtlasCommand(ws, stacksBeforeUndo.undoTarget!.operationId, {
        operationId: `u-cycle-${cycle}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(undoRes.receipt.status).toBe('applied');
      ws = undoRes.workspace;
      expect(ws.objects.hall?.title).toBe('Hall 1');

      const stacksBeforeRedo = resolveAtlasLinearHistoryStacks(ws);
      const redoRes = redoAtlasCommand(ws, stacksBeforeRedo.redoTarget!.undoOf!, {
        operationId: `r-cycle-${cycle}`,
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      });
      expect(redoRes.receipt.status).toBe('applied');
      ws = redoRes.workspace;
      expect(ws.objects.hall?.title).toBe('Hall 2');
    }

    // 3. New normal edit after Undo truncates Redo branch (even on disjoint entity!)
    const uBeforeBranch = undoAtlasCommand(
      ws,
      resolveAtlasLinearHistoryStacks(ws).undoTarget!.operationId,
      {
        operationId: 'u-branch',
        projectId: ws.projectId,
        baseRevision: ws.revision,
        actor,
      },
    );
    expect(uBeforeBranch.receipt.status).toBe('applied');
    ws = uBeforeBranch.workspace;
    expect(resolveAtlasLinearHistoryStacks(ws).redoStack).toHaveLength(1);

    putObj('op-new-branch', 'kitchen', 'Kitchen 2 (new branch)');
    expect(resolveAtlasLinearHistoryStacks(ws).redoStack).toHaveLength(0);

    const staleRedo = redoAtlasCommand(ws, 'op-3', {
      operationId: 'r-stale-after-branch',
      projectId: ws.projectId,
      baseRevision: ws.revision,
      actor,
    });
    expect(staleRedo.receipt.status).toBe('conflict');
  });
});
