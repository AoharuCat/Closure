import path from 'node:path';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';

// ─────────────────────────────────────────────────────────────────────────────
// 2026-10-22 read-context（backend macro Task4 Q14/ACQ12）：检索消费面的三组防线——
// ① caller abort ≠ 普通 vec 失败（取消 = 失败 ≠ 空：embed/rerank IO 取消必须 rethrow，
//    不得落入已接受的 FTS-only 降级）；② H 章闸 PRE-LIMIT（候选集 WHERE 收窄，含 vec 臂
//    entryFilter 组合——entry_vec 无 chapter_id metadata 列的记录偏离点）；③ 闸集 200
//    上界显式失败（不静默撤闸）。mirror closureRetrieval.test.ts 的 hermetic harness。
// ─────────────────────────────────────────────────────────────────────────────

const fixture = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));

// home 单源 = os.homedir()：与 electron getPath mock 同一 fixture.home——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => fixture.home };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => fixture.home,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called in this suite');
  },
}));
vi.mock('../main/db/vectorIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/vectorIntegration')>();
  const { createSyntheticVectorIntegrationOverrides } = await import(
    './helpers/syntheticRetrievalVectorMock'
  );
  return { ...actual, ...createSyntheticVectorIntegrationOverrides() };
});

import { searchClosure, ALLOWED_CHAPTER_IDS_MAX } from '../main/db/closureRetrieval';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { rerankCandidates } from '../main/db/closureRerank';
import { EMBED_DIM, floatArrayToBuffer } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import {
  ensureLegacyVecTables,
  setSyntheticQueryEmbedder,
} from './helpers/syntheticRetrievalVectorMock';

// better-sqlite3 ABI gate（mirror closureRetrieval.test.ts）。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  setSyntheticQueryEmbedder(null);
  closeDb();
  resetSqliteVecState();
  fixture.home = mkdtempSync(path.join(process.env.TEMP!, 'retrieval-cancel-retained-'));
  mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
  ensureLegacyVecTables(getDb());
}

function stubModel(): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'text-embedding-3-test',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

function vecSlot(slot: number): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}
const VEC_C = vecSlot(2);

