/**
 * Round 20 Review Remediation Regression Tests (6 P1 + 4 P2 from #1152/#1153):
 * - P1-1: sceneGraphHandlers.ts runAuthorPlanRead (single-read, Fail-Closed) & runAuthorTimeQuery (workId + expectedSource CAS + post-query revalidate)
 * - P1-2: sceneGraphHandlers.ts runAuthorPlanPreview Fail-Closed when hidden adult scenes/plans exist
 * - P1-3: authorReferenceRead.ts dual-track allowAdult + adult entry/mention filtering (both public and R18 tracks)
 * - P1-4: catalogHandlers.ts get_entry uniform notFound (zero existence oracle)
 * - P1-5: packageBSourceCapture.ts dual-track target chapter block, prior-promise skip, projectionSources filtering
 * - P1-6: projectHandlers.ts memory_query future-key mapping subtree removal
 * - P2-1: catalogRepository.ts nested r18 paths & adult name markers + catalogHandlers.ts exact pagination
 * - P2-2: outlineHandlers.ts phase cumulative cursor advance & major_turning_points ref sanitization
 * - P2-3: arcLedgerHandlers.ts query_arc_summary multi-chapter all-adult span & entityId/location/quote/arcSummary filtering
 * - P2-4: cardSchemaAndGraphHandlers.ts normalized category IDs, appliesTo adult check, zero-oracle hidden node/edge ID remap
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildNativeReadContext,
  createAuthorGregorianCalendar,
  projectDocumentSchema,
  type NativeReadContext,
  type SourceRef,
} from '@closure/shared-contracts';

const testState = vi.hoisted(() => ({
  home: '',
  loadProjectOverride: null as Record<string, unknown> | null,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => testState.home,
    default: { ...actual, homedir: () => testState.home },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => testState.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    captureNativeOriginalRequestBookendForProject: vi.fn(async () => ({
      assertCurrent: () => undefined,
      assertLive: () => undefined,
      assertArchiveCurrent: () => undefined,
    })),
  };
});

vi.mock('../main/sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/sync')>();
  return {
    ...actual,
    loadProject: vi.fn(
      (projectDir: string) => testState.loadProjectOverride ?? actual.loadProject(projectDir),
    ),
    onFieldEdited: vi.fn((projectDir: string, field: string, value: unknown) => {
      const current = actual.loadProject(projectDir) as Record<string, unknown> | null;
      if (current) {
        current[field] = value;
        actual.saveProject(projectDir, current as never);
      }
    }),
  };
});

import { allowPath } from '../main/core/pathGuard';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { listAdultCatalogEntryIds, listCatalogEntries } from '../main/db/catalogRepository';
import { upsertArcSummary } from '../main/db/arcSummaryRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  cardSchemaUpdateHandler,
  relationshipGraphUpdateHandler,
  writeCardSchemaSync,
} from '../main/ipc/toolHandlers/cardSchemaAndGraphHandlers';
import { catalogEntriesHandler, getEntryHandler } from '../main/ipc/toolHandlers/catalogHandlers';
import { memoryQueryHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { outlineReadHandler } from '../main/ipc/toolHandlers/outlineHandlers';
import { sceneGraphReadHandler } from '../main/ipc/toolHandlers/sceneGraphHandlers';
import { queryArcSummaryHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { capturePackageBSourceEvidence } from '../main/narrativeTime/packageBSourceCapture';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { observeSourceLive } from '../main/fs/sourceObserver';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

let sqliteUsable = false;
{
  const probeHome = mkdtempSync(path.join(tmpdir(), 'r20-rem-probe-'));
  testState.home = probeHome;
  mkdirSync(path.join(probeHome, '.orison', 'data'), { recursive: true });
  try {
    getDb();
    sqliteUsable = true;
    closeDb();
  } catch {
    sqliteUsable = false;
  } finally {
    rmSync(probeHome, { recursive: true, force: true });
  }
}

const tempRoots: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  const root = mkdtempSync(path.join(tmpdir(), 'r20-rem-'));
  tempRoots.push(root);
  testState.home = root;
  mkdirSync(path.join(root, '.orison', 'data'), { recursive: true });
  resetSqliteVecState();
});

afterEach(() => {
  testState.loadProjectOverride = null;
  nativeDialoguePorts.readNativeReadContext = undefined;
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

interface DualFixture {
  projectDir: string;
  projectId: string | null;
  workId: string;
  doc: ReturnType<typeof projectDocumentSchema.parse>;
}

function createHybridFixture(options?: { ep3Adult?: boolean }): DualFixture {
  const projectDir = path.join(testState.home, `proj-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);

  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-1.md'),
    '# 第一章\n林青公开初遇。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-2.md'),
    '# 第二章\n魅魔夜姬R18私密章节。\n',
    'utf-8',
  );
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-3.md'),
    '# 第三章\n公开终章伏笔。\n',
    'utf-8',
  );

  writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
    'utf-8',
  );
  const overrides: Record<string, unknown> = {
    'ep-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
    'ch-2': { distributionMode: 'internal_unlocked', canonMemoryPolicy: 'isolated_if_branch' },
  };
  if (options?.ep3Adult) {
    overrides['ep-3'] = {
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'isolated_if_branch',
    };
    overrides['ch-3'] = {
      distributionMode: 'internal_unlocked',
      canonMemoryPolicy: 'isolated_if_branch',
    };
  }
  writeFileSync(
    path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
    JSON.stringify(overrides),
    'utf-8',
  );

  writeCardSchemaSync(projectDir, {
    schemaVersion: 1,
    appliedPresetIds: [],
    customCategories: [
      { id: 'cat-r18', label: '成人分类', baseType: 'character', adultOnly: true },
    ],
    customFields: [
      {
        key: 'r18Trait',
        label: '成人属性',
        appliesTo: ['character'],
        control: 'text',
        promptTier: 'core',
        lockPolicy: 'unlocked',
        secretScope: 'public',
        adultOnly: true,
      },
    ],
  });

  const base = createEmptyProjectDocument('双轨修复回归书', 'novel');
  const workId = base.meta.id;
  const domain = { workId, domainId: 'main', revision: '1' };
  const cal = createAuthorGregorianCalendar(domain, '1');
  const doc = projectDocumentSchema.parse({
    ...base,
    asset_cards: [
      { id: 'char-pub', name: '林青', type: 'character', details: { role: '主角' } },
      { id: 'char-pub-2', name: '苏晚', type: 'character', details: { role: '同伴' } },
      {
        id: 'char-r18',
        name: '魅魔夜姬',
        type: 'character',
        customCategory: 'cat-r18',
        details: { r18Trait: '暗夜秘术' },
      },
      {
        id: 'char-future',
        name: '终章黑手',
        type: 'character',
        firstAppearance: 'ep-3',
        details: { role: '幕后' },
      },
    ],
    relationship_graph: {
      nodes: [
        {
          id: 'node-pub',
          assetCardId: 'char-pub',
          label: '林青',
          type: 'character',
          locked: false,
        },
        {
          id: 'node-r18',
          assetCardId: 'char-r18',
          label: '魅魔夜姬',
          type: 'character',
          locked: false,
        },
      ],
      edges: [
        {
          id: 'edge-r18',
          from: 'node-pub',
          to: 'node-r18',
          relationType: 'custom',
          originalRelationType: '契约',
          label: 'R18隐藏线',
        },
      ],
    },
    episode_outlines: [
      { id: 'ep-1', index: 1, title: '第一集：公开初遇', summary: '林青启程' },
      { id: 'ep-2', index: 2, title: '第二集：R18里番', summary: '私密禁区' },
      { id: 'ep-3', index: 3, title: '第三集：终章', summary: '公开终章' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-1',
          title: '第一章',
          sort_order: 0,
          episodeRefs: ['ep-1'],
          sections: [{ id: 's-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: '第二章',
          sort_order: 1,
          episodeRefs: ['ep-2'],
          rating_scope: 'adult_only',
          distribution_mode: 'internal_unlocked',
          sections: [{ id: 's-2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
        },
        {
          id: 'ch-3',
          title: '第三章',
          sort_order: 2,
          episodeRefs: ['ep-3'],
          ...(options?.ep3Adult
            ? { rating_scope: 'adult_only', distribution_mode: 'internal_unlocked' }
            : {}),
          sections: [{ id: 's-3', sort_order: 0, content_file: 'chapters/ch-3.md' }],
        },
      ],
    },
    scene_graph: {
      nodes: [
        {
          id: 'sc-1',
          title: '公开开场',
          episodeId: 'ep-1',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 1 },
          timePlanRef: { planId: 'plan-pub' },
        },
        {
          id: 'sc-2',
          title: '成人私密场',
          episodeId: 'ep-2',
          storyTime: 2,
          presentationOrder: { chapter: 2, pos: 1 },
          timePlanRef: { planId: 'plan-r18' },
        },
      ],
      edges: [{ id: 'se-12', from: 'sc-1', to: 'sc-2', type: 'CAUSAL' }],
      narrativeTime: {
        workId,
        revision: '1',
        calendars: [cal],
        anchors: [
          {
            anchorId: 'anc-pub',
            revision: '1',
            domain,
            original: { text: 'Day 1', unit: 'day', precision: 'day' },
            value: { kind: 'exact', tick: '1', quantum: '1' },
          },
          {
            anchorId: 'anc-r18',
            revision: '1',
            domain,
            original: { text: 'R18 Day 2', unit: 'day', precision: 'day' },
            value: { kind: 'exact', tick: '2', quantum: '1' },
          },
        ],
        plans: [
          {
            planId: 'plan-pub',
            revision: '1',
            kind: 'point',
            original: { text: 'Day 1', unit: 'day', precision: 'day' },
            provenance: { kind: 'author-plan' },
            at: { anchorId: 'anc-pub', revision: '1' },
          },
          {
            planId: 'plan-r18',
            revision: '1',
            kind: 'point',
            original: { text: 'R18 Day 2', unit: 'day', precision: 'day' },
            provenance: { kind: 'author-plan' },
            at: { anchorId: 'anc-r18', revision: '1' },
          },
        ],
      },
    },
    promise_registry: {
      version: 1,
      promises: [
        { id: 'pm-pub', title: '公开剑意伏笔', summary: '第一章埋线', status: 'open' },
        {
          id: 'pm-r18',
          title: '成人禁区伏笔',
          summary: '第二章成人埋线',
          status: 'open',
          deadlineEpisodeId: 'ep-2',
        },
      ],
      beats: [
        {
          id: 'pb-1',
          promiseId: 'pm-pub',
          kind: 'plant',
          sceneRef: 'sc-1',
          episodeId: 'ep-1',
          note: '公开埋设',
        },
        {
          id: 'pb-2',
          promiseId: 'pm-r18',
          kind: 'plant',
          sceneRef: 'sc-2',
          episodeId: 'ep-2',
          note: '成人埋设',
        },
      ],
    },
    outline_v2: {
      phases: [
        {
          id: 'ph-1',
          title: '第一阶段',
          story_units: [{ id: 'u-1', title: '公开子单元（无估算）' }],
        },
        {
          id: 'ph-2',
          title: '第二阶段未来剧透',
          story_units: [{ id: 'u-2', title: '未来子单元' }],
        },
      ],
      major_turning_points: [
        {
          id: 'tp-mixed',
          type: 'core-anchor',
          label: '混合转折点',
        },
      ],
    },
  });
  saveProject(projectDir, doc);

  let projectId: string | null = null;
  if (sqliteUsable) {
    const reg = ensureProject({
      path: projectDir,
      name: '双轨修复回归书',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
    });
    projectId = reg.projectId;
  }
  return { projectDir, projectId, workId, doc };
}

function makeReadCtx(
  fix: DualFixture,
  opts: { mode: 'plan' | 'bounded'; targetEpisodeId?: string },
): NativeReadContext {
  const built = buildNativeReadContext({
    selection: {
      version: 1,
      hBoundary: opts.mode === 'plan' ? 'whole-book-author-plan' : 'target-chapter',
      pov: 'author',
    },
    projectPath: fix.projectDir,
    workId: fix.workId,
    sessionId: 'sess-rem',
    originalRequestId: 'req-rem',
    targetEpisodeId: opts.targetEpisodeId ?? 'ep-1',
    episodeOutlines: fix.doc.episode_outlines,
    novelChapters: fix.doc.novel!.chapters,
    characterCardIds: ['char-pub', 'char-pub-2'],
    characterSubjects: [{ cardId: 'char-pub', subjectId: 'subj-pub' }],
    storyTimeEndByEpisode: [],
    provenance: { source: 'manual-chapter', manualActionId: 'rem-test' },
    hash: sha,
  });
  if (!built.ok) throw new Error(built.reason);
  return structuredClone(built.context);
}

describe('Round 20 Review Remediation — P1-1 & P1-2 (sceneGraphHandlers authorPlans / timeQuery / planPreview)', () => {
  it('P1-1a: runAuthorPlanRead 单次读取过滤成人计划/锚点，并在 revalidate 失效时 Fail-Closed', async () => {
    const fix = createHybridFixture();
    const ctx = makeReadCtx(fix, { mode: 'plan' });
    const res = await sceneGraphReadHandler({
      params: { authorPlans: true },
      projectDir: fix.projectDir,
      sessionId: 's-1',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(res.metadata?.ok).toBe(true);
    expect(res.output).toContain('sc-1');
    expect(res.output).toContain('plan-pub');
    expect(res.output).toContain('anc-pub');
    expect(res.output).not.toContain('sc-2');
    expect(res.output).not.toContain('plan-r18');
    expect(res.output).not.toContain('anc-r18');

    // Post-read revalidate failure must refuse Fail-Closed
    let calls = 0;
    const revokingValidate = vi.fn(async () => {
      calls += 1;
      if (calls >= 3) throw new Error('scope-revoked');
    });
    const refused = await sceneGraphReadHandler({
      params: { authorPlans: true },
      projectDir: fix.projectDir,
      sessionId: 's-1',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: revokingValidate,
    });
    expect(refused.metadata?.ok).toBe(false);
    expect(refused.metadata?.code).toBe('read-context-unavailable');
  });

  it('P1-1b: runAuthorTimeQuery 公开轨恢复 workId 校验、expectedSource CAS 与查询后 revalidate', async () => {
    const fix = createHybridFixture();
    const ctx = makeReadCtx(fix, { mode: 'plan' });
    const live = observeSourceLive(fix.projectDir, {
      work: { namespace: 'project', registryId: fix.projectId ?? '00001', workId: fix.workId },
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    if (!live.ok) throw new Error(live.message);

    // 1. Wrong workId -> wrong-work
    const wrongWork = await sceneGraphReadHandler({
      params: {
        authorPlans: true,
        timeQuery: {
          workId: 'other-work',
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'sc-1' } },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-q',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(wrongWork.metadata?.ok).toBe(false);
    expect(wrongWork.metadata?.code).toBe('wrong-work');

    // 2. Stale expectedSource -> conflict
    const staleSource: SourceRef = { ...live.observation.ref, contentHash: '0'.repeat(64) };
    const staleRes = await sceneGraphReadHandler({
      params: {
        authorPlans: true,
        timeQuery: {
          workId: fix.workId,
          expectedSource: staleSource,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'sc-1' } },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-q',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(staleRes.metadata?.ok).toBe(false);
    expect(staleRes.metadata?.code).toBe('conflict');

    // 3. Post-query revalidate throw -> read-context-unavailable
    let qCalls = 0;
    const revoking = vi.fn(async () => {
      qCalls += 1;
      if (qCalls >= 3) throw new Error('revoked-after-query');
    });
    const revokedRes = await sceneGraphReadHandler({
      params: {
        authorPlans: true,
        timeQuery: {
          workId: fix.workId,
          expectedSource: live.observation.ref,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'sc-1' } },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-q',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: revoking,
    });
    expect(revokedRes.metadata?.ok).toBe(false);
    expect(revokedRes.metadata?.code).toBe('read-context-unavailable');

    // 4. Valid query succeeds for public scene & refuses/unknown for hidden adult scene
    const okRes = await sceneGraphReadHandler({
      params: {
        authorPlans: true,
        timeQuery: {
          workId: fix.workId,
          expectedSource: live.observation.ref,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'sc-1' } },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-q',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(okRes.metadata?.ok).toBe(true);
    expect(okRes.output).toContain('sc-1');
    expect(okRes.output).not.toContain('plan-r18');
    expect(okRes.output).not.toContain('anc-r18');

    const adultSceneQuery = await sceneGraphReadHandler({
      params: {
        authorPlans: true,
        timeQuery: {
          workId: fix.workId,
          expectedSource: live.observation.ref,
          query: { kind: 'resolve', target: { kind: 'scene', sceneId: 'sc-2' } },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-q',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(adultSceneQuery.output).not.toContain('plan-r18');
    expect(adultSceneQuery.output).not.toContain('anc-r18');
  });

  it('P1-2: runAuthorPlanPreview 在公开轨下存在隐藏成人计划时 Fail-Closed 拒绝，不泄露成人锚点或计数', async () => {
    const fix = createHybridFixture();
    const ctx = makeReadCtx(fix, { mode: 'plan' });
    const live = observeSourceLive(fix.projectDir, {
      work: { namespace: 'project', registryId: fix.projectId ?? '00001', workId: fix.workId },
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    if (!live.ok) throw new Error(live.message);

    const previewRes = await sceneGraphReadHandler({
      params: {
        planPreview: {
          expectedSource: live.observation.ref,
          operation: {
            kind: 'migrate-calendar',
            migration: {
              fromCalendarId: 'cal-1',
              toCalendar: { calendarId: 'cal-2', kind: 'gregorian', name: '新历' },
            },
          },
        },
      },
      projectDir: fix.projectDir,
      sessionId: 's-p',
      abort: new AbortController().signal,
      readContext: ctx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(previewRes.metadata?.ok).toBe(false);
    expect(previewRes.metadata?.code).toBe('adult-track-restricted');
    expect(previewRes.output).not.toContain('anc-r18');
    expect(previewRes.output).not.toContain('plan-r18');
  });
});

describe.skipIf(!sqliteUsable)(
  'Round 20 Review Remediation — P1-3, P1-4, P2-1 (authorReferenceRead & catalog dual-track)',
  () => {
    it('P1-4 & P2-1: nested r18 路径与成人名标 SQL 全覆盖、精准分页 total、get_entry 零存在性预言', async () => {
      const fix = createHybridFixture();
      const pid = fix.projectId!;
      const db = getDb();
      const cols = db.prepare('PRAGMA table_info(closure_entry)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'rating_scope')) {
        db.exec(
          "ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
        );
      }
      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, summary_text, status, rating_scope)
       VALUES (?, ?, ?, ?, ?, ?, 'known', ?, 'active', ?)`,
      );
      ins.run('doc-pub-1', pid, 'rule', 'setting_md', '公开规则一', '正文一', '摘要一', 'general');
      ins.run('doc-pub-2', pid, 'rule', 'setting_md', '公开规则二', '正文二', '摘要二', 'general');
      ins.run(
        'foo/r18/secret',
        pid,
        'rule',
        'setting_md',
        '嵌套R18文档',
        '秘密',
        '嵌套',
        'general',
      );
      ins.run('r18/top', pid, 'rule', 'setting_md', '顶层R18文档', '秘密', '顶层', 'general');
      ins.run('r18', pid, 'rule', 'setting_md', '裸R18文档', '秘密', '裸', 'general');
      ins.run(
        'doc-marked',
        pid,
        'rule',
        'setting_md',
        '[ADULT_ONLY] 标记文档',
        '秘密',
        '标记',
        'general',
      );
      ins.run(
        'char-r18',
        pid,
        'character',
        'asset_card',
        '魅魔夜姬',
        '{"id":"char-r18","name":"魅魔夜姬"}',
        '成人角色',
        'adult_only',
      );
      ins.run(
        'char-future',
        pid,
        'character',
        'asset_card',
        '终章黑手',
        '{"id":"char-future","name":"终章黑手","firstAppearance":"ep-3"}',
        '未来角色',
        'general',
      );

      // P2-1: SQL repository catches every r18 form & adult name marker
      const sqlPub = listCatalogEntries(pid, { offset: 0, limit: 20, allowAdult: false });
      expect(sqlPub.rows.map((r) => r.entryId).sort()).toEqual([
        'char-future',
        'doc-pub-1',
        'doc-pub-2',
      ]);
      const adultIds = listAdultCatalogEntryIds(pid);
      expect(adultIds.has('foo/r18/secret')).toBe(true);
      expect(adultIds.has('r18/top')).toBe(true);
      expect(adultIds.has('r18')).toBe(true);
      expect(adultIds.has('doc-marked')).toBe(true);
      expect(adultIds.has('char-r18')).toBe(true);

      // P2-1: Exact pagination on public chapter-bounded context (char-future also excluded -> exact total = 2)
      const boundedCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-1' });
      const okValidate = vi.fn(async () => undefined);
      const page1 = await catalogEntriesHandler({
        params: { offset: 0, limit: 1 },
        projectDir: fix.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: boundedCtx,
        validateReadContext: okValidate,
      });
      expect(page1.metadata).toMatchObject({ ok: true, total: 2, count: 1 });
      const page2 = await catalogEntriesHandler({
        params: { offset: 1, limit: 1 },
        projectDir: fix.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: boundedCtx,
        validateReadContext: okValidate,
      });
      expect(page2.metadata).toMatchObject({ ok: true, total: 2, count: 1 });
      expect(page1.output).not.toContain('嵌套R18');
      expect(page2.output).not.toContain('标记文档');

      // P1-4: Byte-identical miss template for ghost vs hidden adult vs bounded-future
      const normMiss = (output: string, id: string) => output.split(id).join('<ID>');
      const ghostRes = await getEntryHandler({
        params: { entry_id: 'ghost-404' },
        projectDir: fix.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: boundedCtx,
        validateReadContext: okValidate,
      });
      const adultRes = await getEntryHandler({
        params: { entry_id: 'char-r18' },
        projectDir: fix.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: boundedCtx,
        validateReadContext: okValidate,
      });
      const futureRes = await getEntryHandler({
        params: { entry_id: 'char-future' },
        projectDir: fix.projectDir,
        sessionId: 's-c',
        abort: new AbortController().signal,
        readContext: boundedCtx,
        validateReadContext: okValidate,
      });
      expect(ghostRes.metadata?.reason).toBe('entry_not_found');
      expect(adultRes.metadata?.reason).toBe('entry_not_found');
      expect(futureRes.metadata?.reason).toBe('entry_not_found');
      expect(normMiss(ghostRes.output, 'ghost-404')).toBe(normMiss(adultRes.output, 'char-r18'));
      expect(normMiss(ghostRes.output, 'ghost-404')).toBe(
        normMiss(futureRes.output, 'char-future'),
      );
    });

    it('P1-3: authorReferenceRead 公开轨排除成人条目/成人章提及，合法 R18 章透传 allowAdult=true', async () => {
      const fix = createHybridFixture();
      const pid = fix.projectId!;
      const db = getDb();
      const cols = db.prepare('PRAGMA table_info(closure_entry)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'rating_scope')) {
        db.exec(
          "ALTER TABLE closure_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
        );
      }
      const ins = db.prepare(
        `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, summary_text, status, rating_scope)
       VALUES (?, ?, ?, ?, ?, ?, 'known', ?, 'active', ?)`,
      );
      ins.run(
        'char-pub',
        pid,
        'character',
        'asset_card',
        '林青',
        '{"id":"char-pub","name":"林青"}',
        '公开',
        'general',
      );
      ins.run(
        'char-r18',
        pid,
        'character',
        'asset_card',
        '魅魔夜姬',
        '{"id":"char-r18","name":"魅魔夜姬"}',
        '成人',
        'adult_only',
      );

      // Public chapter (ep-1) -> excludes char-r18 via authorReferenceRead-wrapped catalogEntriesHandler
      const pubCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-1' });
      const pubRes = await catalogEntriesHandler({
        params: {},
        projectDir: fix.projectDir,
        sessionId: 's-a',
        abort: new AbortController().signal,
        readContext: pubCtx,
        validateReadContext: vi.fn(async () => undefined),
      });
      expect(pubRes.metadata?.ok).toBe(true);
      expect(pubRes.output).toContain('林青');
      expect(pubRes.output).not.toContain('魅魔夜姬');

      // Legitimate adult chapter (ep-2) -> allows char-r18 through authorReferenceRead-wrapped getEntryHandler
      const adultCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-2' });
      const adultGet = await getEntryHandler({
        params: { entry_id: 'char-r18' },
        projectDir: fix.projectDir,
        sessionId: 's-a',
        abort: new AbortController().signal,
        readContext: adultCtx,
        validateReadContext: vi.fn(async () => undefined),
      });
      expect(adultGet.metadata?.ok).toBe(true);
      expect(adultGet.output).toContain('魅魔夜姬');
    });
  },
);

describe.skipIf(!sqliteUsable)(
  'Round 20 Review Remediation — P1-5 (packageBSourceCapture dual-track)',
  () => {
    it('公开轨阻断成人目标章、过滤 whole-book projectionSources 成人结构与伏笔、并跳过成人前置章回溯', async () => {
      const fix = createHybridFixture();
      const wholeCtx = makeReadCtx(fix, { mode: 'plan' });
      const boundedEp3Ctx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-3' });

      const fakeOccurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: 'pi@1',
        callId: 'call-1',
        callIndex: 0,
        toolName: 'query_promise',
      };

      // 1. Whole-book public track requesting adult ep-2 -> blocked, AND projectionSources strips ep-2 / sc-2 / pm-r18
      nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
        status: 'qualified' as const,
        context: wholeCtx,
      }));
      const adultCap = await capturePackageBSourceEvidence({
        projectPath: fix.projectDir,
        sessionId: 'sess-rem',
        originalRequestId: 'req-rem',
        toolOccurrence: fakeOccurrence,
        episodeId: 'ep-2',
        signal: new AbortController().signal,
      });
      expect(adultCap.value.bodySource).toBeUndefined();
      expect(adultCap.value.worldSource).toBeUndefined();
      expect(adultCap.value.gaps).toContain('chapter-outside-scope-or-unavailable');
      expect(adultCap.value.projectionSources?.structure.episodes.map((e) => e.id)).toEqual([
        'ep-1',
        'ep-3',
      ]);
      expect(adultCap.value.projectionSources?.structure.graph.nodes.map((n) => n.id)).toEqual([
        'sc-1',
      ]);
      expect(adultCap.value.projectionSources?.registry.status).toBe('available');
      if (adultCap.value.projectionSources?.registry.status === 'available') {
        expect(adultCap.value.projectionSources.registry.value.promises.map((p) => p.id)).toEqual([
          'pm-pub',
        ]);
        expect(adultCap.value.projectionSources.registry.value.beats.map((b) => b.id)).toEqual([
          'pb-1',
        ]);
      }

      // 2. Bounded public ep-3 with includePriorPromises=true skips adult ep-2 (never reads ch-2.md)
      nativeDialoguePorts.readNativeReadContext = vi.fn(async () => ({
        status: 'qualified' as const,
        context: boundedEp3Ctx,
      }));
      const priorCap = await capturePackageBSourceEvidence({
        projectPath: fix.projectDir,
        sessionId: 'sess-rem',
        originalRequestId: 'req-rem',
        toolOccurrence: fakeOccurrence,
        episodeId: 'ep-3',
        includePriorPromises: true,
        signal: new AbortController().signal,
      });
      expect(priorCap.value.bodySource?.body).toContain('公开终章伏笔');
      expect(JSON.stringify(priorCap.sourceKeys)).not.toContain('ch-2');
      expect(JSON.stringify(priorCap.value)).not.toContain('R18私密章节');
    });
  },
);

describe('Round 20 Review Remediation — P1-6, P2-2, P2-3, P2-4', () => {
  it('P1-6: memory_query 整棵丢弃未来章映射键子树（不留子字段内容）', async () => {
    const fix = createHybridFixture();
    writeFileSync(
      path.join(fix.projectDir, 'story-memory.yaml'),
      [
        'episode_notes:',
        '  ep-1:',
        '    summary: 公开第一章记忆',
        '  ep-3:',
        '    summary: 终局隐藏剧透',
        '    secret_detail: 反派真实身份',
        '',
      ].join('\n'),
      'utf-8',
    );
    const boundedCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-1' });
    const res = await memoryQueryHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's-m',
      abort: new AbortController().signal,
      readContext: boundedCtx,
    });
    expect(res.metadata?.ok).toBe(true);
    expect(res.output).toContain('公开第一章记忆');
    expect(res.output).not.toContain('ep-3');
    expect(res.output).not.toContain('终局隐藏剧透');
    expect(res.output).not.toContain('反派真实身份');
  });

  it('P2-2: outline_read 子单元无 estimated_episodes 时阶段估算仍推进游标，并剥离 turning_points 未来/成人引用', async () => {
    const fix = createHybridFixture();
    testState.loadProjectOverride = {
      ...(fix.doc as unknown as Record<string, unknown>),
      outline_v2: {
        phases: [
          {
            id: 'ph-1',
            title: '第一阶段',
            estimated_episodes: 2,
            story_units: [{ id: 'u-1', title: '公开子单元（无估算）' }],
          },
          {
            id: 'ph-2',
            title: '第二阶段未来剧透',
            estimated_episodes: 2,
            story_units: [{ id: 'u-2', title: '未来子单元' }],
          },
        ],
        major_turning_points: [
          {
            id: 'tp-mixed',
            type: 'core-anchor',
            label: '混合转折点',
            episode_index: 1,
            episode_refs: ['ep-1', 'ep-2', 'ep-3'],
          },
        ],
      },
    };
    const boundedCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-1' });
    const res = await outlineReadHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's-o',
      abort: new AbortController().signal,
      readContext: boundedCtx,
    });
    expect(res.metadata?.ok).toBe(true);
    expect(res.output).toContain('第一阶段');
    expect(res.output).not.toContain('第二阶段未来剧透');
    expect(res.output).not.toContain('未来子单元');
    expect(res.output).toContain('混合转折点');
    expect(res.output).toContain('ep-1');
    expect(res.output).not.toContain('ep-2');
    expect(res.output).not.toContain('ep-3');
  });

  it('P2-3: query_arc_summary 丢弃多章全成人跨度，并过滤 findings.entityId/location/quote 与 arcSummary 成人内容', async () => {
    if (!sqliteUsable) return;
    const fix = createHybridFixture({ ep3Adult: true });
    const pid = fix.projectId!;
    const wholeCtx = makeReadCtx(fix, { mode: 'plan' });

    // Record 1: multi-chapter span [2, 3] where BOTH ep-2 & ep-3 are adult -> entire record dropped
    upsertArcSummary(pid, {
      arcRef: 'arc-multi-r18',
      arcKind: 'volume',
      auditKind: 'closure',
      fromEpisodeIndex: 2,
      toEpisodeIndex: 3,
      result: {
        arcRef: 'arc-multi-r18',
        arcKind: 'volume',
        span: { fromEpisodeIndex: 2, toEpisodeIndex: 3 },
        findings: [],
        degraded: false,
      } as never,
      tokenEstimate: 10,
    });

    // Record 2: mixed span [1, 3] with adult entityId/location/quote findings & adult characterArc
    upsertArcSummary(pid, {
      arcRef: 'arc-mixed',
      arcKind: 'volume',
      auditKind: 'closure',
      fromEpisodeIndex: 1,
      toEpisodeIndex: 3,
      result: {
        arcRef: 'arc-mixed',
        arcKind: 'volume',
        span: { fromEpisodeIndex: 1, toEpisodeIndex: 3 },
        arcSummary: {
          synopsis: '卷概要',
          lineSections: [],
          characterArcs: [
            { characterId: 'char-pub', summary: '林青成长' },
            { characterId: 'char-r18', summary: '魅魔成人弧光' },
          ],
          openThreads: ['公开悬念', '关联 ep-2 的隐秘悬念'],
        },
        findings: [
          {
            category: 'character-arc',
            route: 'defect',
            verdict: 'drifted',
            entityId: 'character:char-r18',
            entityLabel: '魅魔夜姬',
            quote: '夜姬台词',
            location: '第1章',
            explanation: '成人角色发现',
            suggestedFix: '修复',
          },
          {
            category: 'volume-arc',
            route: 'gray',
            verdict: 'under-developed',
            entityId: 'char-pub',
            entityLabel: '林青',
            quote: '此处引用第2章秘密',
            location: '第2章 第3段',
            explanation: '成人章位置发现',
            suggestedFix: '修复',
          },
          {
            category: 'volume-arc',
            route: 'gray',
            verdict: 'missing',
            entityId: 'char-pub',
            entityLabel: '林青',
            quote: '公开合理台词',
            location: '第1章 第1段',
            explanation: '公开有效发现',
            suggestedFix: '保持',
          },
        ],
        degraded: false,
      },
      tokenEstimate: 50,
    });

    const res = await queryArcSummaryHandler({
      params: {},
      projectDir: fix.projectDir,
      sessionId: 's-arc',
      abort: new AbortController().signal,
      readContext: wholeCtx,
      validateReadContext: vi.fn(async () => undefined),
    });
    expect(res.metadata?.ok).toBe(true);
    expect(res.output).not.toContain('arc-multi-r18');
    expect(res.output).toContain('arc-mixed');
    expect(res.output).toContain('findings 1');
    const serializedMeta = JSON.stringify(res.metadata);
    expect(serializedMeta).toContain('公开有效发现');
    expect(serializedMeta).toContain('林青成长');
    expect(serializedMeta).not.toContain('arc-multi-r18');
    expect(serializedMeta).not.toContain('成人角色发现');
    expect(serializedMeta).not.toContain('成人章位置发现');
    expect(serializedMeta).not.toContain('魅魔成人弧光');
    expect(serializedMeta).not.toContain('关联 ep-2 的隐秘悬念');
  });

  it('P2-4: card_schema_update 归一化校验 appliesTo 成人分类；relationship_graph_update 碰撞隐藏成人 ID 零预言重映射', async () => {
    const fix = createHybridFixture();
    const pubCtx = makeReadCtx(fix, { mode: 'bounded', targetEpisodeId: 'ep-1' });

    // card_schema_update: unnormalized appliesTo targeting adult category 'cat-r18' must fail closed
    const badField = await cardSchemaUpdateHandler({
      params: {
        actions: [
          {
            op: 'add_field',
            field: {
              key: 'probeField',
              label: '探测字段',
              appliesTo: ['  CAT-R18  '],
              control: 'text',
              promptTier: 'core',
              lockPolicy: 'unlocked',
              secretScope: 'public',
            },
          },
        ],
      },
      projectDir: fix.projectDir,
      sessionId: 's-cs',
      abort: new AbortController().signal,
      readContext: pubCtx,
    });
    expect(badField.metadata?.ok).toBe(false);
    expect(badField.metadata?.code).toBe('CARD_SCHEMA_ADULT_UNLOCK_REQUIRED');

    // relationship_graph_update: colliding explicit node/edge ID with hidden adult node-r18 / edge-r18 must NOT throw already-exists
    const addCollision = await relationshipGraphUpdateHandler({
      params: {
        actions: [
          { op: 'add_node', node: { id: 'node-r18', assetCardId: 'char-pub-2', label: '苏晚' } },
          {
            op: 'add_edge',
            edge: {
              id: 'edge-r18',
              from: 'node-pub',
              to: 'node-r18',
              relationType: 'alliance',
              label: '公开同盟',
            },
          },
        ],
      },
      projectDir: fix.projectDir,
      sessionId: 's-rg',
      abort: new AbortController().signal,
      readContext: pubCtx,
    });
    expect(addCollision.metadata?.ok).toBe(true);
    const visible = addCollision.metadata?.graph as {
      nodes: Array<{ id: string; assetCardId: string }>;
      edges: Array<{ id: string; label?: string }>;
    };
    expect(visible.nodes.some((n) => n.assetCardId === 'char-pub-2')).toBe(true);
    expect(visible.nodes.some((n) => n.id === 'node-r18')).toBe(false);
    expect(visible.edges.some((e) => e.label === '公开同盟')).toBe(true);
    expect(visible.edges.some((e) => e.id === 'edge-r18')).toBe(false);

    // Persisted adult node-r18 & edge-r18 remain completely intact on disk
    const persisted = loadProject(fix.projectDir) as {
      relationship_graph?: {
        nodes: Array<{ id: string; assetCardId: string }>;
        edges: Array<{ id: string }>;
      };
    };
    expect(
      persisted.relationship_graph?.nodes.some(
        (n) => n.id === 'node-r18' && n.assetCardId === 'char-r18',
      ),
    ).toBe(true);
    expect(persisted.relationship_graph?.edges.some((e) => e.id === 'edge-r18')).toBe(true);
  });
});
