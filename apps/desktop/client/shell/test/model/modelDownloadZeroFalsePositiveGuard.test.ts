import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dnsLookupMock, electronNetState } = vi.hoisted(() => ({
  dnsLookupMock: vi.fn(),
  electronNetState: {
    request: undefined as
      | ((options: {
          method?: string;
          url: string;
          redirect?: 'follow' | 'error' | 'manual';
          headers?: Record<string, string | string[]>;
        }) => EventEmitter & { end(): void; abort(): void })
      | undefined,
  },
}));

vi.mock('node:dns/promises', () => ({
  lookup: dnsLookupMock,
}));

vi.mock('electron', () => ({
  net: {
    get request() {
      return electronNetState.request;
    },
  },
}));

const embeddingFixture = vi.hoisted(() => ({
  'config.json': '{"model_type":"gemma3_text","hidden_size":768}',
  'onnx/model_quantized.onnx': 'ONNX-EMBEDDING-FIXTURE-BYTES',
}));

const rerankerFixture = vi.hoisted(() => ({
  'config.json': '{"architectures":["NewForSequenceClassification"]}',
}));

vi.mock('@closure/storage-engine/model/localEmbedding/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    MODEL: 'onnx-community/embeddinggemma-2-ONNX',
    REVISION: 'daa72c51243991dfcaf9f9137d2c573d8f7790c0',
    ARTIFACT_ID: 'test-embedding-id',
    ARTIFACT_FILES: Object.entries(embeddingFixture).map(([filePath, content]) => ({
      path: filePath,
      size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })),
  };
});

vi.mock('@closure/pi-runtime-host/model/localReranker/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    GTE_MODEL: 'onnx-community/gte-multilingual-reranker-base',
    GTE_REVISION: 'ee64367e35a2db0da46bb6497e13a18f8bd585cb',
    GTE_FILES: Object.entries(rerankerFixture).map(([filePath, content]) => ({
      path: filePath,
      size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    })),
  };
});

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import {
  ARTIFACT_STORE_ALLOWED_DOMAINS,
  ArtifactStore,
  RERANK_ARTIFACT_ID,
  assertAllowedArtifactStoreHopUrl,
} from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { assertAllowedH2oDownloadHop } from '@closure/pi-runtime-host/model/localLlama/h2oRangeDownload';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';

function createMockElectronRequest(
  onReady: (req: EventEmitter & { aborted: boolean; activeRes?: EventEmitter }) => void,
): EventEmitter & { aborted: boolean; activeRes?: EventEmitter; end(): void; abort(): void } {
  const req = Object.assign(new EventEmitter(), {
    aborted: false,
    activeRes: undefined as EventEmitter | undefined,
    end() {
      queueMicrotask(() => {
        req.emit('finish');
        req.emit('close');
        setImmediate(() => {
          if (!req.aborted) onReady(req);
        });
      });
    },
    abort() {
      if (!req.aborted) {
        req.aborted = true;
        req.emit('abort');
        req.activeRes?.emit('close');
      }
    },
  });
  return req;
}

