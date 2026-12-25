import path from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  createDefaultWritingRulesConfig,
  nativeReadContextSchema,
  sceneGraphSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => {
  const root =
    process.env.NATIVE_OWNER_FOUNDATION_TEST_ROOT ?? process.env.TEMP ?? process.env.TMP ?? '/tmp';
  return { root, home: root + (process.platform === 'win32' ? '\\' : '/') + 'wave4-read-tools' };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => fixture.home };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { insertCraftTerm } from '../main/db/closureCraftTermRepository';
import { replaceDeconCanonEntries } from '../main/db/closure-canon';
import { upsertDeconJob, upsertDeconReport } from '../main/db/closure-decon';
import {
  DEFAULT_WORLD_READ_MAX_PATCHES,
  MAX_WORLD_READ_PATCHES_CAP,
  resolveEffectiveMaxPatches,
} from '../main/db/qualifiedWorldRead';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  growthCurveReadHandler,
  pacingCurveReadHandler,
} from '../main/ipc/toolHandlers/emotionCurveHandlers';
import {
  craftTermsReadHandler,
  deconCanonReadHandler,
} from '../main/ipc/toolHandlers/closureCraftHandlers';
import { initializeProjectContentModeUnlocked } from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { rmBestEffort } from './rmBestEffort';

let allAgesDir: string;
let allAgesProjectId: string;
let r18Dir: string;
let r18ProjectId: string;

function makeReadCtx(
  projectPath: string,
  workId: string,
  hKind: 'chapter-bounded' | 'whole-book-author-plan',
  povKind: 'author' | 'reader' = 'author',
  targetOrdinal = 1,
): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath,
    sessionId: 'sess-wave4',
    workId,
    originalRequestId: 'req-wave4',
    target: { episodeId: 'ep-1', targetOrdinal },
    presentationOrder: {
      orderedEpisodeIds: ['ep-0', 'ep-1', 'ep-2'],
      witnessSha256: 'a'.repeat(64),
    },
    h:
      hKind === 'whole-book-author-plan'
        ? { kind: 'whole-book-author-plan' }
        : { kind: 'chapter-bounded', targetOrdinal, includeTargetPreEdit: povKind === 'author' },
    t: { kind: 'unknown', reason: 'test' },
    pov: { kind: povKind },
    provenance: { source: 'manual-chapter', manualActionId: 'act-1' },
    contextSha256: 'a'.repeat(64),
  });
}

beforeEach(() => {
  mkdirSync(fixture.home, { recursive: true });
  getDb();

  allAgesDir = mkdtempSync(path.join(fixture.home, 'proj-all-ages-'));
  r18Dir = mkdtempSync(path.join(fixture.home, 'proj-r18-'));
  allowPath(allAgesDir);
  allowPath(r18Dir);

  const docAll = createEmptyProjectDocument('全年龄作品', 'novel');
  docAll.episode_outlines = [
    { id: 'ep-0', index: 0, title: '序章' },
    { id: 'ep-1', index: 1, title: '第一章' },
    { id: 'ep-2', index: 2, title: '第二章' },
  ] as typeof docAll.episode_outlines;
  docAll.growth_curve = [
    {
      character_id: 'hero',
      start_state: '懵懂少年',
      end_state: '全书大结局封神',
      linked_episode_ids: ['ep-0', 'ep-1', 'ep-2'],
      turning_points: [
        { turning_point: '第1章觉醒剑心', linked_episode_ids: ['ep-1'] },
        { turning_point: '第2章黑化入魔', linked_episode_ids: ['ep-2'] },
      ],
      regressions: ['动摇'],
    },
    {
      character_id: 'late-villain',
      start_state: '后期Boss',
      end_state: '陨落',
      linked_episode_ids: ['ep-2'],
      turning_points: [{ turning_point: '第2章登场', linked_episode_ids: ['ep-2'] }],
      regressions: [],
    },
  ];
  docAll.pacing_curve = {
    unit: 'episode',
    target_shape: '终局三连高潮曲线',
    risks: ['第2章容易泄气'],
    points: [
      { refId: 'ep-0', intensity: 3 },
      { refId: 'ep-1', intensity: 7 },
      { refId: 'ep-2', intensity: 10 },
    ],
  };
  docAll.scene_graph = sceneGraphSchema.parse({
    nodes: [],
    edges: [],
    lines: [],
  });
  saveProject(allAgesDir, docAll);
  allAgesProjectId = ensureProject({
    name: docAll.meta.name,
    type: 'novel',
    localFingerprint: allAgesDir,
    path: allAgesDir,
  }).projectId;

  const docR18 = createEmptyProjectDocument('成人作品', 'novel');
  saveProject(r18Dir, docR18);
  initializeProjectContentModeUnlocked(r18Dir, 'r18');
  r18ProjectId = ensureProject({
    name: docR18.meta.name,
    type: 'novel',
    localFingerprint: r18Dir,
    path: r18Dir,
  }).projectId;
});

