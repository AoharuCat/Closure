import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronNetState = vi.hoisted(() => ({
  fetch: undefined as
    | ((
        input: string | Request,
        init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
      ) => Promise<Response>)
    | undefined,
  request: undefined as
    | ((options: {
        method?: string;
        url: string;
        redirect?: 'follow' | 'error' | 'manual';
        headers?: Record<string, string | string[]>;
      }) => EventEmitter & { end(): void; abort(): void })
    | undefined,
}));

import { registerHostElectronNetApis } from '@closure/shell-core/core/hostNetPort';

registerHostElectronNetApis(() => ({
  net: {
    get fetch() {
      return electronNetState.fetch;
    },
    get request() {
      return electronNetState.request;
    },
  } as never,
}));

vi.mock('electron', () => ({
  net: {
    get fetch() {
      return electronNetState.fetch;
    },
    get request() {
      return electronNetState.request;
    },
  },
}));

const rerankerFixture = vi.hoisted(() => ({
  'config.json': '{"architectures":["NewForSequenceClassification"]}',
  'onnx/model_quantized.onnx': 'ONNX-RERANKER-WEIGHTS-BYTES',
}));

vi.mock('@closure/pi-runtime-host/model/localReranker/catalog', async () => {
  const { createHash: sha } = await import('node:crypto');
  return {
    GTE_MODEL: 'onnx-community/gte-multilingual-reranker-base',
    GTE_REVISION: 'ee64367e35a2db0da46bb6497e13a18f8bd585cb',
    GTE_FILES: Object.entries(rerankerFixture).map(([filePath, content]) => ({
      path: filePath,
      size: Buffer.byteLength(content),
      sha256: sha('sha256').update(content).digest('hex'),
    })),
  };
});

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import {
  createElectronNetHttpsRequest,
  createElectronNetRequestFetch,
  resolveSystemFetch,
  systemFetch,
} from '@closure/shell-core/net/systemFetch';
import { ArtifactStore, RERANK_ARTIFACT_ID } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import { VerifiedArtifactDownloader } from '@closure/shell-core/tools/verifiedArtifactDownloader';

const offlinePublicUrlGuard = (targetUrl: string, signal?: AbortSignal) =>
  assertPublicHttpUrl(targetUrl, [], async () => ['93.184.216.34'], signal);

/**
 * Faithful Electron 44 `ClientRequest` mock: in real Electron 44, `ClientRequest`
 * extends Node `Writable` (`autoDestroy: true`), so `req.end()` immediately emits
 * `'finish'` -> `'close'` via microtask BEFORE any server `'redirect'`/`'response'`/
 * `'error'` arrives on subsequent ticks, and `req.abort()` emits `'abort'` (and
 * closes any active `IncomingMessage` without `'end'`).
 */
function createElectron44MockRequest(
  onAfterWritableClose?: (
    req: EventEmitter & { aborted: boolean; activeRes?: EventEmitter },
  ) => void,
  onAbort?: () => void,
): EventEmitter & { aborted: boolean; activeRes?: EventEmitter; end(): void; abort(): void } {
  const req = Object.assign(new EventEmitter(), {
    aborted: false,
    activeRes: undefined as EventEmitter | undefined,
    end() {
      queueMicrotask(() => {
        req.emit('finish');
        req.emit('close');
        if (onAfterWritableClose) {
          setImmediate(() => {
            if (!req.aborted) {
              onAfterWritableClose(req);
            }
          });
        }
      });
    },
    abort() {
      if (!req.aborted) {
        req.aborted = true;
        onAbort?.();
        req.emit('abort');
        if (req.activeRes) {
          req.activeRes.emit('close');
        }
      }
    },
  });
  return req;
}

