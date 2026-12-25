/**
 * task2 source lifecycle（2026-10-22 channel fix，auditor1 + auditor4）：
 *   - auditor1 传递闭包：chapter summary 的 basis 含其**实际消费 episode** 的 world-generation ref
 *     ——该章章文件离线变更（无重提取、world 库 slices/patches/生成账零变化）时，summary 资格
 *     必须经递归 qualifyDerived(world-generation) 发现底层 chapter-file 漂移而成 stale。旧实现
 *     把 world-generation ref 当普通 source 走 qualifySource（world 投影 hash 未变 → current），
 *     chapter20 的编辑对 chapter100 summary 不可见——本测试对旧实现红。
 *   - 未证依赖显式可诊断：basis 引用的 episode 无 published generation → unverified
 *     （不冒充 current，恢复路径 = 显式重物化）。
 *   - auditor4 普通重开对账：先前观察过的章文件现已不在 → reopen-reconcile 渠道如实记录
 *     absence 观察（present:false + 渠道标注）；仍在线的章不落缺席；无锚不捏造缺席。
 *
 * mirror worldGenerationPublication.test.ts harness（真 db + 真 sourceObserver + 真 local-bff）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type {
  ChapterStateSummary,
  SourceRef,
  WorldGenerationWrite,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () =>
    process.cwd() +
    (process.platform === 'win32' ? '\\' : '/') +
    'test-tmp-source-transitive-basis',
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

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { upsertChapterSummary } from '../main/db/worldStateRepository';
import { qualifyDerived, reconcileProjectSources } from '../main/fs/sourceObserver';
import { writeWorldEventsHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import { rmBestEffort } from './rmBestEffort';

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

const sha = (content: string): string =>
  createHash('sha256').update(content, 'utf-8').digest('hex');

function writeChapter(chapterId: string, content: string): void {
  const full = path.join(PROJECT_A, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

function makeWrite(episodeId: string, storyTime: number): WorldGenerationWrite {
  return {
    slice: { id: `${episodeId}:${storyTime}`, storyTime, title: `t${storyTime}`, episodeId },
    patches: [
      { subjectId: 'character:shen-yan', path: '/hp', op: 'replace', value: 100, axis: 'physical' },
    ],
    subjects: [
      { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: storyTime },
    ],
  };
}

function succeededAxes() {
  return {
    physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  } as const;
}

function summaryContent(synopsis: string): ChapterStateSummary {
  return {
    episodeId: 'ep-100',
    episodeIndex: 9,
    storyTimeStart: 90,
    storyTimeEnd: 100,
    characterEndStates: [],
    oracleDormant: [],
    relationshipChanges: [],
    foreshadowChanges: [],
    newEntities: [],
    openPromises: [],
    nextChapterPayoffs: [],
    truncated: false,
    synopsis,
  };
}

describe.skipIf(!sqliteUsable)(
  'sourceTransitiveBasis + reopen reconcile (auditor1 + auditor4)',
  () => {
    let registryA = '';
    let work: { namespace: 'project'; workId: string; registryId: string };

    beforeAll(() => {
      clean();
      mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
      mkdirSync(PROJECT_A, { recursive: true });
      const doc = createEmptyProjectDocument('TransA', 'novel');
      saveProject(PROJECT_A, doc);
      ensureProject({
        name: 'TransA',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_A),
        path: path.resolve(PROJECT_A),
      });
      registryA = getProject(path.resolve(PROJECT_A))!.projectId;
      work = {
        namespace: 'project',
        workId: (doc as { meta: { id: string } }).meta.id,
        registryId: registryA,
      };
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
      rmSync(path.join(PROJECT_A, 'chapters'), { recursive: true, force: true });
    });

    async function publishEp20Generation(): Promise<void> {
      const doc = loadProject(PROJECT_A);
      expect(doc).not.toBeNull();
      (doc as { episode_outlines?: unknown }).episode_outlines = [
        { id: 'ep-20', index: 1, title: '第二十章' },
        { id: 'ep-100', index: 9, title: '第一百章' },
      ];
      (doc as { novel?: unknown }).novel = {
        chapters: [
          // 集纲序位 → chapter（sort_order === 数组位序）：ep-20 位 0 / ep-100 位 1。
          { id: 'ch_020', title: '第二十章', sort_order: 0 },
          { id: 'ch_100', title: '第一百章', sort_order: 1 },
        ],
      };
      saveProject(PROJECT_A, doc!);
      writeChapter('ch_020', '# twenty\n');
      const ref: SourceRef = {
        work,
        domain: 'chapter-file',
        sourceId: 'ch_020',
        clock: 'chapter-file-sha',
        revision: sha('# twenty\n'),
      };
      const res = await writeWorldEventsHandler({
        params: {
          generation: {
            episodeId: 'ep-20',
            axisOutcomes: succeededAxes(),
            basis: { sourceRefs: [ref], draftSha256: sha('# twenty\n') },
          },
          writes: [makeWrite('ep-20', 20)],
        },
        projectDir: PROJECT_A,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(res.metadata).toMatchObject({
        ok: true,
        published: true,
        generationStatus: 'published',
      });
    }

    it('auditor1：chapter20 离线编辑（无重提取）→ chapter100 summary 传递 stale', async () => {
      await publishEp20Generation();

      // 物化 ep-100 summary，basis 含实际消费 episode ep-20 的 world-generation ref（1:published）。
      const genRef: SourceRef = {
        work,
        domain: 'world-generation',
        sourceId: 'ep-20',
        clock: 'source-generation',
        revision: '1:published',
        locator: { kind: 'world-generation', key: 'ep-20#1' },
      };
      upsertChapterSummary(registryA, {
        episodeId: 'ep-100',
        episodeIndex: 9,
        storyTimeEnd: 100,
        summary: summaryContent('百章梗概'),
        tokenEstimate: 100,
        truncated: false,
        patchRowidHigh: 1,
        basis: { sourceRefs: [genRef] },
      });

      // 发布时闭包全 current（递归：world-generation → chapter-file/project.yaml 全过）。
      const fresh = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-100' },
      });
      expect(fresh.status).toBe('current');
      expect(fresh.dependencies?.every((d) => d.qualification.status === 'current')).toBe(true);

      // chapter20 离线编辑：world 库零变化（slices/patches/生成账不动——无重提取），但底层
      // chapter-file 已漂移。summary 资格必须传递发现（旧实现 world-generation ref 走普通
      // source 比对、world 投影未变 → current——本断言对旧实现红）。
      writeChapter('ch_020', '# twenty (offline edit)\n');
      const stale = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-100' },
      });
      expect(stale.status).toBe('stale');
      // 失败依赖面可诊断：world-generation ref 出现在 dependencies 且非 current（递归产物）。
      const failing = stale.dependencies?.filter((d) => d.qualification.status !== 'current') ?? [];
      expect(failing.length).toBeGreaterThan(0);
      expect(
        failing.some((d) => d.ref.domain === 'world-generation' && d.ref.sourceId === 'ep-20'),
      ).toBe(true);
    });

    it('auditor1：未证依赖显式可诊断——basis 引用无 published generation 的 episode → unverified', async () => {
      const ghostRef: SourceRef = {
        work,
        domain: 'world-generation',
        sourceId: 'ep-404',
        clock: 'source-generation',
        revision: '1:published',
        locator: { kind: 'world-generation', key: 'ep-404#1' },
      };
      upsertChapterSummary(registryA, {
        episodeId: 'ep-100',
        episodeIndex: 9,
        storyTimeEnd: 100,
        summary: summaryContent('百章梗概（坏依赖）'),
        tokenEstimate: 100,
        truncated: false,
        patchRowidHigh: 1,
        basis: { sourceRefs: [ghostRef] },
      });
      const res = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work, domain: 'chapter-summary', sourceId: 'ep-100' },
      });
      // 冻结聚合语义（mirror sourceObserver.test.ts:502）：依赖不可证 → 产物 stale +
      // reason 'dependency-unverified'——未知显式可诊断（不冒充 current、不谎报漂移）。
      expect(res.status).toBe('stale');
      expect(res.reason).toBe('dependency-unverified');
      const ghost = res.dependencies?.find((d) => d.ref.sourceId === 'ep-404');
      expect(ghost?.qualification.status).toBe('unverified');
    });

    it('auditor4：普通重开对账——先前观察过的章文件已删 → reopen-reconcile 如实记 absence', () => {
      writeChapter('ch_020', '# twenty\n');
      // 第一次对账：ch_020 在线 → 观察落账（presence 锚）。
      const first = reconcileProjectSources(PROJECT_A);
      expect('error' in first && first.error !== undefined ? false : true).toBe(true);
      if (!('error' in first)) {
        expect(first.observed.chapters).toBe(1);
      }

      // 离线删除（watcher 面外）→ 普通重开对账记录缺席事实（present:false + reopen-reconcile 标注）。
      rmSync(path.join(PROJECT_A, 'chapters', 'ch_020.md'));
      const second = reconcileProjectSources(PROJECT_A);
      expect('error' in second).toBe(false);
      if (!('error' in second)) {
        expect(second.observed.chapters).toBe(1); // 缺席观察也计入走查（不是失败）
        expect(second.failures).toEqual([]);
      }
      const absence = getDb()
        .prepare(
          `SELECT present, note FROM closure_source_observation
         WHERE namespace = 'project' AND work_id = ? AND registry_id = ? AND domain = 'chapter-file' AND source_id = 'ch_020'
         ORDER BY rowid DESC LIMIT 1`,
        )
        .get(work.workId, registryA) as { present: number; note: string | null };
      expect(absence).toBeDefined();
      expect(absence.present).toBe(0);
      expect(absence.note).toContain('reopen-reconcile');

      // 无先前观察的章不捏造缺席：ch_999 从未观察 → 无 absence 行。
      const ghost = getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM closure_source_observation
         WHERE namespace = 'project' AND work_id = ? AND registry_id = ? AND domain = 'chapter-file' AND source_id = 'ch_999'`,
        )
        .get(work.workId, registryA) as { n: number };
      expect(ghost.n).toBe(0);
    });
  },
);
