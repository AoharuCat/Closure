/**
 * task2 source lifecycle（S4/F3，2026-10-21）：整章生成发布 repository + handler 门测试（真 db）。
 *
 * 覆盖（ACS3/ACS2 发布面；mocked-env 的 handler 接线在 worldStateHandlers.test.ts，本文件全真库）：
 *   - 整章替换：T20→T21 membership 全量替换；旧 published → superseded；最新成功代单行权威。
 *   - 零事件发布：writes=[] 撤销该章全部旧 derived membership + zero_event 落行——与失败行
 *     （zero_event=0、membership 不动）显式区分；latestWorldGeneration vs latestPublishedWorldGeneration
 *     分叉（最新失败尝试不改当前派生事实）。
 *   - amendment 保留：重发布同 slice（derived 替换、amendment 不动）与撤旧 slice（行保 amendment、
 *     amendmentsPreserved 计数）；「重跑吞 amendment」旧语义已退役。
 *   - 事务原子性：事务中途约束失败 → 整体回滚（无半发布状态、无半 membership 变更）。
 *   - 跨项目隔离：A 项目发布不落 B 项目（同 episodeId 不串写，F1）。
 *   - handler 门 2（真 sourceObserver）：basis 命中 → published + basis_json 落行 → qualifyDerived
 *     current → 改稿后 dependency-not-current stale（ACS4 运行时检查点）；basis 漂移 → rejected 行 +
 *     membership 不变（晚到生成不得覆盖新源，S3）。
 *
 * mirror sourceObserver.test.ts：TEST_HOME + os.homedir mock + electron mock + modelGatewayIpc mock +
 * better-sqlite3 ABI gate（plain-Node skip）。project.yaml 由真 local-bff 生产（meta.id=UUID workId）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type {
  SourceRef,
  WorldGenerationAxisOutcomes,
  WorldGenerationWrite,
} from '@closure/shared-contracts';
import { preserveChapterFrontmatter, stripChapterFrontmatter } from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-world-generation',
);
const PROJECT_A = path.join(TEST_HOME, 'proj-a');
const PROJECT_B = path.join(TEST_HOME, 'proj-b');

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
import { qualifyDerived } from '../main/fs/sourceObserver';
import { readChapterSource } from '../main/db/chapterChunkIndexer';
import { writeWorldEventsHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import { rmBestEffort } from './rmBestEffort';

// better-sqlite3 ABI gate（mirror sourceObserver.test.ts）：plain-Node vitest 下 skip。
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
  return createHash('sha256').update(content, 'utf-8').digest('hex');
}

function writeChapterA(chapterId: string, content: string): void {
  const full = path.join(PROJECT_A, 'chapters', `${chapterId}.md`);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf-8');
}

/** 单 slice + 1 derived patch + 1 subject 的合法 write。 */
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

// 显式 5 键字面量（返回类型注解 = 编译期 exhaustive，镜像 zod v4 exhaustive record 的运行时拒收；
// fromEntries 的索引签名类型不可赋给具体键 Record，且会绕开缺键检查）。
function succeededAxes(): WorldGenerationAxisOutcomes {
  return {
    physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  };
}

function sliceRows(
  projectId: string,
  episodeId?: string,
): Array<{ id: string; episode_id: string | null }> {
  return episodeId === undefined
    ? (getDb()
        .prepare('SELECT id, episode_id FROM closure_world_slice WHERE project_id = ?')
        .all(projectId) as Array<{ id: string; episode_id: string | null }>)
    : (getDb()
        .prepare(
          'SELECT id, episode_id FROM closure_world_slice WHERE project_id = ? AND episode_id = ?',
        )
        .all(projectId, episodeId) as Array<{ id: string; episode_id: string | null }>);
}

function patchRows(
  projectId: string,
  sliceId: string,
): Array<{ path: string; op: string; value: string | null; source: string }> {
  return getDb()
    .prepare(
      'SELECT path, op, value, source FROM closure_world_patch WHERE project_id = ? AND slice_id = ? ORDER BY path, source',
    )
    .all(projectId, sliceId) as Array<{
    path: string;
    op: string;
    value: string | null;
    source: string;
  }>;
}

