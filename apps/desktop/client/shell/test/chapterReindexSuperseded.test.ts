import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema, type ResolvedModel } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

// task2（2026-10-22 channel fix，auditor6）：embed await 真实异步窗口的发布边界再校验回归。
// mirror chapterChunkIndexer.test.ts harness（真 db + 注入 embedBatch——deferred gate 模拟
// 「源/装配在付费 embed 等待期间变更」与「另一轮发布先行落行」两类竞态）。

const fixturePaths = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
let PROJECT_DIR: string;

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => fixturePaths.home };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => fixturePaths.home,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { runSourceUpdateStages } from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  closeVectorIntegration,
  deterministicUnitVector,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

async function clean() {
  activeEmbedHook = undefined;
  await closeVectorIntegration();
  closeDb();
  resetSqliteVecState();
}

let activeEmbedHook: ((texts: readonly string[]) => Promise<number[][]>) | undefined;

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

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

function createFixtureDocument() {
  return projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Superseded', 'novel'),
    episode_outlines: [{ id: 'ep-1', index: 0, title: 'First' }],
    novel: {
      chapters: [
        {
          id: 'ch_001',
          title: 'First',
          sort_order: 0,
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
        },
      ],
    },
  });
}

function retainMissingChapter() {
  const full = path.join(PROJECT_DIR, 'chapters/ch_001.md');
  const original = readFileSync(full);
  renameSync(full, full + '.retained-original');
  expect(readFileSync(full + '.retained-original')).toEqual(original);
}

const V1 = '# v1\n\n第一段正文。\n\n「对白一。」';
const V2 = '# v2\n\n第二版正文（编辑后）。\n\n「对白二。」';
const V3 = '# v3\n\n第三版正文（再次编辑）。\n\n「对白三。」';

function writeChapter(content: string): void {
  const full = path.join(PROJECT_DIR, 'chapters', 'ch_001.md');
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

function contentHashes(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT DISTINCT content_hash FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='ch_001'",
      )
      .all(PID) as Array<{ content_hash: string | null }>
  ).map((r) => r.content_hash ?? '');
}

function rowCount(): number {
  return (
    getDb()
      .prepare(
        "SELECT COUNT(*) AS n FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='ch_001'",
      )
      .get(PID) as { n: number }
  ).n;
}

let PID: string | undefined;

/** deferred embed gate：embedBatch 挂起直到 release()——模拟付费 embed 等待窗口。 */
async function awaitEntered(entered: Promise<void>, pending: Promise<unknown>): Promise<void> {
  await Promise.race([
    entered,
    pending.then((result) => {
      throw new Error(`Indexing settled before embedding ENTERED: ${JSON.stringify(result)}`);
    }),
  ]);
}
function gatedEmbed(beforeEnter?: () => void) {
  let release!: () => void;
  let entered!: () => void;
  const entry = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const embedHook = async (texts: readonly string[]) => {
    beforeEnter?.();
    entered();
    await gate;
    return texts.map((text) => deterministicUnitVector(text, 128));
  };
  return { embedHook, release, entered: entry };
}

