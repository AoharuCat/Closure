import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  createEmptyCardSchemaSpec,
  type CardSchemaSpec,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { craftKbResetOverlayInputSchema } from '@closure/shared-contracts/server';
import {
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';

const testState = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  senderProjectById: new Map<number, string>(),
}));

const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testState.userDataDir || testState.homeDir;
      return testState.homeDir;
    },
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
}));

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: (senderId: number) => testState.senderProjectById.get(senderId),
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  registerEphemeralShowcaseProject,
} from '@closure/storage-engine/db/projectRepository';
import {
  ensureClosureEntryRatingScopeColumn,
  reindexChapter,
} from '../main/db/chapterChunkIndexer';
import { searchClosure } from '../main/db/closureRetrieval';
import {
  ensureClosureMaterialRatingScopeColumn,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import { resolveAssetCardForReadContext } from '../main/db/narrativeReadQualification';
import {
  allowPath,
  allowReadableStaticRoot,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  ShowcaseSandboxReadonlyError,
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  buildProjectChapterTrackMap,
  installShowcasePathWriteGuard,
  isShowcaseSandboxReadonlyError,
  registerShowcaseSenderProjectResolver,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { purgeShowcaseGlobalSqliteData } from '../main/ipc/showcaseSandboxIpc';
import {
  registerCraftKbAndPresetHubIpc,
  resetCraftKbOverlay,
} from '../main/ipc/craftKbAndPresetHubIpc';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { computeChapterGateFromReadContext } from '../main/ipc/toolHandlers/closureHandlers';

function bindShowcase(dir: string): void {
  const now = new Date().toISOString();
  registerEphemeralShowcaseProject({
    projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    name: '示范书',
    type: 'novel',
    localFingerprint: dir,
    path: dir,
    identityBackfillPending: false,
    createdAt: now,
    updatedAt: now,
  });
}

function writeProjectFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
}

describe('Wave A1 — Showcase Execution Policy, Dual-Track Isolation (Paths A/C/D) & Full SQLite Purge', () => {
  let rootTmp = '';
  let showcaseDir = '';
  let allAgesDir = '';
  let dualTrackDir = '';

  beforeAll(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-wave-a1-shell-'));
    testState.homeDir = path.join(rootTmp, 'home');
    testState.userDataDir = path.join(rootTmp, 'userData');
    fs.mkdirSync(testState.homeDir, { recursive: true });
    fs.mkdirSync(testState.userDataDir, { recursive: true });

    showcaseDir = path.join(rootTmp, 'showcase-00000');
    allAgesDir = path.join(rootTmp, 'proj-all-ages');
    dualTrackDir = path.join(rootTmp, 'proj-dual-track');

    writeProjectFiles(showcaseDir, {
      'project.yaml': 'meta:\n  id: showcase-demo\n  title: 示范书\n',
    });

    writeProjectFiles(allAgesDir, {
      'project.yaml': 'meta:\n  id: all-ages-1\n  title: 全龄作品\n',
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'public_serialized',
      }),
    });

    writeProjectFiles(dualTrackDir, {
      'project.yaml': [
        'meta:',
        '  id: dual-track-1',
        '  title: 双轨测试书',
        'episode_outlines:',
        '  - id: ep-12',
        '    index: 0',
        '    title: 第12章',
        '  - id: ep-12-5',
        '    index: 1',
        '    title: 第12.5章',
        '  - id: ep-if',
        '    index: 2',
        '    title: 番外IF',
        '  - id: ep-13',
        '    index: 3',
        '    title: 第13章',
        'novel:',
        '  chapters:',
        '    - id: ch-12',
        '      title: 第12章',
        '      sort_order: 0',
        '      episodeRefs: [ep-12]',
        '    - id: ch-12-5',
        '      title: 第12.5章',
        '      sort_order: 1',
        '      episodeRefs: [ep-12-5]',
        '      distributionMode: internal_unlocked',
        '      canonMemoryPolicy: facts_only_sanitized',
        '    - id: ch-if',
        '      title: 番外IF',
        '      sort_order: 2',
        '      episodeRefs: [ep-if]',
        '      distributionMode: internal_unlocked',
        '      canonMemoryPolicy: isolated_if_branch',
        '    - id: ch-13',
        '      title: 第13章',
        '      sort_order: 3',
        '      episodeRefs: [ep-13]',
        '      distributionMode: public_platform',
      ].join('\n'),
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      'settings/chapter-rule-overrides.json': JSON.stringify({
        'ch-12-5': {
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'facts_only_sanitized',
          },
        },
        'ch-if': {
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            canonMemoryPolicy: 'isolated_if_branch',
          },
        },
        'ch-13': {
          distributionPolicy: {
            distributionMode: 'public_platform',
          },
        },
      }),
      'chapters/ch-12.md': [
        '# 第12章 公开主线',
        '',
        '银质怀表在雨夜的旧街角发出清脆的滴答声，林晚收好信封，沿着石板路向灯塔方向快步走去。远处的海浪拍打防波堤，潮气裹着铁锈味扑面而来，她停在拱桥边回头确认无人尾随。',
      ].join('\n'),
      'chapters/ch-12-5.md': [
        '# 第12.5章 内部解限间章',
        '',
        '银质怀表在内部解限间章的阁楼暗室中跌落床榻，这段只属于成人解限轨道的私密章节内容绝对不可进入全龄或公开主线第13章的任何检索结果与提示词上下文。',
      ].join('\n'),
    });

    registerShowcaseSenderProjectResolver((senderId) => testState.senderProjectById.get(senderId));
    installShowcasePathWriteGuard();
  });

  beforeEach(() => {
    testState.senderProjectById.clear();
    ipcHandlers.clear();
    clearEphemeralShowcaseProject();
  });

  afterEach(() => {
    clearEphemeralShowcaseProject();
    testState.senderProjectById.clear();
  });

  afterAll(() => {
    try {
      closeDb();
    } catch {
      // ignore
    }
    if (rootTmp) {
      fs.rmSync(rootTmp, { recursive: true, force: true });
    }
  });

  it('enforces unified 00000 ShowcaseExecutionPolicy across write, billing, sender binding, and pathGuard', () => {
    bindShowcase(showcaseDir);
    allowReadableStaticRoot(showcaseDir);
    testState.senderProjectById.set(77, showcaseDir);

    const policy = resolveExecutionPolicy({ projectId: SHOWCASE_SANDBOX_PROJECT_ID });
    expect(policy.mode).toBe('showcase-readonly');
    expect(policy.reason).toBe(SHOWCASE_SANDBOX_READONLY_ERROR);

    const normalPolicy = resolveExecutionPolicy({ projectDir: allAgesDir });
    expect(normalPolicy.mode).toBe('normal');

    let caughtWrite: unknown;
    try {
      assertNotShowcaseSandboxWrite({ projectId: '00000' });
    } catch (err) {
      caughtWrite = err;
    }
    expect(caughtWrite).toBeInstanceOf(ShowcaseSandboxReadonlyError);
    expect(isShowcaseSandboxReadonlyError(caughtWrite)).toBe(true);
    expect((caughtWrite as ShowcaseSandboxReadonlyError).code).toBe(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );

    expect(() => assertNotShowcaseSandboxBilling({ event: { sender: { id: 77 } } })).toThrow(
      ShowcaseSandboxReadonlyError,
    );

    // pathGuard: 1) readableStaticRoot alone is rejected as outside writable scope
    expect(() => assertWritableSafePath(path.join(showcaseDir, 'project.yaml'))).toThrow(
      /Path outside writable scope/i,
    );
    // 2) Even if a caller mistakenly adds showcaseDir to allowPath, registerShowcaseWriteGuard still blocks it!
    allowPath(showcaseDir);
    expect(() => assertWritableSafePath(path.join(showcaseDir, 'project.yaml'))).toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );

    // Normal project passes write & billing policy checks
    expect(() => assertNotShowcaseSandboxWrite({ projectDir: allAgesDir })).not.toThrow();
    expect(() => assertNotShowcaseSandboxBilling({ projectDir: allAgesDir })).not.toThrow();
  });

  it('resolves EffectiveRatingTrack from main-process single source and overrides renderer adult spoofing (Path D)', async () => {
    expect(resolveProjectEffectiveRatingTrack(allAgesDir)).toMatchObject({
      track: 'all_ages',
      allowAdult: false,
    });
    expect(
      resolveProjectEffectiveRatingTrack(dualTrackDir, { targetChapterId: 'ch-13' }),
    ).toMatchObject({
      track: 'dual_track_public',
      allowAdult: false,
    });
    expect(
      resolveProjectEffectiveRatingTrack(dualTrackDir, { targetChapterId: 'ch-12-5' }),
    ).toMatchObject({
      track: 'dual_track_adult',
      allowAdult: true,
    });

    // craftKbResetOverlayInputSchema supports optional allowAdult (M-P2-01)
    expect(craftKbResetOverlayInputSchema.parse({ id: 'sample-doc' }).allowAdult).toBe(false);
    expect(
      craftKbResetOverlayInputSchema.parse({ id: 'sample-doc', allowAdult: true }).allowAdult,
    ).toBe(true);
    const resetRes = await resetCraftKbOverlay({ id: 'nonexistent-doc', allowAdult: true });
    expect(resetRes.removedOverlay).toBe(false);

    // Register Craft KB & Preset Hub IPC and bind sender 101 to allAgesDir, sender 102 to showcaseDir
    registerCraftKbAndPresetHubIpc();
    testState.senderProjectById.set(101, allAgesDir);
    testState.senderProjectById.set(102, showcaseDir);
    bindShowcase(showcaseDir);

    const mainFrame = { isDestroyed: () => false };
    const childFrame = { isDestroyed: () => false };
    const makeMainEvent = (senderId: number) => ({
      sender: { id: senderId, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    });
    const makeSubframeEvent = (senderId: number) => ({
      sender: { id: senderId, mainFrame, isDestroyed: () => false },
      senderFrame: childFrame,
    });

    const listDocs = ipcHandlers.get(CRAFT_KB_IPC_CHANNELS.listDocs)!;
    expect(() => listDocs(makeSubframeEvent(101), { allowAdult: true })).toThrow(
      'native IPC: untrusted-frame',
    );
    const docsRes = (await listDocs(makeMainEvent(101), { allowAdult: true })) as {
      items?: Array<{ ratingScope?: string }>;
    };
    const returnedDocs = Array.isArray(docsRes) ? docsRes : (docsRes?.items ?? []);
    expect(returnedDocs.every((doc) => doc.ratingScope !== 'adult_only')).toBe(true);

    const listPacks = ipcHandlers.get(PRESET_HUB_IPC_CHANNELS.listPacks)!;
    const packsRes = (await listPacks(makeMainEvent(101), { allowAdult: true })) as {
      items?: Array<{ adultOnly?: boolean; ratingScope?: string }>;
    };
    const returnedPacks = Array.isArray(packsRes) ? packsRes : (packsRes?.items ?? []);
    expect(
      returnedPacks.every((pack) => pack.adultOnly !== true && pack.ratingScope !== 'adult_only'),
    ).toBe(true);

    // Showcase sender blocked on Craft KB write IPC
    const saveOverlay = ipcHandlers.get(CRAFT_KB_IPC_CHANNELS.saveOverlay)!;
    expect(() => saveOverlay(makeSubframeEvent(101), { id: 'any', body: 'hack' })).toThrow(
      'native IPC: untrusted-frame',
    );
    expect(() => saveOverlay(makeMainEvent(102), { id: 'any', body: 'hack' })).toThrow(
      ShowcaseSandboxReadonlyError,
    );

    // Visual Director IPC: accepts readAnlasBalance injection and blocks subframes & 00000 writes/billing
    const readAnlasBalance = vi.fn(async () => 420);
    registerVisualDirectorIpc({ readAnlasBalance });
    const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport)!;
    await expect(
      Promise.resolve().then(() =>
        importHandler(makeSubframeEvent(101), { projectDir: allAgesDir }),
      ),
    ).rejects.toThrow('native IPC: untrusted-frame');
    await expect(
      Promise.resolve().then(() => importHandler(makeMainEvent(102), { projectDir: showcaseDir })),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
  });

  it('filters dual-track interlude chapters and adultOnly asset card fields (Path A pure gates)', () => {
    const readContext: NativeReadContext = {
      version: 1,
      projectPath: dualTrackDir,
      workId: 'dual-track-1',
      target: { kind: 'chapter', chapterId: 'ch-13', episodeId: 'ep-13' },
      h: { kind: 'chapter-bounded', targetOrdinal: 3, includeTargetPreEdit: true },
      t: { kind: 'unknown' },
      pov: { kind: 'author' },
      presentationOrder: { orderedEpisodeIds: ['ep-12', 'ep-12-5', 'ep-if', 'ep-13'] },
      contextSha256: '0'.repeat(64),
    } as unknown as NativeReadContext;

    const facts = {
      episodeOutlines: [
        { id: 'ep-12', index: 0 },
        { id: 'ep-12-5', index: 1 },
        { id: 'ep-if', index: 2 },
        { id: 'ep-13', index: 3 },
      ],
      novelChapters: [
        { id: 'ch-12', sort_order: 0, episodeRefs: ['ep-12'] },
        { id: 'ch-12-5', sort_order: 1, episodeRefs: ['ep-12-5'] },
        { id: 'ch-if', sort_order: 2, episodeRefs: ['ep-if'] },
        { id: 'ch-13', sort_order: 3, episodeRefs: ['ep-13'] },
      ],
    };

    const gate = computeChapterGateFromReadContext(readContext, facts, {
      effectiveRatingTrack: 'dual_track_public',
      chapterTrackMap: buildProjectChapterTrackMap(dualTrackDir),
    });
    expect(gate.allowedChapterIds).toContain('ch-12');
    expect(gate.allowedChapterIds).toContain('ch-13');
    expect(gate.allowedChapterIds).not.toContain('ch-12-5');
    expect(gate.allowedChapterIds).not.toContain('ch-if');

    const schema: CardSchemaSpec = {
      ...createEmptyCardSchemaSpec(),
      customCategories: [
        { id: 'custom:r18_fetish', label: '成人设定', baseType: 'character', adultOnly: true },
      ],
      customFields: [
        {
          key: 'adult_bio',
          label: '成人背景',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: true,
        },
        {
          key: 'public_bio',
          label: '公开背景',
          appliesTo: ['character'],
          control: 'text',
          promptTier: 'scene_brief',
          lockPolicy: 'unlocked',
          secretScope: 'public',
          adultOnly: false,
        },
      ],
    };

    // Entire adultOnly customCategory card is hidden on non-adult track
    const adultCategoryCard = {
      id: 'card-adult-cat',
      type: 'character',
      customCategory: 'custom:r18_fetish',
      name: '成人专属卡',
    };
    expect(
      resolveAssetCardForReadContext(adultCategoryCard, readContext, undefined, schema, {
        effectiveRatingTrack: 'dual_track_public',
      }),
    ).toBeNull();

    // Mixed card keeps public fields and strips adultOnly field on dual_track_public
    const mixedCard = {
      id: 'card-mixed',
      type: 'character',
      name: '主角',
      details: {
        public_bio: '咖啡馆侦探',
        adult_bio: '不可透出的成人设定细节',
      },
      customFields: {
        public_bio: '咖啡馆侦探',
        adult_bio: '不可透出的成人设定细节',
      },
    };
    const publicCard = resolveAssetCardForReadContext(mixedCard, readContext, undefined, schema, {
      effectiveRatingTrack: 'dual_track_public',
    });
    expect(publicCard).not.toBeNull();
    expect(JSON.stringify(publicCard)).toContain('咖啡馆侦探');
    expect(JSON.stringify(publicCard)).not.toContain('不可透出的成人设定细节');

    // Same card keeps adultOnly field on dual_track_adult
    const adultCard = resolveAssetCardForReadContext(mixedCard, readContext, undefined, schema, {
      effectiveRatingTrack: 'dual_track_adult',
    });
    expect(JSON.stringify(adultCard)).toContain('不可透出的成人设定细节');
  });

  it('migrates rating_scope columns, isolates SQLite FTS5 hits, and purges all 00000 derived rows', async () => {
    const db = getDb();
    ensureClosureEntryRatingScopeColumn(db);
    ensureClosureMaterialRatingScopeColumn(db);

    const entryCols = db.prepare('PRAGMA table_info("closure_entry")').all() as Array<{
      name: string;
    }>;
    const matCols = db.prepare('PRAGMA table_info("closure_material")').all() as Array<{
      name: string;
    }>;
    expect(entryCols.some((c) => c.name === 'rating_scope')).toBe(true);
    expect(matCols.some((c) => c.name === 'rating_scope')).toBe(true);

    // 1. Register real project & index real chapters via reindexChapter (writes physical rating_scope + source_proof_json)
    const realProjectId = ensureProject({
      name: '双轨测试书',
      type: 'novel',
      localFingerprint: dualTrackDir,
      path: dualTrackDir,
    }).projectId;
    allowPath(dualTrackDir);

    const ch12Res = await reindexChapter(realProjectId, dualTrackDir, 'ch-12', {
      resolveModel: () => null,
    });
    const ch125Res = await reindexChapter(realProjectId, dualTrackDir, 'ch-12-5', {
      resolveModel: () => null,
    });
    expect(ch12Res.outcome).toBe('written');
    expect(ch125Res.outcome).toBe('written');

    const indexedScopes = db
      .prepare(
        "SELECT chapter_id, rating_scope FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter' ORDER BY chapter_id",
      )
      .all(realProjectId) as Array<{ chapter_id: string; rating_scope: string }>;
    expect(indexedScopes).toEqual([
      { chapter_id: 'ch-12', rating_scope: 'general' },
      { chapter_id: 'ch-12-5', rating_scope: 'adult_only' },
    ]);

    const publicHits = await searchClosure(
      realProjectId,
      '银质怀表',
      { effectiveRatingTrack: 'dual_track_public', k: 10 },
      { resolveModel: () => null, resolveRerankModel: () => null },
    );
    expect(publicHits.map((h) => h.chapterId)).toEqual(['ch-12']);

    // Default omitted effectiveRatingTrack is also Fail-Closed
    const failClosedHits = await searchClosure(
      realProjectId,
      '银质怀表',
      { k: 10 },
      { resolveModel: () => null, resolveRerankModel: () => null },
    );
    expect(failClosedHits.map((h) => h.chapterId)).toEqual(['ch-12']);

    // Adult track sees both
    const adultHits = await searchClosure(
      realProjectId,
      '银质怀表',
      { effectiveRatingTrack: 'dual_track_adult', k: 10 },
      { resolveModel: () => null, resolveRerankModel: () => null },
    );
    expect(adultHits.map((h) => h.chapterId).sort()).toEqual(['ch-12', 'ch-12-5']);

    // 2. Material indexer conservative physical rating_scope classification (Path C)
    const nowIso = new Date().toISOString();
    upsertMaterialRow({
      materialId: 'mat-abcdef123456',
      scope: 'project',
      projectId: realProjectId,
      kind: 'prose',
      name: 'R18限制级参考语料',
      format: 'txt',
      provenance: {
        sourcePath: 'materials/r18-adult-reference.txt',
        via: 'manual-drop',
        extractor: 'raw',
        ingestedAt: nowIso,
        medium: 'other',
        tier: 'unspecified',
        author: null,
        lang: null,
        originDate: null,
        description: null,
        url: null,
      },
      quality: {
        ok: true,
        scanned: false,
        nonUtf8: false,
        charCount: 120,
        chapterDetection: {
          method: 'none',
          confidence: 'low',
          matchedFormats: [],
          llmCapped: false,
        },
        parseNotes: [],
      },
      chapters: [],
      chunkSpans: [],
      contentHash: `sha256:${'a'.repeat(64)}`,
      status: 'ready',
    });
    const storedAdultMat = getMaterialRow('mat-abcdef123456');
    expect(storedAdultMat?.ratingScope).toBe('adult_only');
    const rawRatingRow = db
      .prepare('SELECT rating_scope FROM closure_material WHERE material_id = ?')
      .get('mat-abcdef123456') as { rating_scope: string } | undefined;
    expect(rawRatingRow?.rating_scope).toBe('adult_only');

    // 3. Full SQLite purge cleans ALL 00000 derived rows across tables while keeping real projects intact
    db.prepare(
      `INSERT OR REPLACE INTO closure_entry
        (entry_id, project_id, entry_type, source_kind, name, body_text, visibility, status,
         summary_text, content_hash, model, dim, chapter_id, chapter_index, char_start, char_end,
         para_start, para_end, index_text, rating_scope, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
    ).run(
      '00000:ch-demo#c0',
      SHOWCASE_SANDBOX_PROJECT_ID,
      'chapter',
      'chapter',
      '示范书章',
      '示范书临时衍生数据',
      'known',
      null,
      null,
      null,
      null,
      null,
      'ch-demo',
      0,
      0,
      10,
      0,
      1,
      '示范书临时衍生数据',
      'general',
    );
    db.prepare(
      `INSERT OR REPLACE INTO closure_material
        (material_id, scope, project_id, kind, name, source_path, format, provenance_json, quality_json,
         chapters_json, chunk_spans_json, content_hash, source_byte_hash, char_count, status, rating_scope, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`,
    ).run(
      'mat-000000000001',
      'project',
      SHOWCASE_SANDBOX_PROJECT_ID,
      'prose',
      '示范书材料',
      'materials/demo.txt',
      'txt',
      '{}',
      '{}',
      '[]',
      '[]',
      'sha256:demo',
      null,
      10,
      'ready',
      'general',
    );

    purgeShowcaseGlobalSqliteData();

    const leftEntries = db
      .prepare('SELECT COUNT(*) AS cnt FROM closure_entry WHERE project_id = ?')
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
    const leftMats = db
      .prepare('SELECT COUNT(*) AS cnt FROM closure_material WHERE project_id = ?')
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
    const realEntries = db
      .prepare('SELECT COUNT(*) AS cnt FROM closure_entry WHERE project_id = ?')
      .get(realProjectId) as { cnt: number };

    expect(leftEntries.cnt).toBe(0);
    expect(leftMats.cnt).toBe(0);
    expect(realEntries.cnt).toBe(2);
  });
});
