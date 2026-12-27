import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeGroundedDrawContextCacheKey } from '@closure/creative-domains/runtime/cocreationDrawContextCache';
import {
  buildNativeReadContext,
  createDefaultWritingRulesConfig,
  projectDocumentSchema,
  type NativeReadContext,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { upsertCustomWorldTable } from '@closure/storage-engine/db/worldCustomTablesRepository';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { worldTableQueryHandler } from '../main/ipc/toolHandlers/worldStateHandlers';
import { resolveDefaultBaseStylePackForBrief } from '../main/ipc/toolHandlers/writingRulesDefaults';
import {
  initializeProjectContentModeUnlocked,
  loadProjectWritingRules,
} from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function makeReadContext(input: {
  workId: string;
  projectDir: string;
  h: NativeReadContext['h'];
  pov: NativeReadContext['pov'];
  t: NativeReadContext['t'];
  episodeId?: string;
}): NativeReadContext {
  return {
    version: 1,
    projectPath: input.projectDir,
    workId: input.workId,
    sessionId: 'sess-wave4b',
    originalRequestId: 'req-wave4b',
    target: {
      ...(input.episodeId ? { episodeId: input.episodeId } : {}),
    },
    presentationOrder: {
      orderedEpisodeIds: input.episodeId ? [input.episodeId] : [],
    },
    h: input.h,
    t: input.t,
    pov: input.pov,
    provenance: {
      source: 'sdk-nwm-index',
      indexCommitId: 'idx-wave4b',
      grantedAtMs: 1,
    },
    targetEpisodeHash: hash(input.episodeId ?? 'none'),
  } as unknown as NativeReadContext;
}

describe('Effectiveness Wave 4B regressions (EFF-03, EFF-04, EFF-05)', () => {
  let tempRoot = '';
  let projectDir = '';

  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-eff-w4b-'));
    fixture.home = tempRoot;
    mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    projectDir = path.join(tempRoot, 'book-proj');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, '.closure'), { recursive: true });
    allowPath(projectDir);
  });

  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore transient Windows cleanup locks
    }
  });

  afterAll(() => {
    fixture.home = '';
  });

  it('EFF-03: busts draw context cache key on workspace.sqlite / workspace.sqlite-wal writes, ignores retired DB names', () => {
    const baseInput = {
      projectPath: projectDir,
      targetChapterId: 'ch-01',
      effectiveRatingTrack: 'all_ages' as const,
      maxTokens: 1200,
    };

    const keyMissing = computeGroundedDrawContextCacheKey(baseInput);

    // Retired filenames must no longer participate in cache invalidation.
    writeFileSync(path.join(projectDir, '.closure', 'project.sqlite'), 'retired-project-db');
    writeFileSync(path.join(projectDir, '.closure', 'hindsight.sqlite'), 'retired-hindsight-db');
    expect(computeGroundedDrawContextCacheKey(baseInput)).toBe(keyMissing);

    const wsPath = path.join(projectDir, '.closure', 'workspace.sqlite');
    writeFileSync(wsPath, 'workspace-v1');
    const keyWsV1 = computeGroundedDrawContextCacheKey(baseInput);
    expect(keyWsV1).not.toBe(keyMissing);

    const walPath = path.join(projectDir, '.closure', 'workspace.sqlite-wal');
    writeFileSync(walPath, 'wal-frame-1');
    const keyWalV1 = computeGroundedDrawContextCacheKey(baseInput);
    expect(keyWalV1).not.toBe(keyWsV1);

    writeFileSync(walPath, 'wal-frame-2-longer');
    const keyWalV2 = computeGroundedDrawContextCacheKey(baseInput);
    expect(keyWalV2).not.toBe(keyWalV1);
  });

  it('EFF-04: allows whole-book-author-plan with unknown timeScope while enforcing non-author unknown and dual-track guards', async () => {
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Wave4BTables', 'novel'),
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: 'ch-1',
            sort_order: 0,
            sections: [{ id: 's-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
        ],
      },
      episode_outlines: [{ id: 'ep-1', index: 1, title: 'ep-1' }],
      asset_cards: [
        {
          id: 'char-adult',
          type: 'character',
          name: 'AdultOnlyCard',
          summary: 'restricted',
          tags: ['R18'],
          fields: {},
        },
      ],
    });
    writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), 'chapter one');
    saveProject(projectDir, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    const projectId = getProject(path.resolve(projectDir))!.projectId;
    getDb();

    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'public_stats',
        name: '公开属性表',
        category: 'system_panel',
        mode: 'singleton_kv',
        columns: [{ key: 'hp', label: '生命', type: 'number', defaultValue: 100 }],
      },
      [{ rowKey: 'default', values: { hp: 88 } }],
    );
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'adult_only_stats',
        name: '成人专属表',
        category: 'attribute_sheet',
        mode: 'singleton_kv',
        ownerSubjectId: 'character:char-adult',
        columns: [{ key: 'bond', label: '亲密', type: 'number', defaultValue: 1 }],
      },
      [{ rowKey: 'default', values: { bond: 99 } }],
    );

    const authorPlanUnknown = makeReadContext({
      workId: doc.meta.id,
      projectDir,
      h: { kind: 'whole-book-author-plan' },
      pov: { kind: 'author' },
      t: { kind: 'unknown', reason: 'unmapped-main-dialogue' },
    });

    const planRes = await worldTableQueryHandler({
      projectDir,
      sessionId: 's',
      params: {},
      abort: new AbortController().signal,
      readContext: authorPlanUnknown,
    });
    expect(planRes.metadata).toMatchObject({ ok: true, allowAdult: false, count: 1 });
    expect(planRes.output).toContain('88');
    expect(planRes.output).not.toContain('成人专属表');
    expect(planRes.output).not.toContain('99');

    const adultDirect = await worldTableQueryHandler({
      projectDir,
      sessionId: 's',
      params: { tableId: 'adult_only_stats' },
      abort: new AbortController().signal,
      readContext: authorPlanUnknown,
    });
    expect(adultDirect.metadata).toMatchObject({ ok: false, reason: 'table_not_found' });

    // Non-plan chapter-bounded unknown timeScope remains strictly blocked for reader/author POV.
    const readerBuilt = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader' },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 's',
      originalRequestId: 'r',
      targetEpisodeId: 'ep-1',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: [],
      characterSubjects: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm1' },
      hash,
    });
    if (!readerBuilt.ok) throw new Error(readerBuilt.reason);
    const readerRes = await worldTableQueryHandler({
      projectDir,
      sessionId: 's',
      params: {},
      abort: new AbortController().signal,
      readContext: readerBuilt.context,
    });
    expect(readerRes.metadata).toMatchObject({ ok: false, reason: 'read-context-t-unknown' });

    const chapterAuthorUnknown = makeReadContext({
      workId: doc.meta.id,
      projectDir,
      h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
      pov: { kind: 'author' },
      t: { kind: 'unknown', reason: 'missing-mapping' },
      episodeId: 'ep-1',
    });
    const chAuthorRes = await worldTableQueryHandler({
      projectDir,
      sessionId: 's',
      params: {},
      abort: new AbortController().signal,
      readContext: chapterAuthorUnknown,
    });
    expect(chAuthorRes.metadata).toMatchObject({ ok: false, reason: 'read-context-t-unknown' });
  });

  it('EFF-05: derives genre/tone-aware default baseStylePack without overwriting user-saved writing-rules.json', async () => {
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { genre: '二战黑魔少', tone: '冷峻克制', rawRequirement: 'r' },
      }),
    ).toBe('cold_sketch');
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { genre: '古风武侠', tone: '沉稳', rawRequirement: 'r' },
      }),
    ).toBe('classical_vernacular');
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { genre: '刑侦悬疑', tone: '', rawRequirement: 'r' },
      }),
    ).toBe('cinematic_tension');
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { genre: '校园轻小说群像', tone: '欢脱', rawRequirement: 'r' },
      }),
    ).toBe('light_ensemble');
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { genre: '玄幻爽文', tone: '热血', rawRequirement: 'r' },
      }),
    ).toBe('web_momentum');
    expect(
      resolveDefaultBaseStylePackForBrief({
        creative_brief: { structure_strictness: 'literary_freeform', rawRequirement: 'r' },
      }),
    ).toBe('cold_sketch');

    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('ColdWarBook', 'novel'),
      creative_brief: {
        genre: '二战奇幻',
        tone: '冷峻克制写实',
        rawRequirement: 'war drama',
      },
    });
    saveProject(projectDir, doc);

    // Uninitialized loadProjectWritingRules resolves brief-aware default.
    const virtualRules = await loadProjectWritingRules(projectDir);
    expect(virtualRules.cameraDiscipline.contextualSubPacks.baseStylePack).toBe('cold_sketch');

    // Fresh initialization writes brief-aware baseStylePack to disk.
    const initialized = initializeProjectContentModeUnlocked(projectDir, 'all_ages');
    expect(initialized.cameraDiscipline.contextualSubPacks.baseStylePack).toBe('cold_sketch');
    const savedOnDisk = JSON.parse(
      readFileSync(path.join(projectDir, 'settings', 'writing-rules.json'), 'utf-8'),
    );
    expect(savedOnDisk.cameraDiscipline.contextualSubPacks.baseStylePack).toBe('cold_sketch');

    // Explicit user preference must NEVER be overwritten on subsequent init.
    const userRules = createDefaultWritingRulesConfig({
      cameraDiscipline: { contextualSubPacks: { baseStylePack: 'web_momentum' } },
    });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify(userRules, null, 2),
    );
    const reloaded = initializeProjectContentModeUnlocked(projectDir, 'all_ages');
    expect(reloaded.cameraDiscipline.contextualSubPacks.baseStylePack).toBe('web_momentum');
  });
});