describe.skipIf(!sqliteUsable)(
  'chapterReindexSuperseded (auditor6: publication-boundary revalidation)',
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
      activeEmbedHook = undefined;
      fixturePaths.home = mkdtempSync(path.join(tmpdir(), 'chapter-superseded-'));
      mkdirSync(path.join(fixturePaths.home, '.closure', 'data'), { recursive: true });
      PROJECT_DIR = path.join(fixturePaths.home, 'my-project');
      mkdirSync(PROJECT_DIR);
      saveProject(PROJECT_DIR, createFixtureDocument());
      ensureProject({
        name: 'Test',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_DIR),
        path: path.resolve(PROJECT_DIR),
      });
      PID = getProject(path.resolve(PROJECT_DIR))!.projectId;
      getDb();
      installSyntheticVectorOwner(path.join(fixturePaths.home, 'vec-owner'), {
        dimension: 128,
        embed: async (texts) => {
          if (activeEmbedHook) return activeEmbedHook(texts);
          return texts.map((text) => deterministicUnitVector(text, 128));
        },
      });
    });
    afterEach(clean);

    it('embed 等待期章源再编辑 → late 结果按 superseded 丢弃（既有行保持已发布代）', async () => {
      // 初始发布 v1（同步 embed，立即落行）。
      writeChapter(V1);
      const first = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      expect(first.outcome).toBe('written');
      const publishedHash = contentHashes();
      expect(publishedHash).toHaveLength(1);

      // v2 开始重嵌（embed 挂起）；等待窗口内章源被编辑到 v3。
      writeChapter(V2);
      const gate = gatedEmbed();
      activeEmbedHook = gate.embedHook;
      const pending = reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      let late;
      try {
        await awaitEntered(gate.entered, pending);
        writeChapter(V3);
      } finally {
        activeEmbedHook = undefined;
        gate.release();
        late = await pending;
      }
      // v2 的 chunk 组料已过时（现行源是 v3）→ 不得把 v2 当现行发布。
      expect(late.outcome).toBe('superseded');
      expect(late.chunkCount).toBe(0);
      // 既有行保持已发布代（v1 哈希未被动）——无旧 chunk 冒充现行。
      expect(contentHashes()).toEqual(publishedHash);
    });

    it('embed 等待期另一轮发布先行落行 → late 结果 superseded（不覆写新代）', async () => {
      writeChapter(V1);
      const seeded = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      expect(seeded.outcome).toBe('written');
      expect(rowCount()).toBeGreaterThan(0);
      expect(contentHashes()).toHaveLength(1);

      // v2 挂起重嵌；等待窗口内 v3 直接同步完成发布。
      writeChapter(V2);
      const gate = gatedEmbed();
      activeEmbedHook = gate.embedHook;
      const pending = reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      let late;
      let newerHash: string[];
      try {
        await awaitEntered(gate.entered, pending);
        activeEmbedHook = undefined;
        writeChapter(V3);
        const newer = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
        expect(newer.outcome).toBe('written');
        newerHash = contentHashes();
      } finally {
        activeEmbedHook = undefined;
        gate.release();
        late = await pending;
      }
      expect(late.outcome).toBe('superseded');
      // 新代行不被 v2 的迟到结果覆写。
      expect(contentHashes()).toEqual(newerHash);
    });

    it('embed 等待期章源被删除 → missing（行清空，非发布空集）', async () => {
      writeChapter(V1);
      const seeded = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      expect(seeded.outcome).toBe('written');
      expect(rowCount()).toBeGreaterThan(0);
      expect(contentHashes()).toHaveLength(1);
      expect(rowCount()).toBeGreaterThan(0);

      // 先改内容（v2 ≠ 已发布 v1 → 过 hash-skip 进入 embed），等待窗口内章源被删除。
      writeChapter(V2);
      const gate = gatedEmbed();
      activeEmbedHook = gate.embedHook;
      const pending = reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      let deleted;
      try {
        await awaitEntered(gate.entered, pending);
        retainMissingChapter();
      } finally {
        activeEmbedHook = undefined;
        gate.release();
        deleted = await pending;
      }
      expect(deleted.outcome).toBe('missing');
      expect(rowCount()).toBe(0);
    });

    it('等待窗口干净 → 正常 written（边界再校验无误报）', async () => {
      writeChapter(V1);
      const gate = gatedEmbed();
      activeEmbedHook = gate.embedHook;
      const pending = reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      let res;
      try {
        await awaitEntered(gate.entered, pending);
      } finally {
        activeEmbedHook = undefined;
        gate.release();
        res = await pending;
      }
      expect(res.outcome).toBe('written');
      expect(res.chunkCount).toBeGreaterThan(0);
      expect(contentHashes()).toHaveLength(1);
    });

    it('gate-v2 ECH4/AUD3：producer 阶段映射——superseded 如实报 failed（不谎报 rebuilt）', async () => {
      // 初始发布 v1。
      writeChapter(V1);
      const seeded = await reindexChapter(PID!, PROJECT_DIR, 'ch_001');
      expect(seeded.outcome).toBe('written');
      expect(rowCount()).toBeGreaterThan(0);
      expect(contentHashes()).toHaveLength(1);

      // stage run 重嵌 v2；**首次进入 embed 时**（= 源已读、组料完成的确定性时点，非竞态窗口）
      // 把章源改到 v3 → reindex 结果 superseded（本轮零写入）。producer 不得把它报成 'rebuilt'——
      // 如实 outcome 'failed' + detail 载明 superseded 真因（mirror 上方 missing→failed 先例；历史
      // lastResult / 断点续跑守卫不变）。直接在 embed 首调内变更——producer 在 reindex 前有
      // 多个 await（identity/mapping/资格），外置 mutation 会落在 reindex 读源之前。
      writeChapter(V2);
      const gate = gatedEmbed(() => {
        writeChapter(V3);
      });
      activeEmbedHook = gate.embedHook;
      const pending = runSourceUpdateStages(PROJECT_DIR, PID!, {
        episodeIds: ['ep-1'],
        stages: ['index'],
      });
      let results;
      try {
        await awaitEntered(gate.entered, pending);
      } finally {
        activeEmbedHook = undefined;
        gate.release();
        results = await pending;
      }
      const indexResult = results.find((r) => r.stage === 'index');
      expect(indexResult).toBeDefined();
      expect(indexResult!.outcome).not.toBe('rebuilt');
      expect(indexResult!.outcome).toBe('failed');
      expect(String(indexResult!.detail)).toContain('outcome=superseded');
    });
  },
);