afterEach(() => {
  closeDb();
  revokePath(allAgesDir);
  revokePath(r18Dir);
  rmBestEffort(fixture.home);
});

describe('L3/P1-5: growth_curve_read & pacing_curve_read + H/POV 裁剪', () => {
  it('growth_curve_read 在 chapter-bounded + reader 下裁剪未解锁分集和 end_state，author 全览保留完整', async () => {
    const ctxAuthor = makeReadCtx(allAgesDir, 'w-1', 'whole-book-author-plan', 'author');
    const full = await growthCurveReadHandler({
      params: {},
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: ctxAuthor,
    });
    expect(full.metadata).toMatchObject({ ok: true, count: 2, clipped: false });
    expect(full.output).toContain('全书大结局封神');

    const ctxBounded = makeReadCtx(allAgesDir, 'w-1', 'chapter-bounded', 'reader', 1);
    const clipped = await growthCurveReadHandler({
      params: {},
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: ctxBounded,
    });
    expect(clipped.metadata).toMatchObject({ ok: true, count: 1, clipped: true });
    expect(clipped.output).toContain('第1章觉醒剑心');
    expect(clipped.output).not.toContain('第2章黑化入魔');
    expect(clipped.output).not.toContain('全书大结局封神');
    expect(clipped.output).not.toContain('late-villain');
  });

  it('pacing_curve_read 按 readContext.h/pov 过滤未解锁节奏点并剔除宏观 target_shape/risks', async () => {
    const ctxBounded = makeReadCtx(allAgesDir, 'w-1', 'chapter-bounded', 'reader', 1);
    const res = await pacingCurveReadHandler({
      params: {},
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
      readContext: ctxBounded,
    });
    expect(res.metadata).toMatchObject({ ok: true, count: 2, clipped: true });
    expect(res.output).toContain('ep-1');
    expect(res.output).not.toContain('ep-2');
    expect(res.output).not.toContain('终局三连高潮曲线');
    expect(res.output).not.toContain('第2章容易泄气');
  });
});

