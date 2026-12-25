/**
 * task2 source lifecycle（2026-10-22 channel fix，blind1/2/edge3 + blind3 + edge4）：
 * 整章发布 membership 守卫 + amendment 时间移动失效 + per-write subject 归属回归测试。
 *
 * 覆盖（mirror worldGenerationPublication.test.ts 全真库 harness）：
 *   - schema superRefine（worldStateHandlers parse 前置）：重复 slice.id / write.slice.episodeId
 *     漂移 / slice-id 前缀指向他章 → parse 拒收（不进 handler = 不落 generation attempt 行）。
 *   - repo Step-0 守卫（直连 caller 面 sourceUpdateWorld / dialogueHost / workbenchEffects）：
 *     重复 slice.id、显式 episodeId 漂移、slice-id 前缀漂移、DB 现存归属（episode_id 列 /
 *     前缀解析）→ 抛错 + 整事务回滚（零 membership/生成行/patch 变更——无半拒绝状态）。
 *   - 合法路径不误伤：同章重发布（同 slice id / 换 slice）、writes=[] 零事件、他章 slice 不被动。
 *   - blind3：保留 slice 移动 story_time → 其保留 amendment patches 改挂新时间位——
 *     amendment-only subject 的 checkpoint（按旧时间折叠）必须失效（invalidFrom = min(旧,新)）；
 *     时间未移动的同章替换不失效 amendment-only checkpoint（保留原行为）。
 *   - edge4：全局身份解析后 per-write membership 重建——只在 write2 声明的 subject（出现在全局
 *     subjects 数组）不得落进 write1 的 firstSeen（first_seen_story_time = 真实首个包含它的 write）。
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  publishWorldGenerationRequestSchema,
  type SourceRef,
  type WorldGenerationWrite,
} from '@closure/shared-contracts';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-world-pub-guards',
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
  insertWorldCheckpoints,
  insertWorldSlice,
  latestPublishedWorldGeneration,
  publishWorldGeneration,
  type WorldCheckpointInsert,
} from '../main/db/worldStateRepository';
import {
  amendWorldStateHandler,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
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

function writeChapter(chapterId: string, content: string): void {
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

function succeededAxes() {
  return {
    physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    cognitive: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    emotional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    relational: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
    factional: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
  } as const;
}

function sliceIds(projectId: string): string[] {
  return (
    getDb()
      .prepare('SELECT id FROM closure_world_slice WHERE project_id = ? ORDER BY id')
      .all(projectId) as Array<{ id: string }>
  ).map((r) => r.id);
}

function generationRows(
  projectId: string,
  episodeId: string,
): Array<{ generation: number; status: string }> {
  return getDb()
    .prepare(
      'SELECT generation, status FROM closure_world_generation WHERE project_id = ? AND episode_id = ? ORDER BY generation',
    )
    .all(projectId, episodeId) as Array<{ generation: number; status: string }>;
}

/** 直插 amendment patch（发布面只需覆盖层行存在；subject 无需经生成登记——amendment-only 场景）。 */
function insertAmendmentPatch(
  projectId: string,
  sliceId: string,
  subjectId: string,
  value: number,
): void {
  getDb()
    .prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
       VALUES (?,?,?,?,?,'replace',?, 'physical', 'amendment')`,
    )
    .run(randomUUID(), sliceId, projectId, subjectId, '/hp', JSON.stringify(value));
}

function checkpointRows(projectId: string, subjectId: string): Array<{ at_story_time: number }> {
  return getDb()
    .prepare(
      'SELECT at_story_time FROM closure_world_checkpoint WHERE project_id = ? AND subject_id = ? ORDER BY at_story_time',
    )
    .all(projectId, subjectId) as Array<{ at_story_time: number }>;
}

function checkpoint(projectId: string, subjectId: string, at: number): WorldCheckpointInsert {
  return {
    subjectId,
    atStoryTime: at,
    state: { hp: 1 },
    issueCount: 0,
    patchRowidHigh: 1,
    patchCountFolded: 1,
  };
}

describe.skipIf(!sqliteUsable)('worldPublicationGuards (blind1/2/edge3 + blind3 + edge4)', () => {
  let registryA = '';

  beforeAll(() => {
    clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(PROJECT_A, { recursive: true });
    const doc = createEmptyProjectDocument('GuardA', 'novel');
    saveProject(PROJECT_A, doc);
    ensureProject({
      name: 'GuardA',
      type: 'novel',
      localFingerprint: path.resolve(PROJECT_A),
      path: path.resolve(PROJECT_A),
    });
    registryA = getProject(path.resolve(PROJECT_A))!.projectId;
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

  // ── schema superRefine（handler parse 前置门）──

  it('schema：重复 slice.id → parse 拒收（无 generation attempt 可落）', () => {
    const parsed = publishWorldGenerationRequestSchema.safeParse({
      generation: { episodeId: 'ep-1', axisOutcomes: succeededAxes() },
      writes: [makeWrite('ep-1', 20, 100), makeWrite('ep-1', 20, 100)],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}:${i.code}`);
      expect(issues.join('\n')).toContain('writes.1.slice.id');
    }
  });

  it('schema：write.slice.episodeId 漂移 / slice-id 前缀指向他章 → parse 拒收', () => {
    const drift = publishWorldGenerationRequestSchema.safeParse({
      generation: { episodeId: 'ep-1', axisOutcomes: succeededAxes() },
      writes: [makeWrite('ep-2', 20, 100)],
    });
    expect(drift.success).toBe(false);

    const prefixDrift = publishWorldGenerationRequestSchema.safeParse({
      generation: { episodeId: 'ep-1', axisOutcomes: succeededAxes() },
      writes: [
        {
          slice: { id: 'ep-9:20', storyTime: 20, title: 't20' }, // 无显式 episodeId，前缀指向 ep-9
          patches: [
            {
              subjectId: 'character:shen-yan',
              path: '/hp',
              op: 'replace',
              value: 1,
              axis: 'physical',
            },
          ],
          subjects: [{ id: 'character:shen-yan', type: 'character', name: '沈砚' }],
        },
      ],
    });
    expect(prefixDrift.success).toBe(false);
  });

  it('schema：合法请求（含 writes=[] 零事件 / 无 episodeId 且前缀对章）仍通过', () => {
    expect(
      publishWorldGenerationRequestSchema.safeParse({
        generation: { episodeId: 'ep-1', axisOutcomes: succeededAxes() },
        writes: [],
      }).success,
    ).toBe(true);
    expect(
      publishWorldGenerationRequestSchema.safeParse({
        generation: { episodeId: 'ep-1', axisOutcomes: succeededAxes() },
        writes: [makeWrite('ep-1', 20, 100)],
      }).success,
    ).toBe(true);
  });

  // ── repo Step-0 守卫（直连 caller 面）──

  it('repo：重复 slice.id → 抛错 + 零变更（无半 membership / 无生成行）', () => {
    expect(() =>
      publishWorldGeneration(
        registryA,
        'ep-1',
        [makeWrite('ep-1', 20, 100), makeWrite('ep-1', 20, 100)],
        succeededAxes(),
      ),
    ).toThrow(/duplicate-slice/);
    expect(generationRows(registryA, 'ep-1')).toHaveLength(0);
    expect(sliceIds(registryA)).toHaveLength(0);
  });

  it('repo：write 声明他章 episodeId → 抛错 + 零变更（含先落合法 write 的事务回滚）', () => {
    expect(() =>
      publishWorldGeneration(
        registryA,
        'ep-1',
        [makeWrite('ep-1', 20, 100), makeWrite('ep-2', 21, 70)],
        succeededAxes(),
      ),
    ).toThrow(/foreign-episode-slice/);
    // 先落合法 write 再撞守卫 → 整事务回滚（无半发布状态）。
    expect(generationRows(registryA, 'ep-1')).toHaveLength(0);
    expect(sliceIds(registryA)).toHaveLength(0);
  });

  it('repo：slice-id 前缀指向他章（无显式 episodeId）→ 抛错', () => {
    const write = makeWrite('ep-1', 20, 100);
    (write.slice as { id: string }).id = 'ep-9:20'; // 前缀漂移、episodeId 不漂
    expect(() => publishWorldGeneration(registryA, 'ep-1', [write], succeededAxes())).toThrow(
      /foreign-episode-slice-id/,
    );
    expect(generationRows(registryA, 'ep-1')).toHaveLength(0);
  });

  it('repo：DB 现存归属（他章拥有的 slice id，episode_id 列 NULL 前缀解析）→ 抛错 + 不覆写他章', () => {
    // ep-9 先发布一个**无 episode 前缀**的 slice id（episode_id 列直接登记 ep-9——前缀解析
    // 单源拿不到归属，唯一归属证据是 DB 列）。
    const ownerWrite: WorldGenerationWrite = {
      slice: { id: 'custom-slice-x', storyTime: 20, title: 't20', episodeId: 'ep-9' },
      patches: [
        {
          subjectId: 'character:shen-yan',
          path: '/hp',
          op: 'replace',
          value: 100,
          axis: 'physical',
        },
      ],
      subjects: [
        { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 20 },
      ],
    };
    publishWorldGeneration(registryA, 'ep-9', [ownerWrite], succeededAxes());
    // ep-1 的 envelope 声明同 id（无显式 episodeId、前缀解析不出）→ DB 归属守卫拒绝。
    const claim = {
      slice: { id: 'custom-slice-x', storyTime: 20, title: 't20' },
      patches: [
        {
          subjectId: 'character:shen-yan',
          path: '/hp',
          op: 'replace' as const,
          value: 1,
          axis: 'physical' as const,
        },
      ],
      subjects: [
        {
          id: 'character:shen-yan',
          type: 'character' as const,
          name: '沈砚',
          firstSeenStoryTime: 20,
        },
      ],
    };
    expect(() => publishWorldGeneration(registryA, 'ep-1', [claim], succeededAxes())).toThrow(
      /foreign-episode-slice-row/,
    );
    // 他章 membership 未被动：ep-9 的 slice/derived patch 原样，ep-1 无生成行。
    expect(sliceIds(registryA)).toEqual(['custom-slice-x']);
    expect(generationRows(registryA, 'ep-1')).toHaveLength(0);
    expect(generationRows(registryA, 'ep-9')).toEqual([{ generation: 1, status: 'published' }]);
  });

  it('repo：同章重发布与零事件不误伤（守卫只拒跨章/重复）', () => {
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 20, 100)], succeededAxes());
    // 同 slice id 重发布（同章替换）合法。
    const same = publishWorldGeneration(
      registryA,
      'ep-1',
      [makeWrite('ep-1', 20, 90)],
      succeededAxes(),
    );
    expect(same).toMatchObject({ generation: 2, status: 'published', withdrawnSliceCount: 0 });
    // 换 slice id（同章）合法。
    publishWorldGeneration(registryA, 'ep-1', [makeWrite('ep-1', 21, 80)], succeededAxes());
    // 零事件合法。
    const zero = publishWorldGeneration(registryA, 'ep-1', [], succeededAxes());
    expect(zero).toMatchObject({
      generation: 4,
      status: 'published',
      zeroEvent: true,
      withdrawnSliceCount: 1,
    });
    expect(sliceIds(registryA)).toHaveLength(0);
  });

  // ── blind3：保留 slice 移动 story_time → amendment-only subject 失效 ──

  it('amendment 移动：kept slice story_time 20→30 → amendment-only subject checkpoint（含旧位）失效', () => {
    publishWorldGeneration(registryA, 'ep-2', [makeWrite('ep-2', 20, 100)], succeededAxes());
    // amendment-only subject：只出现在覆盖层（生成从未登记其 derived）。
    insertAmendmentPatch(registryA, 'ep-2:20', 'character:amend-only', 50);
    // 其 checkpoint 按旧时间位折叠：15 / 20（旧位含）+ 30（新位亦已存在）。
    insertWorldCheckpoints(registryA, [
      checkpoint(registryA, 'character:amend-only', 15),
      checkpoint(registryA, 'character:amend-only', 20),
      checkpoint(registryA, 'character:amend-only', 30),
      // 对照：另一 subject（derived 面）与另一章（不相关）不受本失效影响。
      checkpoint(registryA, 'character:unrelated', 20),
    ]);

    // 重发布：保留同一 slice id（keep 集），storyTime 移到 30。
    const moved = publishWorldGeneration(
      registryA,
      'ep-2',
      [
        {
          slice: { id: 'ep-2:20', storyTime: 30, title: 't30', episodeId: 'ep-2' },
          patches: [
            {
              subjectId: 'character:shen-yan',
              path: '/hp',
              op: 'replace',
              value: 100,
              axis: 'physical',
            },
          ],
          subjects: [
            { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 30 },
          ],
        },
      ],
      succeededAxes(),
    );
    expect(moved).toMatchObject({ generation: 2, status: 'published', withdrawnSliceCount: 0 });

    // amendment 行随 slice 保留（改挂新时间位——slice 行 story_time 已 30）。
    const sliceRow = getDb()
      .prepare('SELECT story_time FROM closure_world_slice WHERE project_id = ? AND id = ?')
      .get(registryA, 'ep-2:20') as { story_time: number };
    expect(sliceRow.story_time).toBe(30);

    // amendment-only subject 的 checkpoint：invalidFrom = min(20, 30) = 20 → >= 20 全失效，
    // 仅 < 20（15）存留。时间移动使旧位折叠态失真——这正是 blind3。
    expect(checkpointRows(registryA, 'character:amend-only')).toEqual([{ at_story_time: 15 }]);
    // 无关 subject 不被误伤。
    expect(checkpointRows(registryA, 'character:unrelated')).toEqual([{ at_story_time: 20 }]);
  });

  it('amendment 未移动：同章替换（story_time 不变）不失效 amendment-only checkpoint（保留原行为）', () => {
    publishWorldGeneration(registryA, 'ep-3', [makeWrite('ep-3', 20, 100)], succeededAxes());
    insertAmendmentPatch(registryA, 'ep-3:20', 'character:amend-only', 50);
    insertWorldCheckpoints(registryA, [checkpoint(registryA, 'character:amend-only', 20)]);

    const same = publishWorldGeneration(
      registryA,
      'ep-3',
      [makeWrite('ep-3', 20, 100)],
      succeededAxes(),
    );
    expect(same).toMatchObject({ generation: 2, withdrawnSliceCount: 0 });
    // 时间未移动 → amendment-only checkpoint 不失效。
    expect(checkpointRows(registryA, 'character:amend-only')).toEqual([{ at_story_time: 20 }]);
  });

  // ── edge4：全局身份解析后 per-write membership ──

  it('per-write firstSeen：只在 write2 声明的 subject 不落 write1 的 firstSeen', async () => {
    // 真 handler 路径（真 sourceObserver basis 门）——mirror worldGenerationPublication 门 2 harness。
    const doc = loadProject(PROJECT_A);
    expect(doc).not.toBeNull();
    (doc as { episode_outlines?: unknown }).episode_outlines = [
      { id: 'ep-h1', index: 0, title: '第一章' },
    ];
    (doc as { novel?: unknown }).novel = {
      chapters: [{ id: '010', title: '第十章', sort_order: 0 }],
    };
    saveProject(PROJECT_A, doc!);
    writeChapter('010', '# ten\n');

    const sha = (content: string): string =>
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('node:crypto').createHash('sha256').update(content, 'utf-8').digest('hex');
    const docRow = getProject(path.resolve(PROJECT_A))!;
    const loaded = loadProject(PROJECT_A)!;
    const work = {
      namespace: 'project' as const,
      workId: (loaded as { meta: { id: string } }).meta.id,
      registryId: docRow.projectId,
    };
    const ref: SourceRef = {
      work,
      domain: 'chapter-file',
      sourceId: '010',
      clock: 'chapter-file-sha',
      revision: sha('# ten\n'),
    };

    // write1（T10）：shen-yan；write2（T20）：ling-xue（只在 write2 的 subjects/patches 声明，
    // 但经全局 subjects 数组传递——旧实现把全局聚合 subjects 发给每个 write）。
    const write1: WorldGenerationWrite = {
      slice: { id: 'ep-h1:10', storyTime: 10, title: 't10', episodeId: 'ep-h1' },
      patches: [
        {
          subjectId: 'character:shen-yan',
          path: '/hp',
          op: 'replace',
          value: 100,
          axis: 'physical',
        },
      ],
      subjects: [
        { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 10 },
      ],
    };
    const write2: WorldGenerationWrite = {
      slice: { id: 'ep-h1:20', storyTime: 20, title: 't20', episodeId: 'ep-h1' },
      patches: [
        {
          subjectId: 'character:ling-xue',
          path: '/mp',
          op: 'replace',
          value: 80,
          axis: 'cognitive',
        },
      ],
      subjects: [
        { id: 'character:ling-xue', type: 'character', name: '凌雪', firstSeenStoryTime: 20 },
      ],
    };

    const res = await writeWorldEventsHandler({
      params: {
        generation: {
          episodeId: 'ep-h1',
          axisOutcomes: succeededAxes(),
          basis: { sourceRefs: [ref], draftSha256: sha('# ten\n') },
        },
        writes: [write1, write2],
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

    // firstSeen 语义：ling-xue 首次出现在 T20 的 write（不因全局聚合被记到 T10 / 不进 ep-h1:10）。
    const subjectRow = getDb()
      .prepare(
        'SELECT first_seen_story_time FROM closure_world_subject WHERE project_id = ? AND id = ?',
      )
      .get(docRow.projectId, 'character:ling-xue') as { first_seen_story_time: number };
    expect(subjectRow.first_seen_story_time).toBe(20);
    // shen-yan 首见仍是 T10（write1）。
    const shenRow = getDb()
      .prepare(
        'SELECT first_seen_story_time FROM closure_world_subject WHERE project_id = ? AND id = ?',
      )
      .get(docRow.projectId, 'character:shen-yan') as { first_seen_story_time: number };
    expect(shenRow.first_seen_story_time).toBe(10);
    // membership 面：ling-xue 的 patch 只落 write2 的 slice。
    const lingPatches = getDb()
      .prepare(
        "SELECT slice_id FROM closure_world_patch WHERE project_id = ? AND subject_id = ? AND source = 'derived'",
      )
      .all(docRow.projectId, 'character:ling-xue') as Array<{ slice_id: string }>;
    expect(lingPatches.map((r) => r.slice_id)).toEqual(['ep-h1:20']);
    // task2 review AUD2 处置：patch-only subject（任何 subjects 数组都不声明）在请求解析即
    // invalid_params（schema 要求 patch subjectId 必须声明）——membership 半侧在当前 schema 下
    // 不可构造，outcome-2 的回归钉由上方 blind3 amendment-checkpoint 测试承担（已验证可回放敏感）。
    expect(latestPublishedWorldGeneration(docRow.projectId, 'ep-h1')?.generation).toBe(1);
  });
});

// ── gate-v2（2026-10-22，AUD1）：legacy per-slice derived 路由共用 Step-0 守卫 ──

describe.skipIf(!sqliteUsable)(
  'legacy per-slice derived 守卫（gate-v2 AUD1：与 envelope 同门，任何写入之前拒）',
  () => {
    // 独立 setup：外层 describe 的 afterAll(clean) 已清 TEST_HOME/db——本组自建（project.yaml +
    // 注册 + db），不依赖外组残留。
    beforeAll(() => {
      mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
      const doc = createEmptyProjectDocument('GuardsLegacy', 'novel');
      saveProject(PROJECT_A, doc);
      ensureProject({
        name: 'GuardsLegacy',
        type: 'novel',
        localFingerprint: path.resolve(PROJECT_A),
        path: path.resolve(PROJECT_A),
      });
      getDb();
    });

    function pid(): string {
      return getProject(path.resolve(PROJECT_A))!.projectId;
    }
    function counts(): { slice: number; patch: number; subject: number; generation: number } {
      const db = getDb();
      const n = (t: string) =>
        (db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
      return {
        slice: n('closure_world_slice'),
        patch: n('closure_world_patch'),
        subject: n('closure_world_subject'),
        generation: n('closure_world_generation'),
      };
    }
    async function legacyWrite(params: Record<string, unknown>) {
      return writeWorldEventsHandler({
        params,
        projectDir: PROJECT_A,
        sessionId: 's-legacy',
        abort: new AbortController().signal,
      });
    }
    function rejectedWith(res: { metadata?: unknown }, marker: string): void {
      expect(res.metadata).toBeDefined();
      const meta = res.metadata as { ok?: boolean; error?: string };
      expect(meta.ok).not.toBe(true);
      expect(String(meta.error ?? JSON.stringify(res.metadata))).toContain(marker);
    }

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
      writeChapter('010', '# ten\n');
    });

    it('合法同章 legacy derived 写入照常成功（既有 caller 不误伤）', async () => {
      const res = await legacyWrite({
        slice: { id: 'ep-h1:30', storyTime: 30, title: 't30', episodeId: 'ep-h1' },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 90,
            axis: 'physical',
          },
        ],
        subjects: [
          { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 30 },
        ],
      });
      expect((res.metadata as { ok?: boolean }).ok).toBe(true);
      expect(counts().slice).toBe(1);
    });

    it('显式 episodeId 跨章 → 拒，零部分落账（slice/patch/subject/generation 全零增量）', async () => {
      const before = counts();
      const res = await legacyWrite({
        // slice-id 前缀 ep-h1，但声明 episodeId ep-h2 —— 跨章 derived 请求。
        slice: { id: 'ep-h1:30', storyTime: 30, title: 't30', episodeId: 'ep-h2' },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 90,
            axis: 'physical',
          },
        ],
        subjects: [
          { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 30 },
        ],
      });
      rejectedWith(res, 'foreign-episode-slice');
      expect(counts()).toEqual(before);
    });

    it('DB 现存归属（他章 envelope 已发布）→ legacy 覆写他章 slice 拒 + 零增量', async () => {
      // ep-h2 envelope 发布 slice id 'ep-h2:5'（前缀即他章章号）。
      const sha = (content: string) =>
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('node:crypto').createHash('sha256').update(content, 'utf-8').digest('hex');
      const loaded = loadProject(PROJECT_A)!;
      const work = {
        namespace: 'project' as const,
        workId: (loaded as { meta: { id: string } }).meta.id,
        registryId: pid(),
      };
      const env = await writeWorldEventsHandler({
        params: {
          generation: {
            episodeId: 'ep-h2',
            axisOutcomes: succeededAxes(),
            basis: {
              sourceRefs: [
                {
                  work,
                  domain: 'chapter-file',
                  sourceId: '010',
                  clock: 'chapter-file-sha',
                  revision: sha('# ten\n'),
                },
              ],
              draftSha256: sha('# ten\n'),
            },
          },
          writes: [makeWrite('ep-h2', 5, 100)],
        },
        projectDir: PROJECT_A,
        sessionId: 's-env',
        abort: new AbortController().signal,
      });
      expect((env.metadata as { ok?: boolean }).ok).toBe(true);

      // legacy derived：slice id 'ep-h2:5' 声明 episodeId 'ep-h1' → 前缀即他章 → 拒。
      const before = counts();
      const res = await legacyWrite({
        slice: { id: 'ep-h2:5', storyTime: 5, title: 't5', episodeId: 'ep-h1' },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 90,
            axis: 'physical',
          },
        ],
        subjects: [
          { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 5 },
        ],
      });
      rejectedWith(res, 'foreign-episode-slice-id');
      expect(counts()).toEqual(before);
    });

    it('无前缀 id + 现存归属行 + 调用方不声明 episode → 拒（未证明归属者不得覆写他章 slice）', async () => {
      // 直接 repo 落一行 ep-h2 拥有的无前缀 slice（episode_id 列 = ep-h2）——模拟 legacy 行形态
      //（envelope schema 会拦无前缀 id，此类行只能来自历史数据/直连写入——正是行归属守卫的
      // 防御面）。
      insertWorldSlice(
        pid(),
        { id: 'weird-slice:30', storyTime: 30, title: 't30', episodeId: 'ep-h2' },
        [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 100,
            axis: 'physical',
          },
        ],
        [{ id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 30 }],
        'derived',
        true,
      );

      // legacy derived：同 id、不声明 episodeId（前缀解析也不可得）→ 行归属 ep-h2 无法证明
      // 属于本调用 → 拒（不猜测归属）。
      const before = counts();
      const res = await legacyWrite({
        slice: { id: 'weird-slice:30', storyTime: 30, title: 't30' },
        patches: [
          {
            subjectId: 'character:shen-yan',
            path: '/hp',
            op: 'replace',
            value: 90,
            axis: 'physical',
          },
        ],
        subjects: [
          { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 30 },
        ],
      });
      rejectedWith(res, 'foreign-episode-slice-row');
      expect(counts()).toEqual(before);
    });

    it('amend_world_state（作者修补层）不受此门：跨章修补按原设计放行', async () => {
      const res = await amendWorldStateHandler({
        params: {
          slice: { id: 'ep-h1:99', storyTime: 99, title: 'amend', episodeId: 'ep-h2' },
          patches: [
            {
              subjectId: 'character:shen-yan',
              path: '/hp',
              op: 'replace',
              value: 70,
              axis: 'physical',
            },
          ],
          subjects: [
            { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: 99 },
          ],
        },
        projectDir: PROJECT_A,
        sessionId: 's-amend',
        abort: new AbortController().signal,
      });
      expect((res.metadata as { ok?: boolean }).ok).toBe(true);
    });
  },
);
