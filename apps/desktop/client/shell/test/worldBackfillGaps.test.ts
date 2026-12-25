/**
 * task2 source lifecycle（S6/ACS5，2026-10-21）：durable world-generation 缺口选择测试（真 db）。
 *
 * 覆盖（F3「durable source+recipe+axis completion facts，非位置游标」）：
 *   - 混合账判定：complete（published+basis current）/ source-changed（章文件改稿）/ unproved-
 *     basis（legacy 无 basis 代——显式缺口恢复行动项，root 2026-10-21 producer-proof）/ never-
 *     extracted（从未发布）四类各自归位。
 *   - attempt-failed：published gen1 current 之后 latest 尝试 failed → pending retry 缺口。
 *   - 有界 batch：limit 截断取 episode index 升序前 N 个缺口。
 *   - 重启/续跑（ACS5 45 章三批语义的浓缩版）：补完缺口 → 再计划不再入选（不重复调用）；
 *     失败章仍入选（只补缺口）。
 *   - readEpisodeProse：映射命中 / 未知 episode / 章文件缺失三态。
 *
 * mirror worldGenerationPublication.test.ts：TEST_HOME + os.homedir mock + electron mock +
 * modelGatewayIpc mock + better-sqlite3 ABI gate。project.yaml 由真 local-bff 生产。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type {
  SourceRef,
  WorldGenerationAxisOutcomes,
  WorldGenerationWrite,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-world-backfill-gaps',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
  },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  latestPublishedWorldGeneration,
  latestWorldGeneration,
  publishWorldGeneration,
  recordWorldGenerationAttempt,
} from '../main/db/worldStateRepository';
import {
  planWorldBackfillGaps,
  readEpisodeProse,
  WORLD_BACKFILL_DEFAULT_BATCH,
} from '../main/db/worldStateBackfill';
import { rmBestEffort } from './rmBestEffort';

// better-sqlite3 ABI gate（mirror worldGenerationPublication.test.ts）：plain-Node vitest 下 skip。
let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function clean() {
  closeDb();
  rmBestEffort(TEST_HOME);
}

function sha(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** ep-N ↔ chapter 00N（N=1..5）：episode index N-1 ↔ chapters sort_order N-1 密集对应。 */
const EPISODE_IDS = ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'] as const;
const CHAPTER_IDS = ['001', '002', '003', '004', '005'] as const;