function seedCard(entryId: string, projectId: string, body: string) {
  getDb()
    .prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility)
       VALUES (?, ?, 'character', 'setting_card', ?, ?, 'known')`,
    )
    .run(entryId, projectId, entryId, body);
}

function seedChunk(
  projectId: string,
  chapterId: string,
  chunkIndex: number,
  body: string,
  indexText: string,
  vec: number[] | null,
) {
  const db = getDb();
  const entryId = `${projectId}:${chapterId}#c${chunkIndex}`;
  db.prepare(
    `INSERT INTO closure_entry
       (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
        chapter_id, chapter_index, char_start, char_end, para_start, para_end, index_text)
     VALUES (?,?,?,?,?,?,?,NULL,?,?,?,?,?,?,?)`,
  ).run(
    entryId,
    projectId,
    'chapter',
    'chapter',
    chapterId,
    body,
    'known',
    chapterId,
    0,
    0,
    100,
    0,
    4,
    indexText,
  );
  if (!vec || !isSqliteVecAvailable()) return;
  // mirror reference seedChunk vec shape：vector_id = entryId（chunk 行不带 #kind 后缀）。
  db.prepare(
    `INSERT INTO entry_vec (vector_id, project_id, entry_id, entry_type, source_kind, vector_kind, status, visibility, embedding)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    entryId,
    projectId,
    entryId,
    'chapter',
    'chapter',
    'chunk',
    '',
    'known',
    floatArrayToBuffer(vec),
  );
}

// ── 取消语义（取消 = 失败 ≠ 空）——纯 DI 面 + 真实 SQL 容器 ──
describe.skipIf(!sqliteUsable)('searchClosure caller-abort 语义（2026-10-22）', () => {
  beforeEach(clean);
  afterAll(() => {
    closeDb();
    resetSqliteVecState();
  });

  it('pre-aborted search reports the actual reason without dispatching model IO', async () => {
    const ac = new AbortController();
    const reason = new Error('pre-aborted-search');
    ac.abort(reason);
    const resolveModel = vi.fn(() => stubModel());
    const embed = vi.fn(async () => VEC_C);
    const rerank = vi.fn(async () => [1]);
    await expect(
      searchClosure(
        'ret-preabort',
        'texas',
        { signal: ac.signal },
        { resolveModel, embed, rerank },
      ),
    ).rejects.toBe(reason);
    expect(resolveModel).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
  });

  it('cancels an actual dispatched embedding and preserves its actual reason', async () => {
    seedCard('card-1', 'ret-inflight', 'texas ranger');
    expect(isSqliteVecAvailable()).toBe(true);
    const ac = new AbortController();
    const reason = new Error('inflight-embedding-abort');
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const embed = vi.fn(
      (_model: ResolvedModel, _text: string, signal?: AbortSignal) =>
        new Promise<number[]>((_resolve, reject) => {
          expect(signal).toBe(ac.signal);
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          dispatched();
        }),
    );
    setSyntheticQueryEmbedder((text, signal) => embed(stubModel(), text, signal));
    const pending = searchClosure(
      'ret-inflight',
      'texas',
      { signal: ac.signal },
      { resolveModel: () => stubModel(), embed },
    );
    const rejected = expect(pending).rejects.toBe(reason);
    await started;
    ac.abort(reason);
    await rejected;
    expect(embed).toHaveBeenCalledOnce();
  });

  it('does not retry SQL or rerank when final source authority is revoked', async () => {
    seedChunk('ret-final', 'ch-a', 0, 'texas evidence A', 'texas evidence A', VEC_C);
    seedChunk('ret-final', 'ch-b', 0, 'texas evidence B', 'texas evidence B', VEC_C);
    expect(isSqliteVecAvailable()).toBe(true);
    let validations = 0;
    const reason = new Error('source-authority-revoked');
    const rerank = vi.fn(async () => [1, 0]);
    setSyntheticQueryEmbedder(async () => VEC_C);
    await expect(
      searchClosure(
        'ret-final',
        'texas',
        {
          revalidate: async () => {
            if (++validations === 5) throw reason;
          },
        },
        {
          resolveModel: () => stubModel(),
          embed: async () => VEC_C,
          resolveRerankModel: () => ({ ...stubModel(), capability: 'rerank' }),
          rerank,
        },
      ),
    ).rejects.toBe(reason);
    expect(validations).toBe(5);
    expect(rerank).toHaveBeenCalledOnce();
  });

  it('does not invoke a second rerank or SQL fallback after a normal rerank endpoint failure', async () => {
    seedChunk('ret-rerank-failed', 'ch-a', 0, 'texas evidence A', 'texas evidence A', VEC_C);
    seedChunk('ret-rerank-failed', 'ch-b', 0, 'texas evidence B', 'texas evidence B', VEC_C);
    expect(isSqliteVecAvailable()).toBe(true);
    const session = new RetrievalQuerySession();
    const rerank = vi.fn(async () => {
      throw new Error('endpoint-failed');
    });
    setSyntheticQueryEmbedder(async () => VEC_C);
    const hits = await searchClosure(
      'ret-rerank-failed',
      'texas',
      { querySession: session },
      {
        resolveModel: () => stubModel(),
        embed: async () => VEC_C,
        resolveRerankModel: () => ({ ...stubModel(), capability: 'rerank' }),
        rerank,
      },
    );
    expect(hits).toHaveLength(2);
    expect(rerank).toHaveBeenCalledOnce();
    expect(session.diagnostics.fallbacks).not.toContain('vector-query-failed:fts-only');
    expect(session.diagnostics.rerank).toEqual(['called', 'endpoint-failed']);
  });

  it('retains a real vector SQL failure to FTS-only degradation', async () => {
    seedCard('card-fts', 'ret-sql-fallback', 'texas ranger');
    expect(isSqliteVecAvailable()).toBe(true);
    const session = new RetrievalQuerySession();
    setSyntheticQueryEmbedder(async () => {
      getDb().exec('DROP TABLE entry_vec');
      return VEC_C;
    });
    const hits = await searchClosure(
      'ret-sql-fallback',
      'texas',
      { querySession: session },
      {
        resolveModel: () => stubModel(),
        embed: async () => {
          getDb().exec('DROP TABLE entry_vec');
          return VEC_C;
        },
        resolveRerankModel: () => null,
      },
    );
    expect(hits.map((hit) => hit.entryId)).toEqual(['card-fts']);
    expect(session.diagnostics.fallbacks).toContain('vector-query-failed:fts-only');
  });

  it('无 caller signal 的普通 embed 失败 → 已接受的 FTS-only 降级保持（回归锚）', async () => {
    const pid = 'ret-degrade';
    seedCard('card-1', pid, 'texas ranger card');
    seedCard('card-2', pid, 'oregon trail card');
    setSyntheticQueryEmbedder(async () => {
      throw new Error('vec endpoint down (no caller signal)');
    });
    const hits = await searchClosure(
      pid,
      'texas',
      { k: 10 },
      {
        resolveModel: () => stubModel(),
        embed: async () => {
          throw new Error('vec endpoint down (no caller signal)');
        },
      },
    );
    expect(hits.map((h) => h.entryId)).toEqual(['card-1']);
    expect(hits[0].ftsRank).toBeDefined();
  });
});

describe('rerankCandidates caller-abort 语义（2026-10-22）', () => {
  it('pre-aborted rerank reports the actual reason without model or endpoint dispatch', async () => {
    const ac = new AbortController();
    const reason = new Error('pre-aborted-rerank');
    ac.abort(reason);
    const resolveModel = vi.fn(() => ({ ...stubModel(), capability: 'rerank' as const }));
    const rerank = vi.fn(async () => [1, 0]);
    await expect(
      rerankCandidates('q', [{ bodyText: 'a' }, { bodyText: 'b' }], 1, {
        signal: ac.signal,
        resolveModel,
        rerank,
      }),
    ).rejects.toBe(reason);
    expect(resolveModel).not.toHaveBeenCalled();
    expect(rerank).not.toHaveBeenCalled();
  });

  it('cancels during a dispatched rerank without degrading the canceled result', async () => {
    const ac = new AbortController();
    const reason = new Error('inflight-rerank-abort');
    let dispatched!: () => void;
    const started = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const rerank = vi.fn(
      (_model: ResolvedModel, _query: string, _docs: string[], signal?: AbortSignal) =>
        new Promise<number[]>((_resolve, reject) => {
          expect(signal).toBeDefined();
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
          dispatched();
        }),
    );
    const pending = rerankCandidates('q', [{ bodyText: 'a' }, { bodyText: 'b' }], 1, {
      signal: ac.signal,
      resolveModel: () => ({ ...stubModel(), capability: 'rerank' }),
      rerank,
    });
    const rejected = expect(pending).rejects.toBe(reason);
    await started;
    ac.abort(reason);
    await rejected;
    expect(rerank).toHaveBeenCalledOnce();
  });

  it('无 signal 的普通 rerank 失败 → 降级原序（已接受行为回归锚）', async () => {
    const out = await rerankCandidates(
      'q',
      [
        { bodyText: 'a', id: 'A' },
        { bodyText: 'b', id: 'B' },
      ],
      10,
      {
        resolveModel: () => ({
          keyId: 'k',
          modelId: 'reranker-stub',
          protocol: 'openai-compatible',
          baseUrl: 'http://localhost:0',
          apiKey: 'stub',
          capability: 'rerank',
        }),
        rerank: async () => {
          throw new Error('rerank endpoint down');
        },
      },
    );
    expect(out.map((h) => (h as { id: string }).id)).toEqual(['A', 'B']);
  });
});

// ── H 章闸 PRE-LIMIT + 200 上界 ──
describe.skipIf(!sqliteUsable)('searchClosure allowedChapterIds 章闸（2026-10-22）', () => {
  beforeEach(clean);
  afterAll(() => {
    closeDb();
    resetSqliteVecState();
  });

  function seedGatedProject(pid: string) {
    mkdirSync(path.join(fixture.home, '.closure', 'data'), { recursive: true });
    seedChunk(pid, 'ch-0', 0, 'texas prologue', 'texas prologue', VEC_C);
    seedChunk(pid, 'ch-5', 0, 'texas later chapter', 'texas later chapter', VEC_C);
    seedCard(`${pid}:card-1`, pid, 'texas ranger card');
  }

  it('FTS 臂：闸前收窄——ch-0 合格命中，ch-5 不合格被 WHERE 排除，卡类非章源不受闸', async () => {
    const pid = 'ret-gate-fts';
    seedGatedProject(pid);
    const hits = await searchClosure(
      pid,
      'texas',
      { k: 10, allowedChapterIds: ['ch-0'] },
      {
        resolveModel: () => null,
      },
    );
    const ids = hits.map((h) => h.entryId).sort();
    expect(ids).toEqual([`${pid}:card-1`, `${pid}:ch-0#c0`]);
  });

  it('空合格集 → 仅非章源（零章合格不 = 拒收一切；卡类照常可检）', async () => {
    const pid = 'ret-gate-empty';
    seedGatedProject(pid);
    const hits = await searchClosure(
      pid,
      'texas',
      { k: 10, allowedChapterIds: [] },
      {
        resolveModel: () => null,
      },
    );
    expect(hits.map((h) => h.entryId)).toEqual([`${pid}:card-1`]);
  });

  it('vec 臂：闸同样收窄 KNN 候选（entryFilter 组合——entry_vec 无 chapter_id metadata 列的偏离点）', async () => {
    const pid = 'ret-gate-vec';
    seedGatedProject(pid);
    setSyntheticQueryEmbedder(async () => VEC_C);
    // '*' → FTS 臂 sanitize 为 null → 纯 vec 路径；embed 到 VEC_C → 两 chunk 均近邻。
    const hits = await searchClosure(
      pid,
      '*',
      { k: 10, allowedChapterIds: ['ch-0'] },
      {
        resolveModel: () => stubModel(),
        embed: async () => VEC_C,
      },
    );
    const ids = hits.map((h) => h.entryId).sort();
    expect(ids).toEqual([`${pid}:ch-0#c0`]);
  });

  it('合格章集超 200 上界 → 显式拒绝（distinct error，不静默撤闸）', async () => {
    const pid = 'ret-gate-bound';
    const tooMany = Array.from({ length: ALLOWED_CHAPTER_IDS_MAX + 1 }, (_, i) => `ch-${i}`);
    await expect(
      searchClosure(
        pid,
        'texas',
        { k: 10, allowedChapterIds: tooMany },
        { resolveModel: () => null },
      ),
    ).rejects.toThrow(
      `closure-retrieval:allowed-chapter-ids-over-bound:${ALLOWED_CHAPTER_IDS_MAX + 1}>${ALLOWED_CHAPTER_IDS_MAX}`,
    );
  });
});