describe('P1-5: craft_terms_read & decon_canon_read + rating_scope 隔离', () => {
  it('craft_terms_read 仅返回 active 核准术语并严格拦截 adult_only / r18- 术语泄露到全年龄/未知轨', async () => {
    insertCraftTerm({
      termId: 'term-11112222',
      category: 'qidaigan',
      name: '黄金三章留存钩子',
      status: 'active',
      mergedInto: null,
      note: '开篇强化悬念冲突',
    });
    insertCraftTerm({
      termId: 'term-33334444',
      category: 'qidaigan',
      name: '待审核钩子',
      status: 'pending',
      mergedInto: null,
      note: '未核准不得返回',
    });
    insertCraftTerm({
      termId: 'term-deadbeef',
      category: 'qidaigan',
      name: '成人专属禁忌拉扯术语',
      status: 'active',
      mergedInto: null,
      note: 'rating_scope: adult_only',
    });

    const allAgesRes = await craftTermsReadHandler({
      params: { category: 'qidaigan', limit: 50 },
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(allAgesRes.metadata).toMatchObject({ ok: true, allowAdult: false });
    expect(allAgesRes.output).toContain('黄金三章留存钩子');
    expect(allAgesRes.output).not.toContain('待审核钩子');
    expect(allAgesRes.output).not.toContain('成人专属禁忌拉扯术语');

    // 未知/缺失 projectDir 必须 fail-closed
    const unknownRes = await craftTermsReadHandler({
      params: { query: '成人', limit: 20 },
      projectDir: '',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(unknownRes.metadata).toMatchObject({ ok: true, allowAdult: false, count: 0 });
    expect(unknownRes.output).not.toContain('成人专属禁忌拉扯术语');

    // 明确成人轨可读取
    const adultRes = await craftTermsReadHandler({
      params: { query: '成人专属', limit: 20 },
      projectDir: r18Dir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(adultRes.metadata).toMatchObject({ ok: true, allowAdult: true });
    expect(adultRes.output).toContain('成人专属禁忌拉扯术语');
  });

  it('decon_canon_read 查询 closure_canon_entry 与 closure_decon_report，支持 projectId/sourceId/关键词与 rating_scope 隔离', async () => {
    const db = getDb();
    const safeJobId = 'decon-000000000001';
    const r18JobId = 'decon-abcdef012345';

    upsertDeconJob({
      jobId: safeJobId,
      materialRef: `project:${allAgesProjectId}:mat-safe001`,
      tier: 'fine',
      dimensions: ['world', 'style'],
      status: 'done',
      budget: { totalTokens: 10000, perPass: {} },
      cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: true },
      materialContentHash: 'h1',
      derivedHash: 'd1',
      error: null,
      createdAt: '2026-11-16T00:00:00Z',
      updatedAt: '2026-11-16T00:00:00Z',
    });
    replaceDeconCanonEntries(safeJobId, 'world', [
      {
        jobId: safeJobId,
        domain: 'world',
        name: '灵气潮汐体系',
        payload: { evidence: 'exact', description: '每百年涨落一次的天地灵气周期' },
        anchors: [{ chapterIndex: 1, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
        provenance: { source: 'decon', materialId: 'mat-safe001', bookTitle: '苍穹录' },
      },
    ]);
    upsertDeconReport({
      jobId: safeJobId,
      kind: 'book_reading',
      unit: 'all',
      contentMd: '# 全书读法\n节奏干脆利落，开篇三章完成世界观锚定。',
      anchors: [],
      dimension: null,
      updatedAt: '2026-11-16T00:01:00Z',
    });
    upsertDeconReport({
      jobId: safeJobId,
      kind: 'chapter_review',
      unit: 'ch:1',
      contentMd: '第一章章评：冲突立得住。',
      anchors: [],
      dimension: null,
      updatedAt: '2026-11-16T00:02:00Z',
    });
    upsertDeconReport({
      jobId: safeJobId,
      kind: 'scene_annotation',
      unit: 'scene:1',
      contentMd: '首场批注：镜头紧贴主角视觉。',
      anchors: [],
      dimension: null,
      updatedAt: '2026-11-16T00:03:00Z',
    });

    // 插入成人限域拆解材料与产物
    db.prepare(
      `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json, chapters_json, content_hash, char_count)
       VALUES (?, 'project', ?, 'prose', ?, ?, 'txt', ?, '{}', '[]', 'hr18', 100)`,
    ).run(
      'mat-r18001',
      r18ProjectId,
      '成人测试材料',
      '/tmp/r18-material.txt',
      JSON.stringify({ rating_scope: 'adult_only' }),
    );

    upsertDeconJob({
      jobId: r18JobId,
      materialRef: `project:${r18ProjectId}:mat-r18001`,
      tier: 'fine',
      dimensions: ['world'],
      status: 'done',
      budget: { totalTokens: 10000, perPass: {} },
      cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: true },
      materialContentHash: 'h2',
      derivedHash: 'd2',
      error: null,
      createdAt: '2026-11-16T00:00:00Z',
      updatedAt: '2026-11-16T00:00:00Z',
    });
    replaceDeconCanonEntries(r18JobId, 'world', [
      {
        jobId: r18JobId,
        domain: 'world',
        name: '高尺度秘密设定',
        payload: { evidence: 'exact', description: '仅成人轨可见设定' },
        anchors: [{ chapterIndex: 1, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
        provenance: {
          source: 'decon',
          materialId: 'mat-r18001',
          bookTitle: '禁忌集',
          rating_scope: 'adult_only',
        },
      },
    ]);
    upsertDeconReport({
      jobId: r18JobId,
      kind: 'book_reading',
      unit: 'all',
      contentMd: '---\nrating_scope: adult_only\n---\n成人材料深度解读。',
      anchors: [],
      dimension: null,
      updatedAt: '2026-11-16T00:04:00Z',
    });

    // 1. 全年龄检索仅命中 safe 条目，绝不泄露 adult_only
    const safeRes = await deconCanonReadHandler({
      params: { reportKinds: ['reading', 'chapters', 'scenes'] },
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(safeRes.metadata).toMatchObject({ ok: true, allowAdult: false });
    expect(safeRes.output).toContain('灵气潮汐体系');
    expect(safeRes.output).toContain('全书读法');
    expect(safeRes.output).toContain('第一章章评');
    expect(safeRes.output).toContain('首场批注');
    expect(safeRes.output).not.toContain('高尺度秘密设定');
    expect(safeRes.output).not.toContain('成人材料深度解读');

    // 2. 支持 sourceId 与 projectId + 关键词检索
    const filteredRes = await deconCanonReadHandler({
      params: { projectId: allAgesProjectId, sourceId: 'mat-safe001', query: '灵气' },
      projectDir: allAgesDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(filteredRes.metadata).toMatchObject({ ok: true, totalCanonMatched: 1 });
    expect(filteredRes.output).toContain('灵气潮汐体系');

    // 3. 成人轨可读取 adult_only 拆解产物
    const r18Res = await deconCanonReadHandler({
      params: { projectId: r18ProjectId },
      projectDir: r18Dir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(r18Res.metadata).toMatchObject({ ok: true, allowAdult: true, totalCanonMatched: 1 });
    expect(r18Res.output).toContain('高尺度秘密设定');
  });

  it('dual_track_hybrid 下通过真实 NativeReadContext.target.{chapterId,episodeId} 准确解锁 12.5 internal_unlocked 成人范围，同时对主线章节严格屏蔽', async () => {
    const dualDir = mkdtempSync(path.join(fixture.home, 'proj-dual-'));
    allowPath(dualDir);
    try {
      const docDual = createEmptyProjectDocument('双轨作品', 'novel');
      docDual.episode_outlines = [
        { id: 'ep-1', index: 0, title: '主线第1章' },
        { id: 'ep-12-5', index: 1, title: '12.5 内部番外' },
      ] as typeof docDual.episode_outlines;
      saveProject(dualDir, docDual);

      mkdirSync(path.join(dualDir, 'settings'), { recursive: true });
      writeFileSync(
        path.join(dualDir, 'settings', 'writing-rules.json'),
        JSON.stringify(
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
          null,
          2,
        ),
        'utf-8',
      );
      writeFileSync(
        path.join(dualDir, 'settings', 'chapter-rule-overrides.json'),
        JSON.stringify(
          {
            'ch-1': {
              distributionPolicy: {
                chapterKind: 'mainline',
                distributionMode: 'public_platform',
                canonMemoryPolicy: 'full_canon_merge',
              },
            },
            'ch-12-5': {
              distributionPolicy: {
                chapterKind: 'interlude_bonus',
                distributionMode: 'internal_unlocked',
                unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
                canonMemoryPolicy: 'facts_only_sanitized',
              },
            },
            'ep-12-5': {
              distributionPolicy: {
                chapterKind: 'interlude_bonus',
                distributionMode: 'internal_unlocked',
                unlockedRatingCeiling: { sex: 'S4', violence: 'V2' },
                canonMemoryPolicy: 'facts_only_sanitized',
              },
            },
          },
          null,
          2,
        ),
        'utf-8',
      );

      const dualProjectId = ensureProject({
        name: docDual.meta.name,
        type: 'novel',
        localFingerprint: dualDir,
        path: dualDir,
      }).projectId;

      insertCraftTerm({
        termId: 'term-aa11bb22',
        category: 'qidaigan',
        name: '双轨安全技法',
        status: 'active',
        mergedInto: null,
        note: '主线与番外通用',
      });
      insertCraftTerm({
        termId: 'term-cc33dd44',
        category: 'qidaigan',
        name: '双轨解限成人技法',
        status: 'active',
        mergedInto: null,
        note: 'rating_scope: adult_only',
      });

      const db = getDb();
      const safeDualJobId = 'decon-001122334455';
      const r18DualJobId = 'decon-112233445566';

      upsertDeconJob({
        jobId: safeDualJobId,
        materialRef: `project:${dualProjectId}:mat-dualsafe`,
        tier: 'fine',
        dimensions: ['world'],
        status: 'done',
        budget: { totalTokens: 10000, perPass: {} },
        cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: true },
        materialContentHash: 'hds1',
        derivedHash: 'dds1',
        error: null,
        createdAt: '2026-11-17T00:00:00Z',
        updatedAt: '2026-11-17T00:00:00Z',
      });
      replaceDeconCanonEntries(safeDualJobId, 'world', [
        {
          jobId: safeDualJobId,
          domain: 'world',
          name: '双轨公开安全拆解设定',
          payload: { evidence: 'exact', description: '公开主线可读设定' },
          anchors: [{ chapterIndex: 1, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
          provenance: { source: 'decon', materialId: 'mat-dualsafe', bookTitle: '双轨录' },
        },
      ]);

      db.prepare(
        `INSERT INTO closure_material (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json, chapters_json, content_hash, char_count)
         VALUES (?, 'project', ?, 'prose', ?, ?, 'txt', ?, '{}', '[]', 'hdr18', 100)`,
      ).run(
        'mat-dualr18',
        dualProjectId,
        '双轨成人材料',
        '/tmp/dual-r18.txt',
        JSON.stringify({ rating_scope: 'adult_only' }),
      );

      upsertDeconJob({
        jobId: r18DualJobId,
        materialRef: `project:${dualProjectId}:mat-dualr18`,
        tier: 'fine',
        dimensions: ['world'],
        status: 'done',
        budget: { totalTokens: 10000, perPass: {} },
        cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: true },
        materialContentHash: 'hdr18',
        derivedHash: 'ddr18',
        error: null,
        createdAt: '2026-11-17T00:00:00Z',
        updatedAt: '2026-11-17T00:00:00Z',
      });
      replaceDeconCanonEntries(r18DualJobId, 'world', [
        {
          jobId: r18DualJobId,
          domain: 'world',
          name: '双轨解限成人拆解设定',
          payload: { evidence: 'exact', description: '仅 12.5 internal_unlocked 可见' },
          anchors: [{ chapterIndex: 1, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
          provenance: {
            source: 'decon',
            materialId: 'mat-dualr18',
            bookTitle: '双轨番外录',
            rating_scope: 'adult_only',
          },
        },
      ]);

      const buildDualReadCtx = (target: {
        episodeId: string;
        chapterId?: string;
        targetOrdinal: number;
      }): NativeReadContext =>
        nativeReadContextSchema.parse({
          version: 1,
          projectPath: dualDir,
          sessionId: 'sess-dual',
          workId: 'w-dual',
          originalRequestId: 'req-dual',
          target,
          presentationOrder: {
            orderedEpisodeIds: ['ep-1', 'ep-12-5'],
            witnessSha256: 'b'.repeat(64),
          },
          h: {
            kind: 'chapter-bounded',
            targetOrdinal: target.targetOrdinal,
            includeTargetPreEdit: true,
          },
          t: { kind: 'unknown', reason: 'test' },
          pov: { kind: 'author' },
          provenance: { source: 'manual-chapter', manualActionId: 'act-dual' },
          contextSha256: 'c'.repeat(64),
        });

      const mainlineCtx = buildDualReadCtx({
        episodeId: 'ep-1',
        chapterId: 'ch-1',
        targetOrdinal: 0,
      });
      const unlockedByChapterCtx = buildDualReadCtx({
        episodeId: 'ep-1',
        chapterId: 'ch-12-5',
        targetOrdinal: 0,
      });
      const unlockedByEpisodeCtx = buildDualReadCtx({ episodeId: 'ep-12-5', targetOrdinal: 1 });

      // 1. 主线普通章节（public_platform）必须拦截 adult_only
      const mainlineTerms = await craftTermsReadHandler({
        params: { category: 'qidaigan', limit: 50 },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: mainlineCtx,
      });
      expect(mainlineTerms.metadata).toMatchObject({ ok: true, allowAdult: false });
      expect(mainlineTerms.output).toContain('双轨安全技法');
      expect(mainlineTerms.output).not.toContain('双轨解限成人技法');

      const mainlineDecon = await deconCanonReadHandler({
        params: { projectId: dualProjectId },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: mainlineCtx,
      });
      expect(mainlineDecon.metadata).toMatchObject({ ok: true, allowAdult: false });
      expect(mainlineDecon.output).toContain('双轨公开安全拆解设定');
      expect(mainlineDecon.output).not.toContain('双轨解限成人拆解设定');

      // 2. 12.5 internal_unlocked 章节经 readContext.target.chapterId 准确放行 adult_only
      const unlockedTermsByCh = await craftTermsReadHandler({
        params: { query: '双轨解限', limit: 20 },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: unlockedByChapterCtx,
      });
      expect(unlockedTermsByCh.metadata).toMatchObject({ ok: true, allowAdult: true });
      expect(unlockedTermsByCh.output).toContain('双轨解限成人技法');

      const unlockedDeconByCh = await deconCanonReadHandler({
        params: { projectId: dualProjectId, query: '双轨解限' },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: unlockedByChapterCtx,
      });
      expect(unlockedDeconByCh.metadata).toMatchObject({
        ok: true,
        allowAdult: true,
        totalCanonMatched: 1,
      });
      expect(unlockedDeconByCh.output).toContain('双轨解限成人拆解设定');

      // 3. 缺省 target.chapterId 时经 readContext.target.episodeId 同样准确放行
      const unlockedTermsByEp = await craftTermsReadHandler({
        params: { query: '双轨解限', limit: 20 },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: unlockedByEpisodeCtx,
      });
      expect(unlockedTermsByEp.metadata).toMatchObject({ ok: true, allowAdult: true });
      expect(unlockedTermsByEp.output).toContain('双轨解限成人技法');

      const unlockedDeconByEp = await deconCanonReadHandler({
        params: { projectId: dualProjectId, query: '双轨解限' },
        projectDir: dualDir,
        sessionId: 's-dual',
        abort: new AbortController().signal,
        readContext: unlockedByEpisodeCtx,
      });
      expect(unlockedDeconByEp.metadata).toMatchObject({
        ok: true,
        allowAdult: true,
        totalCanonMatched: 1,
      });
      expect(unlockedDeconByEp.output).toContain('双轨解限成人拆解设定');
    } finally {
      revokePath(dualDir);
    }
  });
});

describe('Task 4: maxPatches 提升至 8192 与 checkpoint 折算窗口', () => {
  it('默认 maxPatches 窗口为 8192 且按 checkpointFoldedCount 诚实折算上界，保留小显式上限语义', () => {
    expect(DEFAULT_WORLD_READ_MAX_PATCHES).toBe(8192);
    expect(resolveEffectiveMaxPatches(undefined, 1000)).toBeUndefined();
    // 显式小窗口保持原限值不被静默放大
    expect(resolveEffectiveMaxPatches(4, 1000)).toBe(4);
    expect(resolveEffectiveMaxPatches(512, 1000)).toBe(512);
    // 默认 8192 窗口可按 checkpoint 折叠量扩展，同时受 MAX_WORLD_READ_PATCHES_CAP 保护
    expect(resolveEffectiveMaxPatches(8192, 2000)).toBe(10192);
    expect(resolveEffectiveMaxPatches(8192, 100000)).toBe(MAX_WORLD_READ_PATCHES_CAP);
  });
});