function writeChapter(chapterId: string, content: string): void {
  const full = path.join(PROJECT_A, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

function makeWrite(episodeId: string, storyTime: number, hp: number): WorldGenerationWrite {
  return {
    slice: { id: `${episodeId}:${storyTime}`, storyTime, title: `t${storyTime}`, episodeId },
    patches: [
      { subjectId: 'character:shen-yan', path: '/hp', op: 'replace', value: hp, axis: 'physical' },
    ],
    subjects: [
      { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: storyTime },
    ],
  };
}

function succeededAxes(): WorldGenerationAxisOutcomes {
  return {
    physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  };
}

describe.skipIf(!sqliteUsable)('planWorldBackfillGaps (S6 durable gap selection, real db)', () => {
  let registryA = '';
  let workA: { namespace: 'project'; workId: string; registryId: string };

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(PROJECT_A, { recursive: true });
    const doc = createEmptyProjectDocument('GapA', 'novel');
    saveProject(PROJECT_A, doc);
    ensureProject({
      name: 'GapA',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_A),
      path: path.resolve(PROJECT_A),
    });
    const reg = getProject(path.resolve(PROJECT_A));
    expect(reg).toBeDefined();
    registryA = reg!.projectId;
    workA = { namespace: 'project', workId: doc.meta.id, registryId: registryA };
    getDb();
  });
  afterAll(clean);

  beforeEach(() => {
    for (const table of [
      'closure_world_patch',
      'closure_world_slice',
      'closure_world_subject',
      'closure_world_checkpoint',
      'closure_chapter_summary',
      'closure_world_generation',
    ]) {
      getDb().exec(`DELETE FROM ${table}`);
    }
    rmSync(path.join(PROJECT_A, 'chapters'), { recursive: true, force: true });

    // outlines + chapters 登记（真 local-bff saveProject；zod defaults 填充）。
    const doc = loadProject(PROJECT_A);
    expect(doc).not.toBeNull();
    (doc as { episode_outlines?: unknown }).episode_outlines = EPISODE_IDS.map((id, i) => ({
      id,
      index: i,
      title: `第${i + 1}集`,
    }));
    (doc as { novel?: unknown }).novel = {
      chapters: CHAPTER_IDS.map((id, i) => ({ id, title: `第${i + 1}章`, sort_order: i })),
    };
    saveProject(PROJECT_A, doc!);
    for (const chapterId of CHAPTER_IDS) {
      writeChapter(chapterId, `# ${chapterId}\n原文。`);
    }
  });

  /** chapter-file 基准 ref（提取时章 sha——publish 时 current 的基准）。 */
  function chapterRef(chapterId: string, content: string): SourceRef {
    return {
      work: workA,
      domain: 'chapter-file',
      sourceId: chapterId,
      clock: 'chapter-file-sha',
      revision: sha(content),
    };
  }

  const ORIG = (chapterId: string) => `# ${chapterId}\n原文。`;

  it('an unavailable work identity remains unverified rather than silently current or an actionable source gap', async () => {
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('001', ORIG('001'))] },
    });
    const original = path.resolve(PROJECT_A);
    const detached = `${original}-detached-registration`;
    getDb()
      .prepare('UPDATE projects SET local_fingerprint = ? WHERE project_id = ?')
      .run(detached, registryA);
    try {
      expect(getProject(original)).toBeUndefined();
      const plan = await planWorldBackfillGaps(registryA, PROJECT_A);
      expect(plan.completeCount).toBe(0);
      expect(plan.unverifiedCount).toBe(1);
      expect(plan.gaps.some((gap) => gap.episodeId === 'ep-1')).toBe(false);
    } finally {
      getDb()
        .prepare('UPDATE projects SET local_fingerprint = ? WHERE project_id = ?')
        .run(original, registryA);
    }
    expect((await planWorldBackfillGaps(registryA, PROJECT_A)).completeCount).toBe(1);
  });

  it('混合账判定：complete / source-changed / unproved-basis(legacy 无 basis) / never-extracted 各归位', async () => {
    // ep-1：published + basis current → complete。
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('001', ORIG('001'))] },
    });
    // ep-2：published 后改稿（章字节变）→ source-changed 缺口。
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('002', ORIG('002'))] },
    });
    writeChapter('002', '# 002\n改稿后的正文。');
    // ep-3：legacy 代（无 basis）→ unproved-basis 缺口（producer-proof：显式用户缺口恢复的
    // 行动项 + truthful reason——不再诚实挂起为「非缺口」；计划只列出，不自动重放）。
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes());
    // ep-4 / ep-5：从未发布 → never-extracted。

    const plan = await planWorldBackfillGaps(registryA, PROJECT_A);
    expect(plan.scannedEpisodes).toBe(5);
    expect(plan.completeCount).toBe(1);
    expect(plan.unverifiedCount).toBe(0); // 资格不可判（身份失败）才挂起；legacy 未证明代入 gaps
    expect(plan.limit).toBe(WORLD_BACKFILL_DEFAULT_BATCH);
    expect(plan.gaps).toEqual([
      { episodeId: 'ep-2', reason: 'source-changed', lastPublishedGeneration: 1 },
      { episodeId: 'ep-3', reason: 'unproved-basis', lastPublishedGeneration: 1 },
      { episodeId: 'ep-4', reason: 'never-extracted' },
      { episodeId: 'ep-5', reason: 'never-extracted' },
    ]);
  });

  it('attempt-failed：published gen1 current 之后 latest 尝试 failed → pending retry 缺口', async () => {
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('001', ORIG('001'))] },
    });
    const axes = succeededAxes();
    axes.cognitive = { outcome: 'extraction-failed', error: 'llm retries exhausted' };
    recordWorldGenerationAttempt(registryA, 'ep-1', axes, 'failed', {
      detail: 'axis-outcomes-incomplete: cognitive=extraction-failed',
    });

    const plan = await planWorldBackfillGaps(registryA, PROJECT_A);
    expect(plan.gaps[0]).toEqual({
      episodeId: 'ep-1',
      reason: 'attempt-failed',
      lastPublishedGeneration: 1,
    });
    expect(plan.completeCount).toBe(0);
    // 其余 4 章从未发布。
    expect(plan.gaps.slice(1).map((g) => g.episodeId)).toEqual(['ep-2', 'ep-3', 'ep-4', 'ep-5']);
  });

  it('CR-4 恢复资格一致性（root post-review 2026-10-21）：非空全无绑定 legacy 闭包 → unproved-basis 缺口；带绑定但活读失败/外来 work → unverified 诚实挂起', async () => {
    // ep-1：非空但全无版本绑定的 legacy 闭包（schema 合法无 clock/revision + 畸形 domain 混合）
    // —— 与空闭包同类「从未可证明提取」→ 显式用户缺口恢复行动项（unproved-basis）。
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: {
        sourceRefs: [
          { work: workA, domain: 'chapter-file', sourceId: '001' },
          {
            work: workA,
            domain: 'not-a-domain' as unknown as SourceRef['domain'],
            sourceId: 'legacy-garbage',
          },
        ],
      },
    });
    // ep-2：带绑定 ref + 章文件已删 → 活读 source-not-found → qualifyDerived 折叠为
    // dependency-not-current（冻结理由词汇）→ source-changed 缺口——host 端 readEpisodeProse
    // 返 undefined 记 skip（不可读缺口是 S6 host 的 REQUIRED 功能结局，非本计划层谎报 complete）。
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('002', ORIG('002'))] },
    });
    rmSync(path.join(PROJECT_A, 'chapters', '002.md'), { force: true });
    // ep-3：带绑定 ref 但外来 work（异 registryId）→ 同折叠为 dependency-not-current →
    // source-changed 缺口——经**标准重提道**恢复（重提以当下 handler 锚重建正确闭包、supersede
    // legacy 坏 basis 代），不入 unproved-basis 选中恢复道（该道只对「从未可证明提取」开放）。
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes(), {
      basis: {
        sourceRefs: [
          {
            work: { namespace: 'project', workId: 'another-doc-id', registryId: '00000' },
            domain: 'chapter-file',
            sourceId: '003',
            clock: 'chapter-file-sha',
            revision: sha(ORIG('003')),
          },
        ],
      },
    });
    // ep-4 / ep-5：从未发布 → never-extracted。

    const plan = await planWorldBackfillGaps(registryA, PROJECT_A);
    expect(plan.scannedEpisodes).toBe(5);
    expect(plan.completeCount).toBe(0);
    // 只有身份不可解析/资格层抛错才 unverified 诚实挂起；绑定闭包活读失败走 source-changed。
    expect(plan.unverifiedCount).toBe(0);
    expect(plan.gaps).toEqual([
      { episodeId: 'ep-1', reason: 'unproved-basis', lastPublishedGeneration: 1 },
      { episodeId: 'ep-2', reason: 'source-changed', lastPublishedGeneration: 1 },
      { episodeId: 'ep-3', reason: 'source-changed', lastPublishedGeneration: 1 },
      { episodeId: 'ep-4', reason: 'never-extracted' },
      { episodeId: 'ep-5', reason: 'never-extracted' },
    ]);
  });

  it('有界 batch：limit 截断取 index 升序前 N 个缺口', async () => {
    const plan = await planWorldBackfillGaps(registryA, PROJECT_A, { limit: 2 });
    expect(plan.gaps.map((g) => g.episodeId)).toEqual(['ep-1', 'ep-2']);
    expect(plan.gaps.every((g) => g.reason === 'never-extracted')).toBe(true);
    // 扫描全集计数不受 limit 截断影响（诚实账）。
    expect(plan.scannedEpisodes).toBe(5);
    expect(plan.limit).toBe(2);
  });

  it('重启/续跑：补完缺口 → 再计划不再入选；失败章仍入选（只补缺口）', async () => {
    // 「批次 1」：ep-1/ep-2 发布（basis current）。
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('001', ORIG('001'))] },
    });
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('002', ORIG('002'))] },
    });
    // 「批次 2」执行中 ep-3 失败（轴结局不完整——durable failed 行，membership 无）。
    const axes = succeededAxes();
    axes.emotional = { outcome: 'extraction-failed', error: 'llm retries exhausted' };
    recordWorldGenerationAttempt(registryA, 'ep-3', axes, 'failed', {
      detail: 'axis-outcomes-incomplete',
    });
    // ep-4 成功发布；ep-5 尚未轮到。
    publishWorldGeneration(registryA, 'ep-4', [makeWrite('ep-4', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('004', ORIG('004'))] },
    });

    // 「批次 3」计划：ep-1/2/4 已 complete 不入选（不重复调用）；ep-3 失败重选；ep-5 首次待做。
    const plan = await planWorldBackfillGaps(registryA, PROJECT_A);
    expect(plan.completeCount).toBe(3);
    expect(plan.gaps.map((g) => g.episodeId)).toEqual(['ep-3', 'ep-5']);
    expect(plan.gaps[0].reason).toBe('never-extracted'); // 从未成功发布 → 首次成功 pending（失败尝试不改判定）

    // 全部补完后：计划空（45 章三批收敛的终态）。
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('003', ORIG('003'))] },
    });
    publishWorldGeneration(registryA, 'ep-5', [makeWrite('ep-5', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [chapterRef('005', ORIG('005'))] },
    });
    const done = await planWorldBackfillGaps(registryA, PROJECT_A);
    expect(done.gaps).toEqual([]);
    expect(done.completeCount).toBe(5);
  });

  it('readEpisodeProse：映射命中 / 未知 episode / 章文件缺失三态', async () => {
    const hit = await readEpisodeProse(PROJECT_A, 'ep-1');
    expect(hit).toMatchObject({ episodeId: 'ep-1', chapterId: '001', prose: ORIG('001') });

    expect(await readEpisodeProse(PROJECT_A, 'ep-unknown')).toBeUndefined();

    rmSync(path.join(PROJECT_A, 'chapters', '002.md'), { force: true });
    expect(await readEpisodeProse(PROJECT_A, 'ep-2')).toBeUndefined();
  });
});
