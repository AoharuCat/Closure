/**
 * task2 source lifecycle（S5，2026-10-21）：summary/research/index 真实消费者资格测试（真 db/文件）。
 *
 * 覆盖（dispatch 要求的真实覆盖面）：
 *   - chapter-summary 生成账：never-materialized / materialize→current（basis 闭包 = project-document
 *     + world-projection）/ 幂等重物化同代稳定（payload reuse 面）/ world 漂移→stale→重物化 bump 代 /
 *     project.yaml 同版本 ABA（内容证明）/ legacy 行 legacy:unproved + 显式可选而不变 current /
 *     冷持久读不重放（资格判定零写）。
 *   - research-source 观察适配器：真 runs.sqlite detached 只读——max counter 修订 / 未知 activity /
 *     外来 project_path / 未 pin 源 / 存储缺席 / 裸 sourceId；observeSourceLive 接线。
 *   - 选中范围先于默认上限：selectedEpisodeIds 全量保留 + limit 不截断 + unknown id 入 blocked
 *     （不静默饿死）；身份不可解析 → blocked reason 保留。
 *   - index 阶段资格：pending-embed partial / 组料 hash 命中 current（真实 producer hash-skip 复证）
 *     / 内容漂移 stale / 文件缺席 / 空章残留。
 *   - sourceUpdates 适配器：current-reused（payload 复用零重算）/ rebuilt / host-required（无注入
 *     port 如实，不空转）/ cancelled。
 *
 * mirror worldBackfillGaps.test.ts：TEST_HOME + os.homedir mock + electron mock +
 * modelGatewayIpc mock（resolveEmbeddingModel → null → FTS-only，零网络）+ better-sqlite3 ABI gate。
 */
import { mkdirSync, rmSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  closeVectorIntegration,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-source-consumers',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');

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

// S5 review（BH#17）：失败注入 seam——readNativeChapterWorldSource 可控抛错，让
// readChapterSummaryBasisClosure 走**真实生产降级路径**（warn + basis NULL + 未证明代），
// 非 direct-SQL 伪造 legacy 行。缺省全透传 actual。
const worldSourceFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock('../main/runtime/nativeChapterSourceReceipt', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/nativeChapterSourceReceipt')>();
  return {
    ...actual,
    readNativeChapterWorldSource: (projectId: string) => {
      if (worldSourceFailure.enabled) {
        throw new Error('world projection window exceeded (test injection)');
      }
      return actual.readNativeChapterWorldSource(projectId);
    },
  };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  publishWorldGeneration,
  readChapterSummaryGeneration,
} from '../main/db/worldStateRepository';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import { planWorldBackfillGaps } from '../main/db/worldStateBackfill';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { recordEpisodeMentionsCore } from '../main/db/mentionLedgerMaterialize';
import { qualifyChapterIndexStage } from '../main/db/chapterIndexQualification';
import { observeSourceLive, qualifyDerived } from '../main/fs/sourceObserver';
import { observeResearchSourceRevision } from '@closure/storage-engine/fs/researchSourceBridge';
import {
  planSourceUpdateGaps,
  readSourceUpdateStageState,
  runSourceUpdateStages,
} from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import { rmBestEffort } from './rmBestEffort';
import type {
  WorldGenerationAxisOutcomes,
  WorldGenerationBasis,
  WorldGenerationWrite,
} from '@closure/shared-contracts';