describe('systemFetch & Electron Chromium net transport', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    electronNetState.fetch = undefined;
    electronNetState.request = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('routes systemFetch through electron.net.fetch with bypassCustomProtocolHandlers, AbortSignal, Range, and streaming ReadableStream', async () => {
    const controller = new AbortController();
    const globalSpy = vi.spyOn(globalThis, 'fetch');

    const netFetchMock = vi.fn(
      async (
        input: string | Request,
        init?: RequestInit & { bypassCustomProtocolHandlers?: boolean },
      ) => {
        expect(input).toBe(
          'https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf',
        );
        expect(init?.bypassCustomProtocolHandlers).toBe(true);
        expect(init?.redirect).toBe('follow');
        expect(init?.signal).toBe(controller.signal);
        expect(init?.headers).toEqual({ Range: 'bytes=0-15' });
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(Buffer.from('GGUF\x03\x00\x00\x00'));
            ctrl.enqueue(Buffer.from('12345678'));
            ctrl.close();
          },
        });
        return new Response(stream, { status: 206, headers: { 'content-length': '16' } });
      },
    );
    electronNetState.fetch = netFetchMock;

    const res = await systemFetch(
      new URL(
        'https://huggingface.co/h2oai/h2o-lightning-4b-gguf/resolve/main/h2o-lightning-4b-Q4_K_M.gguf',
      ),
      {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: { Range: 'bytes=0-15' },
      },
    );

    expect(netFetchMock).toHaveBeenCalledTimes(1);
    expect(globalSpy).not.toHaveBeenCalled();
    expect(res.status).toBe(206);
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.toString('utf8')).toBe('GGUF\x03\x00\x00\x0012345678');
  });

  it('never swallows electron.net.fetch TLS/network errors into Node globalThis.fetch fallback', async () => {
    const globalSpy = vi.spyOn(globalThis, 'fetch');
    const tlsError = new Error('net::ERR_CERT_AUTHORITY_INVALID');
    electronNetState.fetch = vi.fn(async () => {
      throw tlsError;
    });

    await expect(systemFetch('https://huggingface.co/test')).rejects.toBe(tlsError);
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it('falls back to globalThis.fetch only when electron.net.fetch is absent, and honors explicit override', async () => {
    const globalSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('node-ok', { status: 200 }));
    const res = await systemFetch('https://example.test/file');
    expect(globalSpy).toHaveBeenCalledTimes(1);
    expect(await res.text()).toBe('node-ok');

    const override = vi.fn<typeof fetch>(async () => new Response('override-ok', { status: 200 }));
    expect(resolveSystemFetch(override)).toBe(override);
  });

  it('routes ArtifactStore reranker downloads through electron.net.request with manual 307/302 redirects and transparent gzip header normalization', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sys-fetch-reranker-'));
    tempDirs.push(root);

    const requestedUrls: string[] = [];
    let abortedCount = 0;

    electronNetState.request = vi.fn((options) => {
      expect(options.redirect).toBe('manual');
      expect(options.headers).toEqual({ 'accept-encoding': 'identity' });
      requestedUrls.push(options.url);

      return createElectron44MockRequest(
        (req) => {
          if (options.url.includes('/resolve/') && options.url.endsWith('/config.json')) {
            req.emit(
              'redirect',
              307,
              'GET',
              'https://huggingface.co/api/resolve-cache/models/gte/config.json',
              { location: 'https://huggingface.co/api/resolve-cache/models/gte/config.json' },
            );
            return;
          }
          if (options.url === 'https://huggingface.co/api/resolve-cache/models/gte/config.json') {
            const body = Buffer.from(rerankerFixture['config.json']);
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              // Simulate Chromium transparent decompression where response headers still carry gzip + compressed length
              headers: { 'content-encoding': 'gzip', 'content-length': '20' },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('data', body.subarray(0, 10));
            res.emit('data', body.subarray(10));
            res.emit('end');
            res.emit('close');
            return;
          }
          if (options.url.endsWith('/onnx/model_quantized.onnx')) {
            const body = Buffer.from(rerankerFixture['onnx/model_quantized.onnx']);
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': [String(body.byteLength)] },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('data', body);
            res.emit('end');
            res.emit('close');
          }
        },
        () => {
          abortedCount += 1;
        },
      );
    });

    const writableRoot = path.join(root, 'reranker', 'installed');
    const store = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'reranker', 'package'),
      writableRoot,
      urlGuard: offlinePublicUrlGuard,
    });

    await store.download(RERANK_ARTIFACT_ID);

    expect(store.snapshot).toMatchObject({
      phase: 'downloaded',
      verifiedFiles: 2,
      errorCode: null,
    });
    expect(abortedCount).toBeGreaterThanOrEqual(1); // Redirect hop aborted instead of auto-followed
    expect(requestedUrls).toEqual([
      'https://hf-mirror.com/onnx-community/gte-multilingual-reranker-base/resolve/ee64367e35a2db0da46bb6497e13a18f8bd585cb/config.json',
      'https://huggingface.co/api/resolve-cache/models/gte/config.json',
      'https://hf-mirror.com/onnx-community/gte-multilingual-reranker-base/resolve/ee64367e35a2db0da46bb6497e13a18f8bd585cb/onnx/model_quantized.onnx',
    ]);
    const savedConfig = await readFile(path.join(writableRoot, 'config.json'), 'utf8');
    expect(savedConfig).toBe(rerankerFixture['config.json']);
    expect(createHash('sha256').update(savedConfig).digest('hex')).toBe(
      createHash('sha256').update(rerankerFixture['config.json']).digest('hex'),
    );
  });

  it('rejects insecure HTTP redirects and settles cancellation cleanly on electron.net.request', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sys-fetch-sec-'));
    tempDirs.push(root);

    electronNetState.request = vi.fn(() =>
      createElectron44MockRequest((req) => {
        req.emit('redirect', 302, 'GET', 'http://insecure.example.invalid/payload', {
          location: 'http://insecure.example.invalid/payload',
        });
      }),
    );

    const store = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'writable'),
      urlGuard: offlinePublicUrlGuard,
    });

    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-source-invalid',
    });

    // Non-200 / size-mismatch teardown before pipeline attaches must NOT emit an uncaught error when req.abort() synchronously closes IncomingMessage
    electronNetState.request = vi.fn(() =>
      createElectron44MockRequest((req) => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-length': '99999' },
        });
        req.activeRes = res;
        req.emit('response', res);
      }),
    );

    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-size-mismatch',
    });

    // Cancellation mid-stream physically aborts electron.net.request
    let abortedMidStream = false;
    let enteredStream!: () => void;
    const streamEntered = new Promise<void>((resolve) => {
      enteredStream = resolve;
    });

    electronNetState.request = vi.fn((options) =>
      createElectron44MockRequest(
        (req) => {
          const matchingFile = Object.entries(rerankerFixture).find(([file]) =>
            options.url.endsWith('/' + file),
          );
          const expectedLen = Buffer.byteLength(
            matchingFile ? matchingFile[1] : rerankerFixture['config.json'],
          );
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: {
              'content-length': String(expectedLen),
            },
          });
          req.activeRes = res;
          req.emit('response', res);
          res.emit('data', Buffer.from('{"arch'));
          enteredStream();
        },
        () => {
          abortedMidStream = true;
        },
      ),
    );

    const pending = store.download(RERANK_ARTIFACT_ID);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'artifact-cancelled' });
    await streamEntered;
    await vi.waitFor(() => expect(store.snapshot.operationId).toBeTruthy());
    await store.cancel(store.snapshot.operationId!);
    await rejected;
    expect(abortedMidStream).toBe(true);
    expect(store.snapshot.phase).toBe('cancelled');
  });

  it('routes systemFetch manual redirects and VerifiedArtifactDownloader through electron.net.request without net.fetch manual-redirect errors', async () => {
    const payload = Buffer.from('VERIFIED-BINARY-ARTIFACT-PAYLOAD');
    const expectedSha256 = createHash('sha256').update(payload).digest('hex');
    const seenUrls: string[] = [];
    let abortCalls = 0;

    electronNetState.request = vi.fn((options) => {
      expect(options.redirect).toBe('manual');
      seenUrls.push(options.url);
      return createElectron44MockRequest(
        (req) => {
          if (options.url === 'https://github.com/org/repo/releases/download/v1/tool.bin') {
            req.emit(
              'redirect',
              302,
              'GET',
              'https://objects.githubusercontent.com/assets/tool.bin',
              { location: ['https://objects.githubusercontent.com/assets/tool.bin'] },
            );
            // Even if Electron emits a late cancel error after redirect, it must be ignored cleanly
            req.emit('error', new Error('Redirect was cancelled'));
            return;
          }
          if (options.url === 'https://objects.githubusercontent.com/assets/tool.bin') {
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': [String(payload.byteLength)] },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('data', payload.subarray(0, 12));
            res.emit('data', payload.subarray(12));
            res.emit('end');
            res.emit('close');
          }
        },
        () => {
          abortCalls += 1;
        },
      );
    });

    const downloader = new VerifiedArtifactDownloader({
      allowedDomains: ['github.com'],
      redirectAllowedDomains: ['objects.githubusercontent.com'],
      fetchFn: systemFetch,
      guard: async () => {},
    });

    const result = await downloader.downloadToBuffer({
      url: 'https://github.com/org/repo/releases/download/v1/tool.bin',
      expectedSha256,
    });

    expect(result.bytes.equals(payload)).toBe(true);
    expect(result.sha256).toBe(expectedSha256);
    expect(result.finalUrl).toBe('https://objects.githubusercontent.com/assets/tool.bin');
    expect(seenUrls).toEqual([
      'https://github.com/org/repo/releases/download/v1/tool.bin',
      'https://objects.githubusercontent.com/assets/tool.bin',
    ]);
    expect(abortCalls).toBeGreaterThanOrEqual(1);
  });

  it('registers end before data so synchronously buffered Electron IncomingMessage responses never miss end and never hang', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sys-fetch-sync-flush-'));
    tempDirs.push(root);

    electronNetState.request = vi.fn((options) => {
      const fileEntry = Object.entries(rerankerFixture).find(([file]) =>
        options.url.endsWith('/' + file),
      );
      const body = Buffer.from(fileEntry ? fileEntry[1] : 'BUFFERED-SYNC-BODY');
      return createElectron44MockRequest((req) => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-length': String(body.byteLength) },
        });
        req.activeRes = res;
        // Simulate Electron's real IncomingMessage: attaching the first 'data'
        // listener flushes already-buffered chunks and emits 'end' + 'close' synchronously.
        const originalOn = res.on.bind(res);
        res.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
          const out = originalOn(event, listener);
          if (event === 'data') {
            res.emit('data', body);
            res.emit('end');
            res.emit('close');
          }
          return out;
        }) as typeof res.on;
        req.emit('response', res);
      });
    });

    // 1. Fetch-style consumer (VerifiedArtifactDownloader / H2O)
    const res = await systemFetch('https://huggingface.co/sync-buffered.bin', {
      redirect: 'follow',
    });
    expect(Buffer.from(await res.arrayBuffer()).toString('utf8')).toBe('BUFFERED-SYNC-BODY');

    // 2. ArtifactStore Node-stream consumer (Reranker / Embedding)
    const store = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'writable'),
      urlGuard: offlinePublicUrlGuard,
    });
    await store.download(RERANK_ARTIFACT_ID);
    expect(store.snapshot).toMatchObject({
      phase: 'downloaded',
      verifiedFiles: 2,
      errorCode: null,
    });
  });

  it('ignores Electron 44 ClientRequest Writable finish+close after end(), enforces idle timeout, and surfaces abort/premature response close cleanly', async () => {
    // 1. Silent TCP stall after req.end() emits Writable finish+close -> must hit idle timeout, NOT reject on req.close
    let abortedOnStall = false;
    const stalledFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest(undefined, () => {
            abortedOnStall = true;
          }),
      },
      { idleTimeoutMs: 30 },
    );

    await expect(stalledFetch('https://huggingface.co/stalled.bin')).rejects.toMatchObject({
      message: 'system-fetch-idle-timeout',
      code: 'ETIMEDOUT',
    });
    expect(abortedOnStall).toBe(true);

    // 2. Unexpected native req.abort before response -> fails fast instead of waiting for idle timeout
    const abortedPreResponseFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest((req) => {
            req.emit('abort');
          }),
      },
      { idleTimeoutMs: 5_000 },
    );

    await expect(abortedPreResponseFetch('https://huggingface.co/aborted.bin')).rejects.toThrow(
      'electron-net-request-aborted',
    );

    // 3. Mid-body premature IncomingMessage 'close' without 'end' -> fails stream cleanly
    const prematureResCloseFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest((req) => {
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': '100' },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('data', Buffer.from('partial'));
            res.emit('close');
          }),
      },
      { idleTimeoutMs: 5_000 },
    );

    const partialResp = await prematureResCloseFetch('https://huggingface.co/truncated.bin');
    await expect(partialResp.arrayBuffer()).rejects.toThrow(
      'electron-net-response-closed-prematurely',
    );

    // 4. Mid-body Chromium network error (req.error + res.error + res.close) -> preserves exact net::ERR_*
    const midBodyNetErrorFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest((req) => {
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': '100' },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('data', Buffer.from('partial'));
            const netErr = new Error('net::ERR_CONTENT_LENGTH_MISMATCH');
            req.emit('error', netErr);
            res.emit('error', netErr);
            res.emit('close');
          }),
      },
      { idleTimeoutMs: 5_000 },
    );

    const erroredResp = await midBodyNetErrorFetch('https://huggingface.co/mismatch.bin');
    await expect(erroredResp.arrayBuffer()).rejects.toThrow('net::ERR_CONTENT_LENGTH_MISMATCH');

    // 5. createElectronNetHttpsRequest also survives req.end() -> finish+close and fails fast on req.abort / premature res.close
    const abortedHttpsTransport = createElectronNetHttpsRequest({
      request: () =>
        createElectron44MockRequest((req) => {
          req.emit('abort');
        }),
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        const req = abortedHttpsTransport(new URL('https://huggingface.co/aborted-https.bin'), () =>
          resolve(),
        );
        req.on('error', reject);
      }),
    ).rejects.toThrow('electron-net-request-aborted');

    const prematureHttpsTransport = createElectronNetHttpsRequest({
      request: () =>
        createElectron44MockRequest((req) => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { 'content-length': '100' },
          });
          req.activeRes = res;
          req.emit('response', res);
          res.emit('data', Buffer.from('part'));
          res.emit('close');
        }),
    });
    await expect(
      new Promise<void>((resolve, reject) => {
        const req = prematureHttpsTransport(
          new URL('https://huggingface.co/truncated-https.bin'),
          (res) => {
            res.on('data', () => {});
            res.on('error', reject);
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
      }),
    ).rejects.toThrow('electron-net-response-closed-prematurely');
  });

  it('follows cross-origin redirects safely in follow mode and strips authorization headers across origins', async () => {
    const seenHeaders: Array<{ url: string; auth?: string | string[] }> = [];
    electronNetState.request = vi.fn((options) => {
      seenHeaders.push({ url: options.url, auth: options.headers?.authorization });
      return createElectron44MockRequest((req) => {
        if (options.url === 'https://hf-mirror.com/model.gguf') {
          req.emit('redirect', 307, 'GET', 'https://cdn.example.net/blob/model.gguf', {
            location: 'https://cdn.example.net/blob/model.gguf',
          });
          return;
        }
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-encoding': 'gzip', 'content-length': '5' },
        });
        req.activeRes = res;
        req.emit('response', res);
        res.emit('data', Buffer.from('GGUF-DECODED-PAYLOAD'));
        res.emit('end');
        res.emit('close');
      });
    });

    const response = await systemFetch('https://hf-mirror.com/model.gguf', {
      redirect: 'follow',
      headers: { Authorization: 'Bearer secret-token' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();
    expect(await response.text()).toBe('GGUF-DECODED-PAYLOAD');
    expect(seenHeaders).toEqual([
      { url: 'https://hf-mirror.com/model.gguf', auth: 'Bearer secret-token' },
      { url: 'https://cdn.example.net/blob/model.gguf', auth: undefined },
    ]);
  });

  it('skips malformed or non-Latin1 response headers and settles cleanly if redirect header construction fails', async () => {
    electronNetState.request = vi.fn(() =>
      createElectron44MockRequest((req) => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: {
            'content-disposition': 'attachment; filename="模型权重.gguf"',
            'bad header name': 'ignored',
            'x-valid-header': ['ok', '非Latin1跳过'],
          },
        });
        req.activeRes = res;
        req.emit('response', res);
        res.emit('data', Buffer.from('SAFE-BODY'));
        res.emit('end');
        res.emit('close');
      }),
    );

    const response = await systemFetch('https://hf-mirror.com/non-latin1-header.gguf', {
      redirect: 'follow',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(response.headers.get('x-valid-header')).toBe('ok');
    expect(await response.text()).toBe('SAFE-BODY');

    // If redirectUrl itself fails Headers.set('location', ...) before settled=true, the promise rejects cleanly instead of hanging.
    let abortedOnBadRedirect = false;
    const badRedirectFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest(
            (req) => {
              req.emit('redirect', 302, 'GET', 'https://example.test/中文路径', {});
            },
            () => {
              abortedOnBadRedirect = true;
            },
          ),
      },
      { idleTimeoutMs: 5_000 },
    );

    await expect(
      badRedirectFetch('https://example.test/start', { redirect: 'manual' }),
    ).rejects.toThrow();
    expect(abortedOnBadRedirect).toBe(true);
  });

  it('does not emit uncaught error when electronRes fires same-tick or duplicate error/close before pass error listener attaches', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sys-fetch-same-tick-err-'));
    tempDirs.push(root);

    // 1. Raw createElectronNetHttpsRequest: caller never attaches pass.on('error'),
    // and electronRes synchronously emits error (twice) + close + late data/end in the same tick as response.
    let rawPass: (EventEmitter & { destroyed?: boolean }) | undefined;
    const rawTransport = createElectronNetHttpsRequest({
      request: () =>
        createElectron44MockRequest((req) => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { 'content-length': '16' },
          });
          req.activeRes = res;
          req.emit('response', res);
          res.emit('error', new Error('net::ERR_CONNECTION_RESET'));
          res.emit('error', new Error('net::ERR_DUPLICATE_IGNORED'));
          res.emit('close');
          res.emit('data', Buffer.from('should-be-dropped'));
          res.emit('end');
        }),
    });

    await new Promise<void>((resolve) => {
      rawTransport(new URL('https://huggingface.co/no-error-listener.bin'), (res) => {
        rawPass = res as unknown as EventEmitter & { destroyed?: boolean };
        res.once('close', () => resolve());
      });
    });
    expect(rawPass?.destroyed).toBe(true);

    // 2. ArtifactStore (200 OK): electronRes.on('data') synchronously flushes error + duplicate error + close
    // before `await arrived` resumes to attach `pipeline`'s error listener -> rejects cleanly without uncaught error.
    electronNetState.request = vi.fn((options) => {
      const fileEntry = Object.entries(rerankerFixture).find(([file]) =>
        options.url.endsWith('/' + file),
      );
      const expectedLen = Buffer.byteLength(
        fileEntry ? fileEntry[1] : rerankerFixture['config.json'],
      );
      return createElectron44MockRequest((req) => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-length': String(expectedLen) },
        });
        req.activeRes = res;
        const originalOn = res.on.bind(res);
        res.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
          const out = originalOn(event, listener);
          if (event === 'data') {
            res.emit('data', Buffer.from('{"a'));
            res.emit('error', new Error('net::ERR_CONNECTION_RESET'));
            res.emit('error', new Error('net::ERR_SECOND'));
            res.emit('close');
          }
          return out;
        }) as typeof res.on;
        req.emit('response', res);
      });
    });

    const store = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'writable'),
      urlGuard: offlinePublicUrlGuard,
    });
    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-operation-failed',
      cause: expect.objectContaining({ message: 'net::ERR_CONNECTION_RESET' }),
    });

    // 3. ArtifactStore (non-200): same-tick error + close when ArtifactStore never enters pipeline
    electronNetState.request = vi.fn(() =>
      createElectron44MockRequest((req) => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 503,
          headers: { 'content-length': '0' },
        });
        req.activeRes = res;
        req.emit('response', res);
        res.emit('error', new Error('net::ERR_HTTP2_PROTOCOL_ERROR'));
        res.emit('close');
      }),
    );
    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-http-failed',
    });

    // 4. createElectronNetRequestFetch: duplicate electronRes 'error' events do not throw uncaught error
    const dupErrFetch = createElectronNetRequestFetch(
      {
        request: () =>
          createElectron44MockRequest((req) => {
            const res = Object.assign(new EventEmitter(), {
              statusCode: 200,
              headers: { 'content-length': '100' },
            });
            req.activeRes = res;
            req.emit('response', res);
            res.emit('error', new Error('net::ERR_FIRST'));
            res.emit('error', new Error('net::ERR_SECOND'));
            res.emit('close');
          }),
      },
      { idleTimeoutMs: 5_000 },
    );
    const resp = await dupErrFetch('https://huggingface.co/dup-err.bin');
    await expect(resp.arrayBuffer()).rejects.toThrow('net::ERR_FIRST');
  });

  it('disables idle timeout when idleTimeoutMs is 0 while still honoring manual AbortSignal', async () => {
    vi.useFakeTimers();
    try {
      let abortedCount = 0;
      const req = createElectron44MockRequest(undefined, () => {
        abortedCount += 1;
      });
      const fetchNoTimeout = createElectronNetRequestFetch(
        { request: () => req },
        { idleTimeoutMs: 0 },
      );
      const controller = new AbortController();
      const pending = fetchNoTimeout('https://example.com/slow', { signal: controller.signal });
      const settled = pending.then(
        () => 'resolved',
        (err: unknown) => (err as Error).name,
      );
      await vi.advanceTimersByTimeAsync(600_000);
      expect(abortedCount).toBe(0);
      controller.abort();
      expect(await settled).toBe('AbortError');
      expect(abortedCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
