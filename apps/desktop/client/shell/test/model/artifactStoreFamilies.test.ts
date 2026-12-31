import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ArtifactStore,
  RERANK_ARTIFACT_ID,
  type ArtifactStoreOptions,
} from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';

const offlinePublicUrlGuard = (targetUrl: string, signal?: AbortSignal) =>
  assertPublicHttpUrl(targetUrl, [], async () => ['93.184.216.34'], signal);

const embedding = vi.hoisted(() => ({
  'config.json': 'TEST embedding config',
  'onnx/model.onnx': 'TEST embedding graph',
}));
const reranker = vi.hoisted(() => ({
  'config.json': 'TEST reranker config',
  'onnx/model_quantized.onnx': 'TEST reranker graph',
}));
vi.mock('@closure/storage-engine/model/localEmbedding/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    ARTIFACT_ID: 'TEST-embedding-id',
    MODEL: 'TEST/embedding',
    REVISION: 'TEST-embedding-rev',
    ARTIFACT_FILES: Object.entries(embedding).map(([path, body]) => ({
      path,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  };
});
vi.mock('@closure/pi-runtime-host/model/localReranker/catalog', async () => {
  const { createHash } = await import('node:crypto');
  return {
    GTE_MODEL: 'TEST/reranker',
    GTE_REVISION: 'TEST-reranker-rev',
    GTE_FILES: Object.entries(reranker).map(([path, body]) => ({
      path,
      size: Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    })),
  };
});
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
const roots = new Set<string>();
afterEach(async () => {
  for (const root of roots) {
    if (
      path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith('TEST-artifact-families-')
    )
      throw new Error('TEST root escaped');
    await rm(root, { recursive: true, force: true });
    roots.delete(root);
  }
});
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'TEST-artifact-families-'));
  roots.add(root);
  return root;
}
it('retains the default embedding catalog and confines explicit reranker downloads to their own fixed inventory and identities', async () => {
  const root = await fixture();
  for (const family of ['embedding', 'reranker'] as const) {
    const bodies = family === 'embedding' ? embedding : reranker,
      urls: string[] = [];
    const request: NonNullable<ArtifactStoreOptions['request']> = (url, listener) => {
      urls.push(url.href);
      const name = Object.keys(bodies).find((file) => url.pathname.endsWith('/' + file));
      if (!name) throw new Error('TEST foreign file');
      const body = Buffer.from(bodies[name as keyof typeof bodies]);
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
        stream.end(body);
      });
      return carrier as unknown as ClientRequest;
    };
    const writableRoot = path.join(root, family, 'installed');
    const store = new ArtifactStore({
      ...(family === 'reranker' ? { family } : {}),
      packageRoot: path.join(root, family, 'package'),
      writableRoot,
      request,
      urlGuard: offlinePublicUrlGuard,
    });
    const id = family === 'embedding' ? 'TEST-embedding-id' : RERANK_ARTIFACT_ID;
    await store.inspect();
    expect(store.snapshot.phase).toBe('missing');
    await expect(
      store.download(family === 'embedding' ? RERANK_ARTIFACT_ID : 'TEST-embedding-id'),
    ).rejects.toMatchObject({ code: 'artifact-catalog-invalid' });
    await store.download(id);
    expect(store.snapshot).toMatchObject({
      phase: 'downloaded',
      catalogId: id,
      totalFiles: 2,
      verifiedFiles: 2,
      receivedBytes: Object.values(bodies).reduce((n, s) => n + Buffer.byteLength(s), 0),
    });
    expect(await store.getVerifiedDirectory()).toBe(writableRoot);
    expect(urls).toEqual(
      Object.keys(bodies).map(
        (file) => `https://hf-mirror.com/TEST/${family}/resolve/TEST-${family}-rev/${file}`,
      ),
    );
  }
});
it('uses real per-family verification and rejects retained byte drift before a verified directory can be consumed', async () => {
  const root = await fixture();
  for (const family of ['embedding', 'reranker'] as const) {
    const bodies = family === 'embedding' ? embedding : reranker,
      packageRoot = path.join(root, family, 'package');
    for (const [name, body] of Object.entries(bodies)) {
      const file = path.join(packageRoot, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body);
    }
    const store = new ArtifactStore({
      family,
      packageRoot,
      writableRoot: path.join(root, family, 'writable'),
    });
    await store.inspect();
    await store.verify();
    expect(store.snapshot.phase).toBe('downloaded');
    await writeFile(path.join(packageRoot, 'config.json'), 'changed');
    await expect(store.getVerifiedDirectory()).rejects.toThrow();
    await expect(store.verify()).rejects.toMatchObject({ code: 'artifact-verification-failed' });
    expect(store.snapshot.phase).toBe('failed');
  }
});