let sqliteUsable = true;
try {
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

const EPISODE_IDS = ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5'] as const;
const CHAPTER_IDS = ['001', '002', '003', '004', '005'] as const;
const CHAPTER_TEXT = (chapterId: string) => `# ${chapterId}\n原文。`;

function writeChapter(chapterId: string, content: string): void {
  const full = path.join(PROJECT_A, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

/** 长章文本（≥8 段 × ~330 字）：保证 chunkChapter 产出 ≥2 chunk（CR-35/45 的行数面 fixture）。 */
function longChapterText(): string {
  return ['# 005']
    .concat(Array.from({ length: 8 }, (_, i) => `第${i + 1}段。` + '内容。'.repeat(80)))
    .join('\n\n');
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

/** 测试侧 fixture：research runs.sqlite（hostSchema 真表的最小可读投影——本测试只验 bridge 的 SQL 面）。 */
function makeResearchRunsStore(
  activity: { activityId: string; projectPath: string },
  refs: Array<{ consumerKey: string; sourceKey: string; revision: string }>,
): string {
  const dir = path.join(PROJECT_A, '.closure', 'runtime');
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'runs.sqlite');
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS closure_research_activities (
        activity_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS closure_research_domain_version_refs (
        activity_id TEXT NOT NULL,
        consumer_key TEXT NOT NULL,
        ref_kind TEXT NOT NULL,
        ref_key TEXT NOT NULL,
        ref_revision TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        PRIMARY KEY (activity_id, consumer_key, ref_kind, ref_key, ref_revision)
      );
    `);
    db.prepare(
      'INSERT INTO closure_research_activities (activity_id, project_path, status) VALUES (?, ?, ?)',
    ).run(activity.activityId, activity.projectPath, 'completed');
    const insertRef = db.prepare(
      "INSERT INTO closure_research_domain_version_refs (activity_id, consumer_key, ref_kind, ref_key, ref_revision, recorded_at_ms) VALUES (?, ?, 'source', ?, ?, 0)",
    );
    for (const ref of refs)
      insertRef.run(activity.activityId, ref.consumerKey, ref.sourceKey, ref.revision);
  } finally {
    db.close();
  }
  return dbPath;
}

describe.skipIf(!sqliteUsable)('S5 source consumers qualification (real db/files)', () => {
  let registryA = '';
  let workA: { namespace: 'project'; workId: string; registryId: string };

  /**
   * 真 chapter-file basis（task2 2026-10-22 channel fix auditor1）：materialized summary 的 basis
   * 现含消费 episode 的 world-generation ref——递归回放要求该生成代有**可证闭包**，空 sourceRefs
   * fixture 会让摘要恒 stale（依赖不可证不冒充 current）。本 helper 按章映射供真实章源证据。
   */
  function chapterBasis(chapterId: string): { basis: WorldGenerationBasis } {
    return {
      basis: {
        sourceRefs: [
          {
            work: workA,
            domain: 'chapter-file',
            sourceId: chapterId,
            clock: 'chapter-file-sha',
            revision: sha(CHAPTER_TEXT(chapterId)),
          },
        ],
      },
    };
  }

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PROJECT_A, { recursive: true });
    const doc = createEmptyProjectDocument('ConsA', 'novel');
    saveProject(PROJECT_A, doc);
    ensureProject({
      name: 'ConsA',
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
      'closure_source_observation',
    ]) {
      getDb().exec(`DELETE FROM ${table}`);
    }
    getDb().exec("DELETE FROM closure_entry WHERE source_kind IN ('chapter', 'chapter_summary')");
    rmSync(path.join(PROJECT_A, 'chapters'), { recursive: true, force: true });
    rmSync(path.join(PROJECT_A, '.closure', 'runtime'), { recursive: true, force: true });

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
      writeChapter(chapterId, CHAPTER_TEXT(chapterId));
    }
  });

  // ── chapter-summary 生成账 ────────────────────────────────────────────────────

  it('never-materialized：活读 source-not-found；资格 unverified（不是失败也不是 current）', async () => {
    const live = observeSourceLive(PROJECT_A, {
      work: workA,
      domain: 'chapter-summary',
      sourceId: 'ep-1',
    });
    expect(live.ok).toBe(false);
    if (!live.ok) expect(live.errorKind).toBe('source-not-found');

    const qualification = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(qualification.status).toBe('unverified');
    expect(qualification.reason).toBe('no-qualified-observation');
  });

  it('materialize → current：basis 闭包 = project-document + world-projection 双依赖；活读带 contentHash', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();

    const row = readChapterSummaryGeneration(registryA, 'ep-1');
    expect(row).toBeDefined();
    expect(row!.generation).toBe(1);
    const basis = JSON.parse(row!.basisJson!) as { sourceRefs: Array<{ domain: string }> };
    // task2 auditor1：basis 闭包 = 双源 + 消费 episode 的 world-generation ref（真实章源可证）。
    expect(basis.sourceRefs.map((r) => r.domain).sort()).toEqual([
      'project-document',
      'world-generation',
      'world-projection',
    ]);

    const live = observeSourceLive(PROJECT_A, {
      work: workA,
      domain: 'chapter-summary',
      sourceId: 'ep-1',
    });
    expect(live.ok).toBe(true);
    if (live.ok) {
      expect(live.observation.ref.clock).toBe('source-generation');
      expect(live.observation.ref.revision).toBe('1:materialized');
      expect(live.observation.ref.contentHash).toBeDefined();
      expect(live.observation.ref.locator).toBeUndefined();
    }

    const qualification = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(qualification.status).toBe('current');
    expect(qualification.dependencies.length).toBe(3);
  });

  it('幂等重物化同代稳定 + 冷持久读不重放（资格判定零写、零代 bump）', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();
    const observationsAfterMaterialize = getDb()
      .prepare('SELECT COUNT(*) AS n FROM closure_source_observation')
      .get() as { n: number };

    // 连续冷读资格 ×2：不重物化（generation 不变）、零持久观察写入（observeSourceLive 纯活读）。
    for (let i = 0; i < 2; i += 1) {
      const qualification = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
      });
      expect(qualification.status).toBe('current');
    }
    expect(readChapterSummaryGeneration(registryA, 'ep-1')!.generation).toBe(1);

    // 同状态重物化（确定性 stage）：内容与 basis 未变 → 同代（payload 复用面）。
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();
    expect(readChapterSummaryGeneration(registryA, 'ep-1')!.generation).toBe(1);

    const observationsAfter = getDb()
      .prepare('SELECT COUNT(*) AS n FROM closure_source_observation')
      .get() as { n: number };
    expect(observationsAfter.n).toBe(observationsAfterMaterialize.n);
  });

  it('world 漂移 → stale(dependency-not-current) → 重物化 bump 代 → current', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();
    expect(
      (
        await qualifyDerived({
          projectPath: PROJECT_A,
          product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
        })
      ).status,
    ).toBe('current');

    // 世界状态前进（新 slice/patch → world projection sha 变）。
    publishWorldGeneration(
      registryA,
      'ep-2',
      [makeWrite('ep-2', 30, 95)],
      succeededAxes(),
      chapterBasis('002'),
    );
    const drifted = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(drifted.status).toBe('stale');
    expect(drifted.reason).toBe('dependency-not-current');

    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();
    expect(readChapterSummaryGeneration(registryA, 'ep-1')!.generation).toBe(2);
    expect(
      (
        await qualifyDerived({
          projectPath: PROJECT_A,
          product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
        })
      ).status,
    ).toBe('current');
  });

  it('project.yaml 同版本 ABA（字节变、meta.version 不动）→ 内容证明 stale', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();

    const beforeDoc = loadProject(PROJECT_A)!;
    const yamlPath = path.join(PROJECT_A, 'project.yaml');
    // YAML 注释追加：doc 语义不变、meta.version 不动、原始字节 sha 变——同版本 ABA 面。
    appendFileSync(yamlPath, '# aba content-proof probe\n', 'utf-8');
    const afterDoc = loadProject(PROJECT_A)!;
    expect((afterDoc.meta as { version?: unknown }).version).toBe(
      (beforeDoc.meta as { version?: unknown }).version,
    );

    const qualification = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(qualification.status).toBe('stale');
    expect(qualification.reason).toBe('dependency-not-current');
  });

  it('legacy 行（generation/basis NULL）：活读 legacy:unproved；资格 unverified(dependency-unverified)；计划显式可选而不变 current', async () => {
    // 直插 legacy 形行（加列前存量语义——generation/basis NULL）。
    getDb()
      .prepare(
        `INSERT INTO closure_chapter_summary
           (project_id, episode_id, episode_index, story_time_end, summary, token_estimate, truncated, patch_rowid_high)
         VALUES (?, 'ep-1', 0, 20, '{}', 10, 0, 1)`,
      )
      .run(registryA);

    const live = observeSourceLive(PROJECT_A, {
      work: workA,
      domain: 'chapter-summary',
      sourceId: 'ep-1',
    });
    expect(live.ok).toBe(true);
    if (live.ok) expect(live.observation.ref.revision).toBe('legacy:unproved');

    const qualification = await qualifyDerived({
      projectPath: PROJECT_A,
      product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-1' },
    });
    expect(qualification.status).toBe('unverified');
    expect(qualification.reason).toBe('dependency-unverified');

    // 计划面：unproved-basis 显式行动项（可被选中恢复），资格面不同时变 current。
    const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-1'] });
    expect(plan.episodes[0]!.summary).toMatchObject({ kind: 'gap', reason: 'unproved-basis' });
    expect(qualification.status).toBe('unverified'); // 选中 ≠ current
  });

  // ── research-source 观察适配器 ────────────────────────────────────────────────

  it('research-source：activity 域内 max-counter 修订；observeSourceLive 接线；全失败词汇各归位', () => {
    const dbPath = makeResearchRunsStore(
      { activityId: 'act-1', projectPath: path.resolve(PROJECT_A) },
      [
        { consumerKey: 'c1', sourceKey: 'material:main-notes', revision: 'r1-aaaaaaaa' },
        { consumerKey: 'c2', sourceKey: 'material:main-notes', revision: 'r3-bbbbbbbb' },
        { consumerKey: 'c1', sourceKey: 'material:side-notes', revision: 'r2-cccccccc' },
      ],
    );
    expect(existsSync(dbPath)).toBe(true);

    // max counter 胜出（同 activity 内最新签发——counter 单调）。
    expect(observeResearchSourceRevision(PROJECT_A, 'act-1/material:main-notes')).toEqual({
      ok: true,
      revision: 'r3-bbbbbbbb',
    });

    // observeSourceLive 接线（身份闸过 → 真 bridge 活读）。
    const live = observeSourceLive(PROJECT_A, {
      work: workA,
      domain: 'research-source',
      sourceId: 'act-1/material:main-notes',
    });
    expect(live.ok).toBe(true);
    if (live.ok) {
      expect(live.observation.ref.clock).toBe('research-source-rsha');
      expect(live.observation.ref.revision).toBe('r3-bbbbbbbb');
    }

    // 未 pin 的源 → source-not-found。
    const unpinned = observeResearchSourceRevision(PROJECT_A, 'act-1/material:never-pinned');
    expect(unpinned.ok).toBe(false);
    if (!unpinned.ok) expect(unpinned.errorKind).toBe('source-not-found');

    // 未知 activity → source-not-found。
    const unknownActivity = observeResearchSourceRevision(
      PROJECT_A,
      'act-unknown/material:main-notes',
    );
    expect(unknownActivity.ok).toBe(false);
    if (!unknownActivity.ok) expect(unknownActivity.errorKind).toBe('source-not-found');

    // 裸 sourceId（无 activity 域）→ identity-mismatch。
    const bare = observeResearchSourceRevision(PROJECT_A, 'material:main-notes');
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.errorKind).toBe('identity-mismatch');

    // 外来 work：activity 属另一项目 → identity-mismatch。
    makeResearchRunsStore(
      { activityId: 'act-foreign', projectPath: path.join(TEST_HOME, 'proj-b') },
      [{ consumerKey: 'c1', sourceKey: 'material:x', revision: 'r1-dddddddd' }],
    );
    const foreign = observeResearchSourceRevision(PROJECT_A, 'act-foreign/material:x');
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.errorKind).toBe('identity-mismatch');

    // 存储缺席 → read-failed。
    rmSync(path.join(PROJECT_A, '.closure', 'runtime'), { recursive: true, force: true });
    const absent = observeResearchSourceRevision(PROJECT_A, 'act-1/material:main-notes');
    expect(absent.ok).toBe(false);
    if (!absent.ok) expect(absent.errorKind).toBe('read-failed');
  });

  // ── 选中范围先于默认上限 + blocked 原因保留 ──────────────────────────────────

  it('selectedEpisodeIds 先于 limit：选中缺口全量保留 + unknown id 入 blocked 不饿死', async () => {
    // ep-1 current；ep-2 源变；ep-3 legacy 未证明；ep-4/5 从未。
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes(), {
      basis: {
        sourceRefs: [
          {
            work: workA,
            domain: 'chapter-file',
            sourceId: '001',
            clock: 'chapter-file-sha',
            revision: sha(CHAPTER_TEXT('001')),
          },
        ],
      },
    });
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 20, 100)], succeededAxes(), {
      basis: {
        sourceRefs: [
          {
            work: workA,
            domain: 'chapter-file',
            sourceId: '002',
            clock: 'chapter-file-sha',
            revision: sha(CHAPTER_TEXT('002')),
          },
        ],
      },
    });
    writeChapter('002', '# 002\n改稿。');
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes());

    // 选中 ep-5 / ep-9(unknown) / ep-3，limit 1——选中集不被截断，unknown 不被静默丢。
    const plan = await planWorldBackfillGaps(registryA, PROJECT_A, {
      limit: 1,
      selectedEpisodeIds: ['ep-5', 'ep-9', 'ep-3'],
    });
    expect(plan.gaps.map((g) => g.episodeId)).toEqual(['ep-3', 'ep-5']);
    expect(plan.gaps.find((g) => g.episodeId === 'ep-3')!.reason).toBe('unproved-basis');
    expect(plan.selectedEpisodeIds).toEqual(['ep-5', 'ep-3']);
    expect(plan.blocked).toEqual([
      { episodeId: 'ep-9', reason: 'unknown-episode', detail: expect.any(String) },
    ]);

    // 未选中时保持既有语义（limit 截断、无 blocked）。
    const unselected = await planWorldBackfillGaps(registryA, PROJECT_A, { limit: 2 });
    expect(unselected.gaps.map((g) => g.episodeId)).toEqual(['ep-2', 'ep-3']);
    expect(unselected.blocked).toEqual([]);
  });

  it('身份不可解析 → blocked(work-identity-unresolved) 保留可分诊 reason', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    const original = path.resolve(PROJECT_A);
    getDb()
      .prepare('UPDATE projects SET local_fingerprint = ? WHERE project_id = ?')
      .run(`${original}-detached`, registryA);
    try {
      const plan = await planWorldBackfillGaps(registryA, PROJECT_A, {
        selectedEpisodeIds: ['ep-1'],
      });
      expect(plan.unverifiedCount).toBe(1);
      expect(plan.gaps).toEqual([]);
      expect(plan.blocked.map((b) => [b.episodeId, b.reason])).toEqual([
        ['ep-1', 'work-identity-unresolved'],
      ]);
    } finally {
      getDb()
        .prepare('UPDATE projects SET local_fingerprint = ? WHERE project_id = ?')
        .run(original, registryA);
    }
  });

  // ── index 阶段资格 + sourceUpdates 适配器 ────────────────────────────────────

  it('index 资格：pending-embed partial → hash 落位 current（真实 producer hash-skip 复证）→ 漂移 stale', async () => {
    // 无摘要行 → synopsis null；episodeIndex 0。
    const first = await reindexChapter(registryA, PROJECT_A, '001', {});
    expect(first.outcome).toBe('written');
    const pending = await qualifyChapterIndexStage(registryA, PROJECT_A, '001');
    expect(pending.status).toBe('partial');
    expect(pending.reason).toBe('pending-embed');

    // 组料 hash 与向量落位（embed 完成终态）→ current。
    installSyntheticVectorOwner(path.join(TEST_HOME, 'vectors-001'));
    try {
      const embedded = await reindexChapter(registryA, PROJECT_A, '001', {});
      expect(embedded.outcome).toBe('written');
      const current = await qualifyChapterIndexStage(registryA, PROJECT_A, '001');
      expect(current.status).toBe('current');

      // 真实 producer 复证 payload 复用（hash-skip = 组料未变零重写）。
      const reuse = await reindexChapter(registryA, PROJECT_A, '001', {});
      expect(reuse.outcome).toBe('hash-skip');

      // 内容漂移 → stale(content-drift)。
      writeChapter('001', '# 001\n改稿正文。');
      const drifted = await qualifyChapterIndexStage(registryA, PROJECT_A, '001');
      expect(drifted.status).toBe('stale');
      expect(drifted.reason).toBe('content-drift');
    } finally {
      await closeVectorIntegration();
    }
  });

  it('index 资格：never-indexed / 文件缺席（无行或有残行都是 blocked 终态——CR-40：reindex 的 orphan 清行不是重建行动项）', async () => {
    const never = await qualifyChapterIndexStage(registryA, PROJECT_A, '003');
    expect(never.status).toBe('missing');
    expect(never.reason).toBe('never-indexed');

    rmSync(path.join(PROJECT_A, 'chapters', '004.md'), { force: true });
    const absentNoRows = await qualifyChapterIndexStage(registryA, PROJECT_A, '004');
    expect(absentNoRows.status).toBe('missing');
    expect(absentNoRows.reason).toBe('file-absent');
    // 计划面：文件缺席且无残留行 = blocked（非行动项，不饿死也不谎报缺口）。
    const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-4'] });
    expect(plan.episodes[0]!.index).toMatchObject({
      kind: 'blocked',
      reason: 'chapter-file-absent',
    });

    // CR-40（S5 review）：文件缺席**但残留行在**（曾被索引、文件后删）——此前被误标 gap
    // 'never-indexed'（词汇错位：它不是「从未索引」）；blocked 语义 = 不可自动重建索引。
    getDb()
      .prepare(
        "INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, content_hash, chapter_id) VALUES ('res-004-1', ?, 'chunk', 'chapter', '第4章·段1', '残留', 'deadbeef', '004')",
      )
      .run(registryA);
    const absentWithRows = await planSourceUpdateGaps(PROJECT_A, registryA, {
      episodeIds: ['ep-4'],
    });
    expect(absentWithRows.episodes[0]!.index).toMatchObject({
      kind: 'blocked',
      reason: 'chapter-file-absent',
    });
  });

  it('runSourceUpdateStages：current-reused / rebuilt / host-required / cancelled 全谱', async () => {
    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();
    await reindexChapter(registryA, PROJECT_A, '001', {});
    // 组料 hash 落位：以资格 reader 自己复算的 expectedHash 为准（reader/producer 单源对拍——
    // 本 fixture 无写手申报 synopsis（null 进组料），hash 手算即重复 reader 公式，不另设防呆）。
    const indexQual = await qualifyChapterIndexStage(registryA, PROJECT_A, '001');
    expect(indexQual.status).toBe('partial');
    expect(indexQual.reason).toBe('pending-embed');
    expect(indexQual.expectedHash).toBeDefined();
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash = ? WHERE project_id = ? AND source_kind = 'chapter' AND chapter_id = '001'",
      )
      .run(indexQual.expectedHash!, registryA);

    // 三阶段：fixture 生成代带真实章源 basis（task2 auditor1）→ world 资格 current → 原样
    // 复用（可证代不空转）；summary/index 同为 current-reused。
    const results = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['world', 'summary', 'index'],
    });
    expect(results.map((r) => [r.stage, r.outcome])).toEqual([
      ['world', 'current-reused'],
      ['summary', 'current-reused'],
      ['index', 'current-reused'],
    ]);

    // 内容漂移后：index 走真实 producer rebuilt（FTS-only pending，零网络）。
    writeChapter('001', '# 001\n再改稿。');
    const rebuilt = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['index'],
    });
    expect(rebuilt[0]!.outcome).toBe('rebuilt');

    // 章源漂移后（生成代 basis 的 chapter-file ref 已过时）→ world 需真实 producer → 如实
    // host-required（不空转）——host-required 覆盖保留在此漂移后形态。
    const hostRequired = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['world'],
    });
    expect(hostRequired[0]!.outcome).toBe('host-required');

    // 中止：aborted signal → cancelled（零执行）。
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['world', 'summary'],
      signal: aborted.signal,
    });
    expect(cancelled.every((r) => r.outcome === 'cancelled')).toBe(true);
  });

  it('readSourceUpdateStageState：三阶段资格快照 + unmapped index 如实', async () => {
    const states = await readSourceUpdateStageState(PROJECT_A, registryA, ['ep-1', 'ep-unknown']);
    expect(states.length).toBe(2);
    expect(states[0]!.chapterId).toBe('001');
    expect(states[0]!.world.status).toBe('unverified'); // 从未提取（无 published 代）
    expect(states[0]!.summary.status).toBe('unverified'); // 从未物化
    expect(states[0]!.index.status).toBe('missing'); // 从未索引
    expect(states[1]!.index).toMatchObject({ status: 'unavailable', reason: 'episode-unmapped' });
  });

  it('CR2 missing world proof: index-only refuses consumed unproved synopsis without automatic extraction', async () => {
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1', { resolveModel: () => null });
    await waitForSummaryIndexQueue();
    await reindexChapter(registryA, PROJECT_A, '001', { resolveModel: () => null });
    getDb()
      .prepare(
        "UPDATE closure_chapter_summary SET summary = json_set(summary, '$.synopsis', ?) WHERE project_id = ? AND episode_id = ?",
      )
      .run('原文。', registryA, 'ep-1');
    expect((await qualifyChapterIndexStage(registryA, PROJECT_A, '001')).status).toBe('partial');
    const state = (await readSourceUpdateStageState(PROJECT_A, registryA, ['ep-1']))[0]!;
    expect(state.summary).toMatchObject({ status: 'unverified', reason: 'dependency-unverified' });
    expect(state.index).toMatchObject({ status: 'unverified', reason: 'dependency-unverified' });
    expect(state.index.detail).toContain('pending-embed');
    const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-1'] });
    expect(plan.episodes[0]!.summary).toMatchObject({ kind: 'gap', reason: 'unproved-basis' });
    expect(plan.episodes[0]!.index).toMatchObject({
      kind: 'blocked',
      reason: 'source-unavailable',
    });
    const port = vi.fn(async () => undefined);
    const model = vi.fn(() => null);
    const run = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['index'],
      deps: { runWorldExtraction: port, chapterReindex: { resolveModel: model } },
    });
    expect(run[0]!.outcome).toBe('failed');
    expect(port).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
    expect(
      getDb()
        .prepare('SELECT COUNT(*) AS n FROM closure_world_generation WHERE project_id=?')
        .get(registryA),
    ).toEqual({ n: 0 });
  });

  it('D4 CR33 legitimate null-model pending embedding and empty chapter keep their distinct valid outcomes', async () => {
    const model = vi.fn(() => null);
    const embed = vi.fn(async () => {
      throw new Error('no provider call authorized');
    });
    const first = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['index'],
      deps: { chapterReindex: { resolveModel: model, embedBatch: embed } },
    });
    expect(first[0]!.outcome).toBe('rebuilt');
    expect(
      (await readSourceUpdateStageState(PROJECT_A, registryA, ['ep-1']))[0]!.index,
    ).toMatchObject({ status: 'partial', reason: 'pending-embed' });
    expect(embed).not.toHaveBeenCalled();
    writeChapter('001', ' \n\t\n');
    const empty = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['index'],
      deps: { chapterReindex: { resolveModel: model, embedBatch: embed } },
    });
    expect(empty[0]!.outcome).toBe('rebuilt');
    expect(
      (await readSourceUpdateStageState(PROJECT_A, registryA, ['ep-1']))[0]!.index.status,
    ).toBe('current');
    expect(embed).not.toHaveBeenCalled();
    expect(existsSync(path.join(PROJECT_A, '.closure/runtime/runs.sqlite'))).toBe(false);
  });

  it('D4 CR34 no-synopsis missing index with unresolved work cannot advertise a rebuild gap', async () => {
    getDb()
      .prepare(
        "UPDATE projects SET local_fingerprint=local_fingerprint || '.detached' WHERE project_id=?",
      )
      .run(registryA);
    try {
      const state = (await readSourceUpdateStageState(PROJECT_A, registryA, ['ep-1']))[0]!.index;
      expect(state).toMatchObject({ status: 'unavailable', reason: 'identity-unresolved' });
      expect(state.detail).toContain('index assembly: missing/never-indexed');
      const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-1'] });
      expect(plan.episodes[0]!.index).toMatchObject({
        kind: 'blocked',
        reason: 'source-unavailable',
      });
      const model = vi.fn(() => null);
      const result = await runSourceUpdateStages(PROJECT_A, registryA, {
        episodeIds: ['ep-1'],
        stages: ['index'],
        deps: { chapterReindex: { resolveModel: model } },
      });
      expect(result[0]!.outcome).toBe('failed');
      expect(model).not.toHaveBeenCalled();
    } finally {
      getDb()
        .prepare('UPDATE projects SET local_fingerprint=? WHERE project_id=?')
        .run(path.resolve(PROJECT_A), registryA);
    }
  });

  // ── S5 review 修复批（2026-10-21 独立 delta review）────────────────────────────

  it('CR-39：显式空选中 = 显式空计划/空快照（不静默宽化为全项目扫描）', async () => {
    const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: [] });
    expect(plan.selectedEpisodeIds).toEqual([]);
    expect(plan.episodes).toEqual([]);
    expect(plan.worldBlocked).toEqual([]);
    const states = await readSourceUpdateStageState(PROJECT_A, registryA, []);
    expect(states).toEqual([]);
  });

  it('CR-42：stage 序由适配器强制为依赖序 world→summary→index（调用方乱序/重复被规范化）', async () => {
    const results = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['index', 'summary', 'world', 'index'],
    });
    // 依赖序强制 + 去重——['index','summary','world','index'] 不再按调用方数组序执行。
    expect(results.map((r) => r.stage)).toEqual(['world', 'summary', 'index']);
    expect(results.map((r) => r.outcome)).toEqual(['host-required', 'rebuilt', 'rebuilt']);
  });

  it('CR-38：unknown episode 在 summary 轴也闸为 blocked（不为幽灵大纲 id 产出物化行动项）', async () => {
    const plan = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-9'] });
    expect(plan.episodes[0]!.summary).toMatchObject({ kind: 'blocked', reason: 'unknown-episode' });
    expect(plan.episodes[0]!.world).toMatchObject({ kind: 'blocked', reason: 'unknown-episode' });
    // worldBlocked 自 episodes 派生（CR-41：单一构造点），与世界轴 blocked 一致。
    expect(plan.worldBlocked.map((b) => [b.episodeId, b.reason])).toEqual([
      ['ep-9', 'unknown-episode'],
    ]);
  });

  it('计划映射词汇补全：never-materialized（缺行）与 dependencies-drifted（world 漂移）', async () => {
    // never-materialized：干净 fixture 无 summary 行。
    const before = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-1'] });
    expect(before.episodes[0]!.summary).toMatchObject({
      kind: 'gap',
      reason: 'never-materialized',
    });
    expect(before.episodes[0]!.summary!.detail).toBeDefined(); // 分诊线索不丢弃（review：gap 携带 detail）

    publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 100)],
      succeededAxes(),
      chapterBasis('001'),
    );
    await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-1');
    await waitForSummaryIndexQueue();

    // dependencies-drifted：不同 episode 再发布（世界投影 sha 前进）→ ep-1 摘要依赖闭包漂移。
    // 注：同 episode 重发布不适用——E4A7 级联按 episode_index 删该集自身摘要行（重提取语义），
    // 该路径的正确计划词汇恰是 never-materialized。
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 30, 90)], succeededAxes(), {
      basis: { sourceRefs: [] },
    });
    const drifted = await planSourceUpdateGaps(PROJECT_A, registryA, { episodeIds: ['ep-1'] });
    expect(drifted.episodes[0]!.summary).toMatchObject({
      kind: 'gap',
      reason: 'dependencies-drifted',
    });
    expect(drifted.episodes[0]!.summary!.detail).toBeDefined();
  });

  it('CR-35：异质 content_hash 残行 = stale(row-count-drift)（不采样 rows[0] 假 current）', async () => {
    writeChapter('005', longChapterText());
    await reindexChapter(registryA, PROJECT_A, '005', {});
    const qual = await qualifyChapterIndexStage(registryA, PROJECT_A, '005');
    expect(qual.expectedChunkCount).toBeGreaterThanOrEqual(2);
    expect(qual.expectedHash).toBeDefined();
    // 组料 hash 全行落位（模拟整章向量落齐后的行账）。
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash = ? WHERE project_id = ? AND source_kind = 'chapter' AND chapter_id = '005'",
      )
      .run(qual.expectedHash!, registryA);

    // 一行被外部改写为异质 hash → 全行同质校验判 stale（此前 rows[0] 采样可能假 current）。
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash = ? WHERE entry_id = (SELECT entry_id FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter' AND chapter_id = '005' LIMIT 1)",
      )
      .run('f' + '0'.repeat(63), registryA);
    const heterogeneous = await qualifyChapterIndexStage(registryA, PROJECT_A, '005');
    expect(heterogeneous.status).toBe('stale');
    expect(heterogeneous.reason).toBe('row-count-drift');
  });

  it('CR-45：row-count-drift（行数对不上）→ 执行层精确 force 重写，破除 hash-skip 不收敛环', async () => {
    writeChapter('005', longChapterText());
    installSyntheticVectorOwner(path.join(TEST_HOME, 'vectors-005'));
    try {
      await reindexChapter(registryA, PROJECT_A, '005', {});
      const qual = await qualifyChapterIndexStage(registryA, PROJECT_A, '005');
      expect(qual.expectedChunkCount).toBeGreaterThanOrEqual(2);
      expect(qual.status).toBe('current');
    } finally {
      await closeVectorIntegration();
    }

    // 外部删一行 → 行数漂移（hash 仍全等）。producer 的 hash-skip 判据较弱（只比单行），无 force
    // 会 no-op 造成「rebuilt 但仍 stale」不收敛环。
    getDb()
      .prepare(
        "DELETE FROM closure_entry WHERE entry_id = (SELECT entry_id FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter' AND chapter_id = '005' LIMIT 1)",
      )
      .run(registryA);
    const drifted = await qualifyChapterIndexStage(registryA, PROJECT_A, '005');
    expect(drifted.status).toBe('stale');
    expect(drifted.reason).toBe('row-count-drift');

    const results = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-5'],
      stages: ['index'],
    });
    expect(results[0]!.outcome, results[0]!.detail).toBe('rebuilt');
    expect(results[0]!.detail).toContain('forced');
    // 行账真被修复（重写回期望行数；FTS-only 门下 hash NULL = partial，如实）。
    const after = await qualifyChapterIndexStage(registryA, PROJECT_A, '005');
    expect(after.storedRowCount).toBe(after.expectedChunkCount);
    expect(after.status).toBe('partial');
    expect(after.reason).toBe('pending-embed');
  });

  it('CR-43：注入 world port 正常返回但 stage 未达成 → failed（不虚报 rebuilt）', async () => {
    let portCalls = 0;
    const results = await runSourceUpdateStages(PROJECT_A, registryA, {
      episodeIds: ['ep-1'],
      stages: ['world'],
      deps: {
        // no-op port：内部什么都不做就返回（模拟静默失败/发布被拒的注入执行器）。
        runWorldExtraction: async () => {
          portCalls += 1;
        },
      },
    });
    expect(portCalls).toBe(1);
    expect(results[0]!.outcome).toBe('failed');
    expect(results[0]!.detail).toContain('post-qualification');
  });

  it('CR-44 + BH#17：basis 闭包活读失败 → 真实生产降级路径（warn + basis NULL 未证明代）+ landing 如实入 detail', async () => {
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes(), {
      basis: { sourceRefs: [] },
    });
    worldSourceFailure.enabled = true;
    try {
      await materializeChapterSummaryCore(registryA, PROJECT_A, 'ep-3');
      await waitForSummaryIndexQueue();

      // 行落地为**未证明代**：generation 1 + basis NULL（live 生产路径，非 direct-SQL 伪造）。
      const row = readChapterSummaryGeneration(registryA, 'ep-3');
      expect(row).toBeDefined();
      expect(row!.generation).toBe(1);
      expect(row!.basisJson).toBeNull();

      // 资格：unverified/dependency-unverified（闭包不可证——显式缺口恢复，不伪造 current）。
      const qualification = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'chapter-summary', sourceId: 'ep-3' },
      });
      expect(qualification.status).toBe('unverified');
      expect(qualification.reason).toBe('dependency-unverified');

      // 执行面（CR-44）：rebuilt（producer 确已执行）+ detail 如实披露未证明落地。
      const results = await runSourceUpdateStages(PROJECT_A, registryA, {
        episodeIds: ['ep-3'],
        stages: ['summary'],
      });
      expect(results[0]!.outcome).toBe('rebuilt');
      expect(results[0]!.detail).toContain('basis unproved');
    } finally {
      worldSourceFailure.enabled = false;
    }
  });

  it('CR-32：runs.sqlite 损坏（查询抛错）→ typed read-failed（不逃逸裸 SqliteError）', () => {
    const dbPath = makeResearchRunsStore(
      { activityId: 'act-broken', projectPath: path.resolve(PROJECT_A) },
      [],
    );
    writeFileSync(dbPath, 'this is not a sqlite database at all'.repeat(20), 'utf-8');
    const observed = observeResearchSourceRevision(PROJECT_A, 'act-broken/material:main-notes');
    expect(observed.ok).toBe(false);
    if (!observed.ok) {
      expect(observed.errorKind).toBe('read-failed');
      expect(observed.message).not.toBe('');
    }
  });

  it('CR-33：win32 大小写变体 project_path 不误诊外来 work（两侧 resolve + 大小写归一）', () => {
    const variant = PROJECT_A.slice(0, -6) + 'PROJ-A'; // POSIX 大小写敏感：变体即另一路径，保持 identity-mismatch 语义
    makeResearchRunsStore({ activityId: 'act-case', projectPath: variant }, [
      { consumerKey: 'k1', sourceKey: 'material:main-notes', revision: 'r1-aaaaaaaa' },
    ]);
    const observed = observeResearchSourceRevision(PROJECT_A, 'act-case/material:main-notes');
    if (process.platform === 'win32' || process.platform === 'darwin') {
      expect(observed).toEqual({ ok: true, revision: 'r1-aaaaaaaa' });
    } else {
      expect(observed.ok).toBe(false);
      if (!observed.ok) expect(observed.errorKind).toBe('identity-mismatch');
    }
  });

  it('CR-34：同 counter 平手（多写者/坏账残行）按 ref_revision 字典序确定性决胜', () => {
    makeResearchRunsStore({ activityId: 'act-tie', projectPath: path.resolve(PROJECT_A) }, [
      { consumerKey: 'k1', sourceKey: 'material:x', revision: 'r3-aaaaaaaa' },
      { consumerKey: 'k2', sourceKey: 'material:x', revision: 'r3-bbbbbbbb' },
    ]);
    expect(observeResearchSourceRevision(PROJECT_A, 'act-tie/material:x')).toEqual({
      ok: true,
      revision: 'r3-bbbbbbbb',
    });

    // 插入序反转 → 同结果（读序无关的确定性）。
    makeResearchRunsStore({ activityId: 'act-tie2', projectPath: path.resolve(PROJECT_A) }, [
      { consumerKey: 'k1', sourceKey: 'material:x', revision: 'r3-bbbbbbbb' },
      { consumerKey: 'k2', sourceKey: 'material:x', revision: 'r3-aaaaaaaa' },
    ]);
    expect(observeResearchSourceRevision(PROJECT_A, 'act-tie2/material:x')).toEqual({
      ok: true,
      revision: 'r3-bbbbbbbb',
    });
  });
});