describe('Zero-false-positive hardcoded model download guards (Embedding / Reranker / H2O)', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    dnsLookupMock.mockReset();
    electronNetState.request = undefined;
  });

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('allows official HF / hf-mirror / hf.co hops without OS DNS preflight even when local DNS returns 127.0.0.1 or Fake-IP', async () => {
    expect(ARTIFACT_STORE_ALLOWED_DOMAINS).toContain('hf.co');
    dnsLookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);

    const validUrls = [
      'https://hf-mirror.com/onnx-community/embeddinggemma-2-ONNX/resolve/rev/config.json',
      'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/rev/config.json',
      'https://cdn-lfs.hf.co/repos/blob/weights.onnx',
      'https://cas-bridge.xethub.hf.co/xet-bridge-us/chunk',
      'https://cdn-lfs-us-1.huggingface.co/repos/blob/weights.gguf',
    ];
    const signal = new AbortController().signal;

    for (const url of validUrls) {
      await expect(assertAllowedArtifactStoreHopUrl(url, { signal })).resolves.toBeInstanceOf(URL);
      await expect(
        assertAllowedH2oDownloadHop(url, 0, {
          hasCustomFetch: false,
          allowTestInitial: false,
          signal,
        }),
      ).resolves.toBe(url);
    }

    // Hardcoded model hop guards and general protocol guard MUST NOT invoke OS DNS lookup.
    expect(dnsLookupMock).not.toHaveBeenCalled();
    await expect(
      assertPublicHttpUrl('https://huggingface.co/any-general-url'),
    ).resolves.toBeUndefined();
    await expect(assertPublicHttpUrl('file:///C:/Windows/win.ini')).rejects.toMatchObject({
      name: 'SsrfBlockedError',
      blockReason: 'scheme',
    });
    expect(dnsLookupMock).not.toHaveBeenCalled();
  });

  it('still blocks non-HTTPS, credentials, fragments, and untrusted domains (incl. IPs/local hosts) on both ArtifactStore and H2O', async () => {
    const signal = new AbortController().signal;

    const blockedArtifactUrls = [
      'http://huggingface.co/a/b',
      'file:///C:/Windows/win.ini',
      'data:text/plain,hello',
      'https://user:pass@huggingface.co/a/b',
      'https://huggingface.co/a/b#frag',
      'https://127.0.0.1/model.onnx',
      'https://[::1]/model.onnx',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/model.onnx',
      'https://8.8.8.8/model.onnx',
      'https://localhost/model.onnx',
      'https://sub.localhost/model.onnx',
      'https://nas.local/model.onnx',
      'https://host.localdomain/model.onnx',
      'https://svc.internal/model.onnx',
      'https://router.lan/model.onnx',
      'https://box.home/model.onnx',
      'https://box.home.arpa/model.onnx',
      'https://evil.example.com/model.onnx',
      'https://huggingface.co.evil.com/model.onnx',
    ];
    for (const url of blockedArtifactUrls) {
      await expect(assertAllowedArtifactStoreHopUrl(url, { signal })).rejects.toMatchObject({
        code: 'artifact-source-invalid',
      });
    }

    const blockedH2oCases: Array<[string, string]> = [
      ['http://huggingface.co/a.gguf', 'local-llama:download-url-https-required'],
      ['https://user:pass@huggingface.co/a.gguf', 'local-llama:invalid-download-url'],
      ['https://huggingface.co/a.gguf#frag', 'local-llama:invalid-download-url'],
      ['https://127.0.0.1/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://[::1]/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://169.254.169.254/latest/meta-data/', 'local-llama:download-url-untrusted-domain'],
      ['https://8.8.8.8/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://localhost/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://sub.localhost/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://nas.local/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://host.localdomain/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://svc.internal/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://router.lan/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://box.home/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://box.home.arpa/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://evil.example.com/a.gguf', 'local-llama:download-url-untrusted-domain'],
      ['https://hf.co.evil.com/a.gguf', 'local-llama:download-url-untrusted-domain'],
    ];
    for (const [url, expectedMessage] of blockedH2oCases) {
      await expect(
        assertAllowedH2oDownloadHop(url, 0, {
          hasCustomFetch: false,
          allowTestInitial: false,
          signal,
        }),
      ).rejects.toThrow(expectedMessage);
    }

    // Explicit test urlGuard override is still honored on both downloaders.
    const customGuard = vi.fn(async () => {
      throw new Error('custom-guard-rejected');
    });
    await expect(
      assertAllowedArtifactStoreHopUrl('https://huggingface.co/model.onnx', {
        urlGuard: customGuard,
        signal,
      }),
    ).rejects.toMatchObject({ code: 'artifact-source-invalid' });
    await expect(
      assertAllowedH2oDownloadHop('https://huggingface.co/model.gguf', 0, {
        hasCustomFetch: false,
        allowTestInitial: false,
        urlGuard: customGuard,
        signal,
      }),
    ).rejects.toThrow('custom-guard-rejected');
    expect(customGuard).toHaveBeenCalledTimes(2);
  });

  it('downloads EmbeddingGemma 2 across hf-mirror -> 308 -> huggingface.co -> 302 -> cdn-lfs.hf.co via electron.net.request without urlGuard when local DNS returns 127.0.0.1', async () => {
    dnsLookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const root = await mkdtemp(path.join(tmpdir(), 'closure-dl-zero-fp-'));
    tempDirs.push(root);

    const requestedUrls: string[] = [];
    electronNetState.request = vi.fn((options) => {
      requestedUrls.push(options.url);
      return createMockElectronRequest((req) => {
        if (options.url.startsWith('https://hf-mirror.com/')) {
          const next = options.url.replace('https://hf-mirror.com/', 'https://huggingface.co/');
          req.emit('redirect', 308, 'GET', next, { location: next });
          return;
        }
        if (
          options.url.startsWith('https://huggingface.co/') &&
          options.url.endsWith('/config.json')
        ) {
          const next = 'https://cdn-lfs.hf.co/repos/embeddinggemma/config.json';
          req.emit('redirect', 302, 'GET', next, { location: next });
          return;
        }
        const bodyText = options.url.endsWith('/config.json')
          ? embeddingFixture['config.json']
          : embeddingFixture['onnx/model_quantized.onnx'];
        const buf = Buffer.from(bodyText, 'utf8');
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-length': String(buf.byteLength) },
        });
        req.activeRes = res;
        req.emit('response', res);
        res.emit('data', buf);
        res.emit('end');
        res.emit('close');
      });
    });

    const writableRoot = path.join(root, 'embedding-installed');
    const store = new ArtifactStore({
      family: 'embedding',
      packageRoot: path.join(root, 'embedding-package'),
      writableRoot,
    });

    await store.download('test-embedding-id');

    expect(store.snapshot).toMatchObject({
      phase: 'downloaded',
      verifiedFiles: 2,
      errorCode: null,
    });
    expect(dnsLookupMock).not.toHaveBeenCalled();
    expect(requestedUrls).toEqual([
      'https://hf-mirror.com/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/config.json',
      'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/config.json',
      'https://cdn-lfs.hf.co/repos/embeddinggemma/config.json',
      'https://hf-mirror.com/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx',
      'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/onnx/model_quantized.onnx',
    ]);
    expect(await readFile(path.join(writableRoot, 'config.json'), 'utf8')).toBe(
      embeddingFixture['config.json'],
    );
  });

  it('maps real TLS/network errors and timeouts in receiveViaProductionFetch to artifact-http-failed / artifact-timeout (never artifact-source-invalid)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'closure-dl-err-map-'));
    tempDirs.push(root);

    // 1. TLS certificate authority error -> artifact-http-failed with real Chromium error preserved as cause
    electronNetState.request = vi.fn(() =>
      createMockElectronRequest((req) => {
        req.emit('error', new Error('net::ERR_CERT_AUTHORITY_INVALID'));
      }),
    );

    const store = new ArtifactStore({
      family: 'reranker',
      packageRoot: path.join(root, 'pkg'),
      writableRoot: path.join(root, 'writable'),
      mirrors: ['https://huggingface.co'],
    });

    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-http-failed',
      cause: expect.objectContaining({ message: 'net::ERR_CERT_AUTHORITY_INVALID' }),
    });
    expect(store.snapshot.errorCode).toBe('artifact-http-failed');

    // 2. Connection timeout error -> artifact-timeout
    electronNetState.request = vi.fn(() =>
      createMockElectronRequest((req) => {
        req.emit('error', new Error('net::ERR_TIMED_OUT'));
      }),
    );

    await expect(store.download(RERANK_ARTIFACT_ID)).rejects.toMatchObject({
      code: 'artifact-timeout',
      cause: expect.objectContaining({ message: 'net::ERR_TIMED_OUT' }),
    });
    expect(store.snapshot.errorCode).toBe('artifact-timeout');
  });
});
