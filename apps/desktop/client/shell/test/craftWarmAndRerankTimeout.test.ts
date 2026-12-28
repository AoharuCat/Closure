import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import * as vectorIntegration from '../main/db/vectorIntegration';
import {
  closeVectorIntegration,
  installVectorIntegration,
  vectorIntegrationAvailable,
} from '../main/db/vectorIntegration';
import {
  runCraftRerankWithTimeout,
  searchCraftDenseWithColdStartBudget,
  vectorIntegrationEmbeddingWarm,
} from '../main/db/craftDenseBudget';
import { searchCraft } from '../main/db/closureCraftRetrieval';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  allowPath(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (vectorIntegrationAvailable()) {
    await closeVectorIntegration();
  }
  closeDb();
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort Windows temp cleanup.
    }
  }
});

describe('Fix Wave #15 — BUG-P1-13 warm dense budget & rerank hard timeout', () => {
  it('enforces warm dense budget when embedding provider is warm instead of hanging indefinitely', async () => {
    const dir = makeTempDir('craft-warm-budget-');
    installVectorIntegration({
      directory: dir,
      selectionRevision: 'rev-warm-1',
      assertCurrent: () => {},
      unload: async () => {},
      resources: {
        runPhysical: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
        seal: () => {},
        drain: async () => {},
      } as never,
      provider: {
        descriptor: {
          recipeId: 'remote-test-recipe',
          mode: 'remote' as const,
          model: 'remote-test',
          revision: '1',
          dimension: 3,
          metric: 'cosine' as const,
          normalized: true,
          maxChars: 512,
        } as never,
        embed: async (context) => ({
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: { id: 'remote-test-recipe' },
          vectors: [[1, 0, 0]],
        }),
      },
    });
    expect(vectorIntegrationEmbeddingWarm()).toBe(true);

    let receivedAbort = false;
    vi.spyOn(vectorIntegration, 'searchWriterVectors').mockImplementation(
      (_q, _k, _ids, _l, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener(
            'abort',
            () => {
              receivedAbort = true;
              resolve([]);
            },
            { once: true },
          );
        }),
    );

    const started = Date.now();
    const res = await searchCraftDenseWithColdStartBudget({
      query: '温态超限回退词法',
      ids: ['doc-1'],
      limit: 5,
      localOnly: false,
      session: new RetrievalQuerySession(),
      captureArchiveSelection: false,
      warmBudgetMs: 60,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(receivedAbort).toBe(true);
    expect(res.dense).toEqual([]);
    expect(res.warmTimedOut).toBe(true);
    expect(res.coldStartDegraded).toBe(false);
  });

  it('runCraftRerankWithTimeout falls back to RRF hits on slow rerank and preserves parent abort', async () => {
    const onTimeout = vi.fn();
    let childAborted = false;
    const started = Date.now();
    const result = await runCraftRerankWithTimeout({
      timeoutMs: 50,
      onTimeout,
      fallback: () => ['rrf-1', 'rrf-2'],
      run: (sig) =>
        new Promise<string[]>((resolve) => {
          sig.addEventListener(
            'abort',
            () => {
              childAborted = true;
              resolve(['never']);
            },
            { once: true },
          );
        }),
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toEqual(['rrf-1', 'rrf-2']);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(childAborted).toBe(true);

    const parent = new AbortController();
    parent.abort(new Error('parent-cancelled'));
    await expect(
      runCraftRerankWithTimeout({
        timeoutMs: 5_000,
        signal: parent.signal,
        fallback: () => ['should-not-return'],
        run: async () => ['nope'],
      }),
    ).rejects.toThrow();
  });

  it('searchCraft preserves all lexical RRF hits when rerank stalls past rerankTimeoutMs', async () => {
    const dbDir = makeTempDir('craft-rerank-timeout-');
    vi.spyOn(os, 'homedir').mockReturnValue(dbDir);
    const db = getDb();
    vi.spyOn(vectorIntegration, 'qualifyWriterEntries').mockImplementation(async (_kind, ids) => [
      ...ids,
    ]);
    const insert = db.prepare(
      `INSERT INTO closure_craft_entry(
        craft_id, craft_type, source_kind, name, body_text, tags, rating_scope, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(
      'bundled:rrf-fallback-1',
      'pacing',
      'bundled',
      '重排超时保底条目一',
      '通过信息差和重排超时保底条目维持章内悬念推进。',
      JSON.stringify(['悬疑']),
      'general',
      Date.now(),
    );
    insert.run(
      'bundled:rrf-fallback-2',
      'pacing',
      'bundled',
      '重排超时保底条目二',
      '第二条重排超时保底条目，确保双候选触发 rerank。',
      JSON.stringify(['悬疑']),
      'general',
      Date.now(),
    );

    let rerankCalled = false;
    let rerankAborted = false;
    const started = Date.now();
    const hits = await searchCraft(
      '重排超时保底条目',
      { k: 5, coldStartDenseBudgetMs: 40, rerankTimeoutMs: 60 },
      {
        resolveRerankModel: () => ({
          keyId: 'k-rerank',
          modelId: 'rerank-test',
          protocol: 'openai-compatible',
          baseUrl: 'http://localhost:0',
          apiKey: 'stub',
          capability: 'rerank',
        }),
        rerank: (_m, _q, _docs, signal) => {
          rerankCalled = true;
          return new Promise<number[]>((resolve) => {
            signal?.addEventListener(
              'abort',
              () => {
                rerankAborted = true;
                resolve([0.1, 0.2]);
              },
              { once: true },
            );
          });
        },
      },
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(rerankCalled).toBe(true);
    expect(rerankAborted).toBe(true);
    expect(hits.some((h) => h.craftId === 'bundled:rrf-fallback-1')).toBe(true);
    expect(hits.some((h) => h.craftId === 'bundled:rrf-fallback-2')).toBe(true);
  });
});
