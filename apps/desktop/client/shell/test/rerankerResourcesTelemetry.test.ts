import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import type { RerankerResourceSnapshot } from '@closure/shared-contracts';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { ArtifactStoreOptions } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { RerankerResources } from '../main/model/rerankerResources';

const tiny = vi.hoisted(() => ({
  'onnx/model_quantized.onnx': 'TEST GTE graph payload for speed telemetry',
  'tokenizer.json': '{"version":"1.0"}',
  'config.json': '{"model_type":"gte"}',
  'tokenizer_config.json': '{}',
  'special_tokens_map.json': '{}',
}));

vi.mock('@closure/pi-runtime-host/model/localReranker/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    GTE_MODEL: 'TEST/gte',
    GTE_REVISION: 'TEST-fixed',
    GTE_FILES: Object.entries(tiny).map(([filePath, body]) => ({
      path: filePath,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  };
});
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

it('forwards verifiedFiles and live speedBytesPerSec during download and clears speed once download settles', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-reranker-telemetry-'));
  roots.push(root);
  const resources = createLocalResources();
  let fakeNow = 20_000;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

  let holdStream: PassThrough | undefined;
  let holdRest: Buffer | undefined;
  const request: NonNullable<ArtifactStoreOptions['request']> = (url, listener) => {
    const file = Object.keys(tiny).find((name) => url.pathname.endsWith('/' + name));
    if (!file) throw new Error('Unexpected file URL: ' + url.href);
    const body = Buffer.from(tiny[file as keyof typeof tiny]);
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
      Object.assign(stream, {
        statusCode: 200,
        headers: { 'content-length': String(body.length) },
      });
      listener(stream as unknown as IncomingMessage);
      if (file === 'onnx/model_quantized.onnx') {
        holdStream = stream;
        holdRest = body.subarray(10);
        fakeNow += 50;
        stream.write(body.subarray(0, 10));
      } else {
        fakeNow += 120;
        stream.end(body);
      }
    });
    return carrier as unknown as ClientRequest;
  };

  const service = new RerankerResources({
    core: {
      sharedLocalResources: resources,
      acquireLocalRerankBackend: vi.fn(),
      inspectLocalRerankRuntime: vi.fn(async () => ({ available: true })),
    },
    packageRoot: path.join(root, 'package'),
    writableRoot: path.join(root, 'writable'),
    offline: false,
    request,
  });

  const observed: RerankerResourceSnapshot[] = [];
  const off = service.subscribe((snap) => observed.push(snap));

  try {
    const downloading = service.command({ action: 'download' });
    await vi.waitFor(() => expect(holdStream).toBeDefined());
    await vi.waitFor(() => expect(service.snapshot.receivedBytes).toBe(10));
    expect(service.snapshot.state).toBe('downloading');
    expect(service.snapshot.speedBytesPerSec).toBeGreaterThan(0);

    fakeNow += 120;
    holdStream!.end(holdRest!);
    const result = await downloading;
    expect(result.ok).toBe(true);
    expect(result.status.state).toBe('ready');
    expect(result.status.verifiedFiles).toBe(Object.keys(tiny).length);
    expect(result.status.speedBytesPerSec).toBeNull();
    expect(
      observed.some((snap) => snap.state === 'downloading' && (snap.speedBytesPerSec ?? 0) > 0),
    ).toBe(true);
  } finally {
    off();
    nowSpy.mockRestore();
    await service.close();
    resources.seal();
    await resources.drain();
  }
});