function generationRows(
  projectId: string,
  episodeId: string,
): Array<{ generation: number; status: string; zero_event: number }> {
  return getDb()
    .prepare(
      'SELECT generation, status, zero_event FROM closure_world_generation WHERE project_id = ? AND episode_id = ? ORDER BY generation',
    )
    .all(projectId, episodeId) as Array<{ generation: number; status: string; zero_event: number }>;
}

/** 直插一行 amendment patch（绕过 amend handler——发布面只需覆盖层行存在；subject 已由 gen1 发布登记）。 */
function insertAmendmentPatch(projectId: string, sliceId: string, value: number): void {
  getDb()
    .prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
       VALUES (?,?,?,?,?,'replace',?, 'physical', 'amendment')`,
    )
    .run(randomUUID(), sliceId, projectId, 'character:shen-yan', '/hp', JSON.stringify(value));
}

function handlerCtx(params: Record<string, unknown>, projectDir: string) {
  return { params, projectDir, sessionId: 's1', abort: new AbortController().signal };
}

describe.skipIf(!sqliteUsable)(
  'worldGenerationPublication (S4 whole-chapter publication, real db)',
  () => {
    let registryA = '';
    let registryB = '';
    let workA: { namespace: 'project'; workId: string; registryId: string };

    beforeAll(() => {
      clean();
      mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
      let docAId = '';
      for (const [dir, name] of [
        [PROJECT_A, 'GenA'],
        [PROJECT_B, 'GenB'],
      ] as const) {
        mkdirSync(dir, { recursive: true });
        const doc = createEmptyProjectDocument(name, 'novel');
        saveProject(dir, doc);
        if (dir === PROJECT_A) docAId = doc.meta.id;
        ensureProject({
          name,
          type: 'novel',
          localFingerprint: path.resolve(dir),
          path: path.resolve(dir),
        });
      }
      const regA = getProject(path.resolve(PROJECT_A));
      const regB = getProject(path.resolve(PROJECT_B));
      expect(regA).toBeDefined();
      expect(regB).toBeDefined();
      registryA = regA!.projectId;
      registryB = regB!.projectId;
      workA = { namespace: 'project', workId: docAId, registryId: registryA };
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
    });

    it('整章替换：T20→T21 membership 全量替换，旧 published → superseded，最新成功代单行权威', () => {
      const gen1 = publishWorldGeneration(
        registryA,
        'ep-A',
        [makeWrite('ep-A', 20, 100)],
        succeededAxes(),
      );
      expect(gen1).toMatchObject({
        generation: 1,
        status: 'published',
        withdrawnSliceCount: 0,
        amendmentsPreserved: 0,
      });

      const gen2 = publishWorldGeneration(
        registryA,
        'ep-A',
        [makeWrite('ep-A', 21, 70)],
        succeededAxes(),
      );
      expect(gen2).toMatchObject({ generation: 2, status: 'published', withdrawnSliceCount: 1 });

      // 生成账：旧代 superseded、本代 published——同章至多一行 published。
      expect(generationRows(registryA, 'ep-A')).toEqual([
        { generation: 1, status: 'superseded', zero_event: 0 },
        { generation: 2, status: 'published', zero_event: 0 },
      ]);
      expect(latestPublishedWorldGeneration(registryA, 'ep-A')?.generation).toBe(2);

      // membership：旧 slice 整行撤出（无 amendment 残留 → 删行），新 slice 落 derived patch。
      expect(sliceRows(registryA, 'ep-A').map((r) => r.id)).toEqual(['ep-A:21']);
      expect(patchRows(registryA, 'ep-A:21')).toEqual([
        { path: '/hp', op: 'replace', value: '70', source: 'derived' },
      ]);
    });

    it('零事件发布：撤销全部旧 membership + zero_event 行；与失败行显式区分（membership 不动）', () => {
      publishWorldGeneration(
        registryA,
        'ep-B',
        [makeWrite('ep-B', 20, 100), makeWrite('ep-B', 21, 90)],
        succeededAxes(),
      );
      expect(sliceRows(registryA, 'ep-B')).toHaveLength(2);

      // 成功零事件发布：合法空结果 = 撤销该章全部旧 membership + zero_event=1 生成行。
      const zero = publishWorldGeneration(registryA, 'ep-B', [], succeededAxes());
      expect(zero).toMatchObject({
        generation: 2,
        status: 'published',
        zeroEvent: true,
        withdrawnSliceCount: 2,
      });
      expect(sliceRows(registryA, 'ep-B')).toHaveLength(0);
      expect(
        generationRows(registryA, 'ep-B').map((r) => [r.generation, r.status, r.zero_event]),
      ).toEqual([
        [1, 'superseded', 0],
        [2, 'published', 1],
      ]);

      // 失败行（对照）：membership 不动、zero_event=0；最新行 failed 而当前派生事实仍是旧成功代。
      publishWorldGeneration(registryA, 'ep-C', [makeWrite('ep-C', 20, 100)], succeededAxes());
      const failed = recordWorldGenerationAttempt(registryA, 'ep-C', succeededAxes(), 'failed', {
        detail: 'axis-outcomes-incomplete: cognitive=extraction-failed',
      });
      expect(failed).toMatchObject({ generation: 2, status: 'failed', zeroEvent: false });
      expect(
        generationRows(registryA, 'ep-C').map((r) => [r.generation, r.status, r.zero_event]),
      ).toEqual([
        [1, 'published', 0],
        [2, 'failed', 0],
      ]);
      expect(sliceRows(registryA, 'ep-C')).toHaveLength(1);
      expect(latestWorldGeneration(registryA, 'ep-C')?.status).toBe('failed');
      expect(latestPublishedWorldGeneration(registryA, 'ep-C')?.generation).toBe(1);
    });

    it('amendment 保留：同 slice 重发布（derived 替换不动覆盖层）与撤旧 slice（行保 amendment + 计数）', () => {
      publishWorldGeneration(registryA, 'ep-D', [makeWrite('ep-D', 20, 100)], succeededAxes());
      insertAmendmentPatch(registryA, 'ep-D:20', 50);

      // 同 slice id 重发布：旧 derived 删、新 derived 落；amendment 原样（未被重跑吞掉）。
      const sameSlice = publishWorldGeneration(
        registryA,
        'ep-D',
        [makeWrite('ep-D', 20, 100)],
        succeededAxes(),
      );
      expect(sameSlice).toMatchObject({ generation: 2, withdrawnSliceCount: 0 });
      expect(patchRows(registryA, 'ep-D:20')).toEqual([
        { path: '/hp', op: 'replace', value: '50', source: 'amendment' },
        { path: '/hp', op: 'replace', value: '100', source: 'derived' },
      ]);

      // 换 slice 发布：旧 slice derived 撤、amendment 保留 → slice 行不删（membership = 派生事实撤出，
      // 覆盖层继续生效），amendmentsPreserved 计入生成行。
      const rotated = publishWorldGeneration(
        registryA,
        'ep-D',
        [makeWrite('ep-D', 21, 80)],
        succeededAxes(),
      );
      expect(rotated).toMatchObject({
        generation: 3,
        withdrawnSliceCount: 1,
        amendmentsPreserved: 1,
      });
      expect(patchRows(registryA, 'ep-D:20')).toEqual([
        { path: '/hp', op: 'replace', value: '50', source: 'amendment' },
      ]);
      expect(
        sliceRows(registryA, 'ep-D')
          .map((r) => r.id)
          .sort(),
      ).toEqual(['ep-D:20', 'ep-D:21']);
    });

    it('事务原子性：中途约束失败 → 整体回滚（无半发布状态、无半 membership 变更）', () => {
      publishWorldGeneration(registryA, 'ep-E', [makeWrite('ep-E', 20, 100)], succeededAxes());

      // 第二代：先合法 write（slice 落行、patch 落行），再 CHECK 约束失败的 write（op 越界）——
      // 事务中途抛错，已落的 slice/patch 必须一并回滚，生成行不得存在。
      const bogus = makeWrite('ep-E', 21, 70);
      (bogus.patches[0] as { op: string }).op = 'bogus';
      expect(() =>
        publishWorldGeneration(
          registryA,
          'ep-E',
          [makeWrite('ep-E', 22, 60), bogus],
          succeededAxes(),
        ),
      ).toThrow();

      expect(generationRows(registryA, 'ep-E')).toEqual([
        { generation: 1, status: 'published', zero_event: 0 },
      ]);
      expect(sliceRows(registryA, 'ep-E').map((r) => r.id)).toEqual(['ep-E:20']);
      expect(latestPublishedWorldGeneration(registryA, 'ep-E')?.generation).toBe(1);
    });

    it('跨项目隔离：A 发布不落 B（同 episodeId 不串写）', () => {
      publishWorldGeneration(registryA, 'ep-X', [makeWrite('ep-X', 20, 100)], succeededAxes());
      expect(generationRows(registryB, 'ep-X')).toHaveLength(0);
      expect(sliceRows(registryB, 'ep-X')).toHaveLength(0);
      expect(latestPublishedWorldGeneration(registryB, 'ep-X')).toBeUndefined();
      expect(sliceRows(registryA, 'ep-X')).toHaveLength(1);
    });

    it('handler 门 2（真 sourceObserver）：basis 命中 → published + basis 落行 → qualifyDerived current → 改稿 → stale', async () => {
      // 门 2.5 前置（producer-proof 轮）：episode→chapter 映射 + draftSha256 提取证明——发布
      // 必须锚定真实提取前 basis（'# ten\n' 无 frontmatter → 两钟正文同一文本）。
      const doc = loadProject(PROJECT_A);
      expect(doc).not.toBeNull();
      (doc as { episode_outlines?: unknown }).episode_outlines = [
        { id: 'ep-h1', index: 0, title: '第一章' },
      ];
      (doc as { novel?: unknown }).novel = {
        chapters: [{ id: '010', title: '第十章', sort_order: 0 }],
      };
      saveProject(PROJECT_A, doc!);
      writeChapterA('010', '# ten\n');
      const ref: SourceRef = {
        work: workA,
        domain: 'chapter-file',
        sourceId: '010',
        clock: 'chapter-file-sha',
        revision: sha('# ten\n'),
      };
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h1',
              axisOutcomes: succeededAxes(),
              basis: { sourceRefs: [ref], draftSha256: sha('# ten\n') },
            },
            writes: [makeWrite('ep-h1', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: true,
        generationStatus: 'published',
        episodeId: 'ep-h1',
      });

      // basis 持久化到生成行（资格层回放比对的锚）——root 2026-10-21 post-review 合并序：
      // 锁时锚（project.yaml + 证明读章锚）**先行**，agent 提取锚（canonical 不等——无 locator）
      // 追加保留，不顶掉锁时锚。
      const record = latestPublishedWorldGeneration(registryA, 'ep-h1');
      const refs1 = record?.basis?.sourceRefs ?? [];
      expect(refs1.map((r) => `${r.domain}/${r.sourceId}`)).toEqual([
        'project-document/project.yaml',
        'chapter-file/010',
        'chapter-file/010',
      ]);
      expect(refs1[1]).toMatchObject({
        revision: sha('# ten\n'),
        locator: { kind: 'chapter-file', key: 'chapters/010.md' },
      });
      expect(record?.basis?.draftSha256).toBe(sha('# ten\n'));

      // 发布时闭包全部 current。
      const fresh = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h1' },
      });
      expect(fresh.status).toBe('current');
      expect(fresh.dependencies?.[0]?.qualification.status).toBe('current');

      // 改稿后（章文件字节变化）：产物代未变、闭包过时 → 同字节 stale dependency-not-current。
      writeChapterA('010', '# ten (edited)\n');
      const stale = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h1' },
      });
      expect(stale).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });
      expect(stale.expected?.revision).toBe(`${record?.generation}:published`);

      // 复原章字节后，**同 version** 的 project.yaml 内容变更（meta.version 未走）→ 仍过时：
      // contentHash 是内容钟——「版本号没变 ≠ 事实源没变」（ACS4 运行时检查点）。
      writeChapterA('010', '# ten\n');
      const doc2 = loadProject(PROJECT_A)!;
      (doc2 as { episode_outlines?: unknown }).episode_outlines = [
        { id: 'ep-h1', index: 0, title: '第一章（改）' },
      ];
      const beforeVersion = (doc2 as { meta?: { version?: number } }).meta?.version;
      saveProject(PROJECT_A, doc2);
      const after = loadProject(PROJECT_A)!;
      expect((after as { meta?: { version?: number } }).meta?.version).toBe(beforeVersion); // 同 version
      const yamlStale = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h1' },
      });
      expect(yamlStale).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });
    });

    it('handler 门 2：basis 漂移 → rejected 行 + membership 不变（晚到生成不得覆盖新源）', async () => {
      publishWorldGeneration(registryA, 'ep-h2', [makeWrite('ep-h2', 20, 100)], succeededAxes());
      writeChapterA('011', '# eleven\n');
      const driftedRef: SourceRef = {
        work: workA,
        domain: 'chapter-file',
        sourceId: '011',
        clock: 'chapter-file-sha',
        revision: '0'.repeat(64), // 漂移：提取后章文件已改（或 revision 本就错）
      };
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h2',
              axisOutcomes: succeededAxes(),
              basis: { sourceRefs: [driftedRef] },
            },
            writes: [makeWrite('ep-h2', 21, 70)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: false,
        generationStatus: 'rejected',
        episodeId: 'ep-h2',
      });
      expect((res.metadata as { basisDrift: string[] }).basisDrift).toHaveLength(1);

      // 生成账：gen1 published 保留（superseded 只在发布时发生）+ gen2 rejected；membership 未变。
      expect(generationRows(registryA, 'ep-h2').map((r) => [r.generation, r.status])).toEqual([
        [1, 'published'],
        [2, 'rejected'],
      ]);
      expect(sliceRows(registryA, 'ep-h2').map((r) => r.id)).toEqual(['ep-h2:20']);
      expect(patchRows(registryA, 'ep-h2:20')).toEqual([
        { path: '/hp', op: 'replace', value: '100', source: 'derived' },
      ]);
      expect(latestWorldGeneration(registryA, 'ep-h2')?.status).toBe('rejected');
      expect(latestPublishedWorldGeneration(registryA, 'ep-h2')?.generation).toBe(1);
    });

    it('handler 门 2.5（真 observer）：episode→chapter 映射命中 → basis 补全章文件+project.yaml 依赖锚 → 改稿 stale/复原 current', async () => {
      // 把集纲 + 章登记写进 PROJECT_A 文档（真 local-bff saveProject，zod defaults 填充），落章文件。
      const doc = loadProject(PROJECT_A);
      expect(doc).not.toBeNull();
      (doc as { episode_outlines?: unknown }).episode_outlines = [
        { id: 'ep-h3', index: 0, title: '第三章' },
      ];
      (doc as { novel?: unknown }).novel = {
        chapters: [{ id: '010', title: '第十章', sort_order: 0 }],
      };
      saveProject(PROJECT_A, doc!);
      writeChapterA('010', '# ten\n');

      // agent 只送提取输入锚（章文件提取时 sha）+ draftSha256 提取证明；发布时 enrichment 并入
      // 锁时锚（project.yaml + 证明读自建章锚——anchors-first，agent ref 不顶掉锚）。
      const agentRef: SourceRef = {
        work: workA,
        domain: 'chapter-file',
        sourceId: '010',
        clock: 'chapter-file-sha',
        revision: sha('# ten\n'),
      };
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h3',
              axisOutcomes: succeededAxes(),
              basis: { sourceRefs: [agentRef], draftSha256: sha('# ten\n') },
            },
            writes: [makeWrite('ep-h3', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: true,
        generationStatus: 'published',
        dependencyRefCount: 3,
      });

      // 持久化 basis：锁时锚（project.yaml + 证明读章锚）先行，agent 提取锚（canonical 不等——
      // 无 locator）追加保留；同章双 ref 对闭包校验幂等（同 revision 各自过 current 比对）。
      const record = latestPublishedWorldGeneration(registryA, 'ep-h3');
      const refs = record?.basis?.sourceRefs ?? [];
      expect(refs.map((r) => `${r.domain}/${r.sourceId}`)).toEqual([
        'project-document/project.yaml',
        'chapter-file/010',
        'chapter-file/010',
      ]);
      expect(refs[0]).toMatchObject({ clock: 'project-document-version' });
      expect(refs[1]).toMatchObject({
        revision: sha('# ten\n'),
        locator: { kind: 'chapter-file', key: 'chapters/010.md' },
      });
      expect(refs[2]).toMatchObject({ revision: sha('# ten\n') });

      // 改稿（章文件字节变化）→ 生成代闭包过时 → stale（依赖闭包含自身章，S5 前向依赖面）。
      writeChapterA('010', '# ten (edited)\n');
      const stale = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h3' },
      });
      expect(stale).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });

      // 复原（恢复原字节，非重提取）→ 闭包回到全 current——stale 是资格判定非破坏性事实。
      writeChapterA('010', '# ten\n');
      const restored = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h3' },
      });
      expect(restored.status).toBe('current');
    });

    it('门 2.5 锚回放（真 observer）：agent 不送 refs → basis 仅 handler 自建锚 → 资格 current；真改稿 → stale', async () => {
      // review Acceptance-5（root 2026-10-21 post-review）：handler 自建章锚与真 sourceObserver 的
      // 回放等价性此前只在 mock 层测过——此处真 observer、只用 handler 自建锚走完整
      // publish → qualifyDerived 闭环，钉住未来漂移。
      mapEpisode('ep-h9', '013', '第十三章');
      writeChapterA('013', '# thirteen\n');

      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h9',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha('# thirteen\n') },
            },
            writes: [makeWrite('ep-h9', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: true,
        generationStatus: 'published',
        dependencyRefCount: 2,
      });

      const record = latestPublishedWorldGeneration(registryA, 'ep-h9');
      const refs = record?.basis?.sourceRefs ?? [];
      expect(refs.map((r) => `${r.domain}/${r.sourceId}`)).toEqual([
        'project-document/project.yaml',
        'chapter-file/013',
      ]);
      expect(refs[1]).toMatchObject({
        revision: sha('# thirteen\n'),
        locator: { kind: 'chapter-file', key: 'chapters/013.md' },
      });

      // 发布时闭包全 current（handler 锚经真 observer 回放等价）。
      const fresh = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h9' },
      });
      expect(fresh.status).toBe('current');

      // 真改章（字节变化）→ 同一锚被真 observer 观测为非 current → stale。
      writeChapterA('013', '# thirteen (edited)\n');
      const stale = await qualifyDerived({
        projectPath: PROJECT_A,
        product: { work: workA, domain: 'world-generation', sourceId: 'ep-h9' },
      });
      expect(stale).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });
    });

    it('门 2.5 两钟 frontmatter 等价（生产 helper 闭环）：BOM+CRLF 保序块章 + draft=E 段剥离正文钟 → published', async () => {
      // review Blind-13/Acceptance-6（root 2026-10-21 post-review）：worldStateHandlers 内
      // CHAPTER_FILE_FRONTMATTER_SHAPE_RE 形状复制 vs shared-contracts canonical 正则——不用手写
      // 夹具钉，而由生产 helper 闭环（preserveChapterFrontmatter 保序回拼块逐字节含 BOM/CRLF +
      // stripChapterFrontmatter E 段消费形态）过真发布门；复制若与 canonical 漂移，body 钟失配
      // 本测试即红。
      mapEpisode('ep-h10', '014', '第十四章');
      // 覆写路径章文件形态：旧文件带 BOM+CRLF frontmatter，新内容 body-only → 保序块回拼在前。
      const fileContent = preserveChapterFrontmatter(
        '﻿---\r\norder: 3\r\n---\r\n',
        '# fourteen body\n',
      );
      writeChapterA('014', fileContent);
      // 链语义 draft.initial.text = E 段消费形态（canonical 剥离）；读者（readChapterSource）
      // 归一 BOM 剥 + CRLF→LF，剥离基线取同一次归一文本（与证明读同源）。
      const normalized = readChapterSource(PROJECT_A, '014');
      expect(normalized).toBeDefined();
      const draftSha = sha(stripChapterFrontmatter(normalized!));

      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h10',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: draftSha },
            },
            writes: [makeWrite('ep-h10', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      // 全文钟必不匹配（盘上有 frontmatter）——命中的正是 body 钟（等价性钉）。
      expect(res.metadata).toMatchObject({
        ok: true,
        published: true,
        generationStatus: 'published',
        episodeId: 'ep-h10',
      });
      const record = latestPublishedWorldGeneration(registryA, 'ep-h10');
      expect(record?.basis?.draftSha256).toBe(draftSha);
      const refs = record?.basis?.sourceRefs ?? [];
      expect(
        refs.some(
          (r) => r.domain === 'chapter-file' && r.sourceId === '014' && r.revision !== undefined,
        ),
      ).toBe(true);
    });

    // ── 门 2.5 producer-proof（root 2026-10-21 Outcome 2）：提取 basis 证明门 ──

    /** 单集映射 + 章文件落盘（门 2.5 前置标准形）。 */
    function mapEpisode(episodeId: string, chapterId: string, title: string): void {
      const doc = loadProject(PROJECT_A);
      expect(doc).not.toBeNull();
      (doc as { episode_outlines?: unknown }).episode_outlines = [
        { id: episodeId, index: 0, title },
      ];
      (doc as { novel?: unknown }).novel = {
        chapters: [{ id: chapterId, title: `第${chapterId}章`, sort_order: 0 }],
      };
      saveProject(PROJECT_A, doc!);
    }

    it('门 2.5：提取后来源已变更（draftSha256 两钟正文均不匹配）→ durable rejected + membership 不变', async () => {
      mapEpisode('ep-h4', '010', '第四章');
      writeChapterA('010', '# ten (edited late)\n'); // 提取后章已改（晚到结果形态）
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h4',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha('# ten\n') },
            },
            writes: [makeWrite('ep-h4', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: false,
        generationStatus: 'rejected',
        episodeId: 'ep-h4',
      });
      expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
        'draft-proof-mismatch',
      );
      // durable rejected 行 + membership 未动（发布未发生，零 slice）。
      expect(generationRows(registryA, 'ep-h4').map((r) => [r.generation, r.status])).toEqual([
        [1, 'rejected'],
      ]);
      expect(sliceRows(registryA, 'ep-h4')).toHaveLength(0);
    });

    it('门 2.5：episode→chapter 映射缺失 → rejected（不猜章，不伪造提取前 basis）', async () => {
      mapEpisode('ep-known', '010', '一'); // 请求的 episode 不在集纲
      writeChapterA('010', '# ten\n');
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-unmapped',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha('# ten\n') },
            },
            writes: [makeWrite('ep-unmapped', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: false,
        generationStatus: 'rejected',
        episodeId: 'ep-unmapped',
      });
      expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
        'chapter-mapping-missing',
      );
      expect(generationRows(registryA, 'ep-unmapped')).toEqual([
        { generation: 1, status: 'rejected', zero_event: 0 },
      ]);
    });

    it('门 2.5：basis 缺 draftSha256（提取证明缺席）→ rejected，不空转发布', async () => {
      mapEpisode('ep-h5', '010', '第五章');
      writeChapterA('010', '# ten\n');
      const res = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: { episodeId: 'ep-h5', axisOutcomes: succeededAxes(), basis: {} },
            writes: [makeWrite('ep-h5', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(res.metadata).toMatchObject({
        ok: true,
        published: false,
        generationStatus: 'rejected',
        episodeId: 'ep-h5',
      });
      expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
        'draft-proof-absent',
      );
      expect(generationRows(registryA, 'ep-h5').map((r) => r.status)).toEqual(['rejected']);
    });

    it('门 2.5：frontmatter 两钟——chain 语义（body-only）与 backfill 语义（含 frontmatter 全文）均可证明', async () => {
      const frontmatterChapter = '---\ntitle: 第十章\n---\n\n# ten\n'; // readChapterSource 归一形态（含 frontmatter）
      const bodyOnly = '\n# ten\n'; // frontmatter 剥离正文（chain 语义：accept 写 body、preserve 既有 frontmatter）

      // chain 语义：draftSha256 = 剥离正文哈希。
      mapEpisode('ep-h6', '010', '第六章');
      writeChapterA('010', frontmatterChapter);
      const chain = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h6',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha(bodyOnly) },
            },
            writes: [makeWrite('ep-h6', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(chain.metadata).toMatchObject({ ok: true, published: true, episodeId: 'ep-h6' });

      // backfill 语义：draftSha256 = 归一全文哈希（含 frontmatter）。
      mapEpisode('ep-h7', '010', '第七章');
      const backfill = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h7',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha(frontmatterChapter) },
            },
            writes: [makeWrite('ep-h7', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(backfill.metadata).toMatchObject({ ok: true, published: true, episodeId: 'ep-h7' });

      // 两代 basis 均带 proof 落行（可回放）。
      expect(latestPublishedWorldGeneration(registryA, 'ep-h6')?.basis?.draftSha256).toBe(
        sha(bodyOnly),
      );
      expect(latestPublishedWorldGeneration(registryA, 'ep-h7')?.basis?.draftSha256).toBe(
        sha(frontmatterChapter),
      );
    });

    it('门 2.5：零事件发布走同一证明门——合法空结果撤销旧 membership + zero_event 落行', async () => {
      mapEpisode('ep-h8', '010', '第八章');
      writeChapterA('010', '# ten\n');
      const first = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h8',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha('# ten\n') },
            },
            writes: [makeWrite('ep-h8', 20, 100)],
          },
          PROJECT_A,
        ),
      );
      expect(first.metadata).toMatchObject({ ok: true, published: true, episodeId: 'ep-h8' });
      expect(sliceRows(registryA, 'ep-h8')).toHaveLength(1);

      // 证明通过后的零事件发布：撤销全部旧 membership；zero_event=1 published 行（非 failed）。
      const zero = await writeWorldEventsHandler(
        handlerCtx(
          {
            generation: {
              episodeId: 'ep-h8',
              axisOutcomes: succeededAxes(),
              basis: { draftSha256: sha('# ten\n') },
            },
            writes: [],
          },
          PROJECT_A,
        ),
      );
      expect(zero.metadata).toMatchObject({ ok: true, published: true, episodeId: 'ep-h8' });
      expect(sliceRows(registryA, 'ep-h8')).toHaveLength(0);
      // gen1 随 gen2 发布翻 superseded（publish 固有语义），zero_event=1 的 gen2 是 published（非 failed）。
      expect(
        generationRows(registryA, 'ep-h8').map((r) => [r.generation, r.status, r.zero_event]),
      ).toEqual([
        [1, 'superseded', 0],
        [2, 'published', 1],
      ]);
    });
  },
);
