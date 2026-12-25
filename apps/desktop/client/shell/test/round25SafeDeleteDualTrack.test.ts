import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import type { DeleteImpactReport } from '@closure/shared-contracts';
import {
  createEmptyProjectDocument,
  invalidateParsedProjectDocumentCache,
  saveProject,
} from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => fixture.home,
    setPath: vi.fn(),
    getName: () => 'closure-test',
    setName: vi.fn(),
    isPackaged: false,
    getVersion: () => '0.5.0',
    requestSingleInstanceLock: () => false,
    whenReady: () => new Promise<never>(() => {}),
    on: vi.fn(),
    exit: vi.fn(),
    commandLine: { appendSwitch: vi.fn() },
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: vi.fn(),
  },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { trashItem: vi.fn(async () => undefined), openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({ default: {} }));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => null,
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    SHELL_EFFECT_EVIDENCE_ADAPTER: 'shell-effect-evidence-v1',
    classifyTool: () => 'read' as const,
    currentChainNodeScope: () => undefined,
    currentNativeChapterOperation: () => undefined,
    sanitizePersonaQuirksFromText: (text: string) => ({
      text,
      strippedCount: 0,
      matchedLabels: [],
    }),
    disposeAllSessionTranscriptSinks: vi.fn(),
    setBundledSkillsRoots: vi.fn(),
    setPromptsBaseDir: vi.fn(),
  };
});

import { closeAllDbs, getDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { bindVisualAssetUse, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { allowPath } from '../main/core/pathGuard';
import { executeChapterRollback, previewDeleteImpact } from '../main/ipc/safeDeleteCoordinator';
import {
  deleteImpactPreviewHandler,
  proposeChapterRollbackHandler,
  proposeSafeDeleteHandler,
} from '../main/ipc/toolHandlers/safeDeleteHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import { STUDIO_STATE_RELATIVE } from '../main/imageStudio/store';
import { writeCardSchemaSync } from '../main/ipc/toolHandlers/cardSchemaAndGraphHandlers';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { rmBestEffort } from './rmBestEffort';

function makeToolCtx(
  projectDir: string,
  params: Record<string, unknown>,
  readContext?: unknown,
): ToolHandlerContext {
  return {
    projectDir,
    sessionId: 'sess-r25',
    abort: new AbortController().signal,
    params,
    ...(readContext !== undefined
      ? { readContext: readContext as ToolHandlerContext['readContext'] }
      : {}),
  };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface SeededDualTrackProject {
  projectPath: string;
  projectId: string;
  publicMaterialId: string;
  adultMaterialId: string;
}

function seedDualTrackProject(
  baseDir: string,
  name: string,
  profile: 'dual_track_hybrid' | 'adult_native_r18' | 'public_serialized' = 'dual_track_hybrid',
  options?: { onlyAdultChapters?: boolean },
): SeededDualTrackProject {
  const projectPath = path.join(baseDir, name);
  mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectPath, 'settings'), { recursive: true });
  mkdirSync(path.join(projectPath, 'materials'), { recursive: true });
  mkdirSync(path.join(projectPath, 'assets', 'studio', 'r18'), { recursive: true });
  allowPath(projectPath);

  writeFileSync(
    path.join(projectPath, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
  writeCardSchemaSync(projectPath, {
    schemaVersion: 1,
    appliedPresetIds: [],
    customCategories: [
      { id: 'custom:secret_cat', label: '里分类', baseType: 'character', adultOnly: true },
    ],
    customFields: [],
  });

  const chapters: Array<Record<string, unknown>> = [];
  const episodes: Array<Record<string, unknown>> = [];

  if (!options?.onlyAdultChapters) {
    chapters.push({
      id: 'ch-001',
      title: '第一章·公开航线',
      sort_order: 1,
      status: 'draft',
      word_count: 1200,
      summary: '林青在港口启航。',
      sections: [{ id: 'sec-1', title: '正文', sort_order: 1, content_file: 'chapters/ch-001.md' }],
      episodeRefs: ['ep-1'],
    });
    episodes.push({
      id: 'ep-1',
      index: 1,
      title: '第一集·公开启航',
      status: 'drafted',
      character_progressions: [{ characterId: 'card-hero', from: '离港前', to: '启航成长' }],
    });
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-001.md'),
      '# 第一章·公开航线\n林青登船出发。\n',
      'utf8',
    );
  }

  chapters.push(
    {
      id: 'ch-002',
      title: '第二章·机密里章标题',
      sort_order: 2,
      status: 'draft',
      word_count: 1500,
      distribution_mode: 'internal_unlocked',
      summary: '林青卷入机密里章事件。',
      sections: [{ id: 'sec-2', title: '正文', sort_order: 1, content_file: 'chapters/ch-002.md' }],
      episodeRefs: ['ep-2'],
    },
    {
      id: 'ch-003',
      title: '第三章·纯前文标记里章',
      sort_order: 3,
      status: 'draft',
      word_count: 1600,
      summary: '林青出现在前文里章。',
      sections: [{ id: 'sec-3', title: '正文', sort_order: 1, content_file: 'chapters/ch-003.md' }],
      episodeRefs: ['ep-3'],
    },
  );
  episodes.push(
    {
      id: 'ep-2',
      index: 2,
      title: '第二集·机密里集',
      status: 'drafted',
      character_progressions: [{ characterId: 'card-hero', from: '隐秘前', to: '成人线推进' }],
    },
    {
      id: 'ep-3',
      index: 3,
      title: '第三集·纯前文里集',
      status: 'drafted',
      character_progressions: [{ characterId: 'card-hero', from: '前文前', to: '纯前文成人推进' }],
    },
  );

  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-002.md'),
    '---\nrating_scope: adult_only\ndistribution_mode: internal_unlocked\n---\n# 第二章·机密里章标题\n林青机密剧情。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-003.md'),
    '---\nrating_scope: adult_only\n---\n# 第三章·纯前文标记里章\n林青纯前文里章正文。\n',
    'utf8',
  );

  const doc = createEmptyProjectDocument('双轨安全删除测试书', 'novel') as any;
  doc.novel = { ...(doc.novel ?? {}), volumes: [], chapters };
  doc.episode_outlines = episodes;
  doc.asset_cards = [
    {
      id: 'card-hero',
      type: 'character',
      name: '林青',
      status: 'active',
      relationships: [],
    },
    {
      id: 'card-ally',
      type: 'character',
      name: '公开同伴阿舟',
      status: 'active',
      relationships: [{ targetId: 'card-hero', relationType: '搭档' }],
    },
    {
      id: 'card-r18',
      type: 'character',
      name: '绯樱里角色',
      status: 'active',
      locked: true,
      adultOnly: true,
      tags: ['R18'],
      relationships: [{ targetId: 'card-hero', relationType: '隐秘关系' }],
    },
    {
      id: 'card-custom-r18',
      type: 'character',
      customCategory: 'custom:secret_cat',
      name: '自定义成人卡',
      status: 'active',
      relationships: [{ targetId: 'card-hero', relationType: '自定义成人关联' }],
    },
  ];
  doc.relationship_graph = {
    nodes: [
      { id: 'node-hero', type: 'character', assetCardId: 'card-hero', label: '林青' },
      { id: 'node-ally', type: 'character', assetCardId: 'card-ally', label: '公开同伴阿舟' },
      { id: 'node-r18', type: 'character', assetCardId: 'card-r18', label: '绯樱里角色' },
    ],
    edges: [
      {
        id: 'edge-pub',
        from: 'node-ally',
        to: 'node-hero',
        relationType: 'alliance',
        label: '同行',
      },
      {
        id: 'edge-r18',
        from: 'node-r18',
        to: 'node-hero',
        relationType: 'secret',
        label: '里线纠葛',
      },
    ],
  };

  saveProject(projectPath, doc);
  invalidateParsedProjectDocumentCache(projectPath);

  const registered = ensureProject({
    localFingerprint: projectPath,
    path: projectPath,
    name: '双轨安全删除测试书',
    type: 'novel',
  });
  const projectId = registered.projectId;
  doc.meta = { ...(doc.meta ?? {}), project_id: projectId, version: 7 };
  saveProject(projectPath, doc);
  // Inject a raw-YAML `rating_scope: adult_only` card (without tags/adultOnly) directly into project.yaml
  // to verify Zod-stripped raw YAML markers are still caught by SafeDelete dual-track isolation.
  const yamlPath = path.join(projectPath, 'project.yaml');
  const rawYamlDoc = yaml.parse(readFileSync(yamlPath, 'utf8')) as any;
  rawYamlDoc.asset_cards.push({
    id: 'card-raw-scope-r18',
    type: 'character',
    name: '纯原始YAML成人卡',
    status: 'active',
    rating_scope: 'adult_only',
    relationships: [{ targetId: 'card-hero', relationType: '原始成人关联' }],
  });
  writeFileSync(yamlPath, yaml.stringify(rawYamlDoc), 'utf8');
  invalidateParsedProjectDocumentCache(projectPath);

  // Seed SQLite mentions (public chapter + adult chapters)
  const db = getDb();
  const insertMention = db.prepare(
    `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, coarse_count, source, updated_at)
     VALUES (?, ?, ?, 'present', ?, 'full', datetime('now'))`,
  );
  if (!options?.onlyAdultChapters) {
    insertMention.run(projectId, 'ch-001', 'card-hero', 3);
  }
  insertMention.run(projectId, 'ch-002', 'card-hero', 5);
  insertMention.run(projectId, 'ch-003', 'card-hero', 4);

  // Seed SQLite materials (general + adult_only)
  const insertMat = db.prepare(
    `INSERT INTO closure_material (
       material_id, scope, project_id, kind, name, source_path, format,
       provenance_json, quality_json, chapters_json, chunk_spans_json,
       content_hash, char_count, status, rating_scope, updated_at
     ) VALUES (?, 'project', ?, 'prose', ?, ?, 'md', '{}', '{}', '[]', '[]', ?, 100, 'ready', ?, datetime('now'))`,
  );
  const publicMaterialId = `mat-public-${name}`;
  const adultMaterialId = `mat-adult-${name}`;
  insertMat.run(
    publicMaterialId,
    projectId,
    '公开航海志',
    'materials/public-guide.md',
    sha256Hex('pub-mat'),
    'general',
  );
  insertMat.run(
    adultMaterialId,
    projectId,
    '里线禁忌档案',
    'materials/secret-r18-ref.md',
    sha256Hex('r18-mat'),
    'adult_only',
  );

  // Seed visual assets (general + adult_only) & Studio workbench state
  writeFileSync(
    path.join(projectPath, 'assets', 'studio', 'hero-public.png'),
    Buffer.from('png-pub'),
  );
  writeFileSync(
    path.join(projectPath, 'assets', 'studio', 'r18', 'secret-cg.png'),
    Buffer.from('png-r18'),
  );

  upsertVisualAsset({
    assetId: 'vis-public',
    projectId,
    sha256: sha256Hex('vis-public'),
    relativePath: 'assets/studio/hero-public.png',
    mimeType: 'image/png',
    byteLength: 7,
    width: 512,
    height: 512,
    ratingScope: 'general',
  });
  upsertVisualAsset({
    assetId: 'vis-adult',
    projectId,
    sha256: sha256Hex('vis-adult'),
    relativePath: 'assets/studio/r18/secret-cg.png',
    mimeType: 'image/png',
    byteLength: 7,
    width: 512,
    height: 512,
    ratingScope: 'adult_only',
  });
  bindVisualAssetUse({
    useId: 'use-pub-hero',
    projectId,
    assetId: 'vis-public',
    target: { kind: 'character-avatar', subjectId: 'card-hero', slot: 'avatar' },
  });
  bindVisualAssetUse({
    useId: 'use-pub-on-r18',
    projectId,
    assetId: 'vis-public',
    target: { kind: 'character-portrait', subjectId: 'card-r18', slot: 'portrait' },
  });
  bindVisualAssetUse({
    useId: 'use-adult-on-hero',
    projectId,
    assetId: 'vis-adult',
    target: { kind: 'character-portrait', subjectId: 'card-hero', slot: 'portrait' },
  });

  writeFileSync(
    path.join(projectPath, STUDIO_STATE_RELATIVE),
    JSON.stringify({
      format: 1,
      novelId: doc.meta.id ?? 'novel-r25',
      registryId: projectId,
      revision: 1,
      workbench: { version: 2, activeTabId: 't1', tabs: [] },
      versions: [],
      media: [
        {
          assetId: 'vis-public',
          version: 1,
          novelId: doc.meta.id ?? 'novel-r25',
          registryId: projectId,
          relativePath: 'assets/studio/hero-public.png',
          sha256: sha256Hex('vis-public'),
          mimeType: 'image/png',
          width: 512,
          height: 512,
          provenance: {
            kind: 'import',
            sourceName: 'hero-public.png',
            receivedAt: '2026-11-27T00:00:00Z',
            upstreamVersionId: null,
          },
          stage: 'bound',
          error: null,
        },
        {
          assetId: 'vis-adult',
          version: 1,
          novelId: doc.meta.id ?? 'novel-r25',
          registryId: projectId,
          relativePath: 'assets/studio/r18/secret-cg.png',
          sha256: sha256Hex('vis-adult'),
          mimeType: 'image/png',
          width: 512,
          height: 512,
          ratingScope: 'adult_only',
          provenance: {
            kind: 'import',
            sourceName: 'secret-cg.png',
            receivedAt: '2026-11-27T00:00:00Z',
            upstreamVersionId: null,
          },
          stage: 'bound',
          error: null,
        },
      ],
      uses: [
        {
          assetId: 'vis-public',
          revision: 1,
          target: { kind: 'character-avatar', subjectId: 'card-hero', slot: 'avatar' },
        },
        {
          assetId: 'vis-public',
          revision: 1,
          target: { kind: 'character-portrait', subjectId: 'card-r18', slot: 'portrait' },
        },
        {
          assetId: 'vis-adult',
          revision: 1,
          target: { kind: 'character-portrait', subjectId: 'card-hero', slot: 'portrait' },
        },
      ],
    }),
    'utf8',
  );

  // Seed deep inquiry runs & reading sessions (public + adult)
  const store = getDeepInquiryStore(projectPath);
  const insertRun = (
    runId: string,
    title: string,
    narrative: string,
    cfgExtra: Record<string, unknown>,
  ) => {
    store.insertRun({
      summary: {
        runId,
        projectPath,
        slug: `20261127-${runId}`,
        mode: 'research',
        title,
        rootQuestion: `${title}问题`,
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: `research/20261127-${runId}`,
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        ...cfgExtra,
      },
    });
    store.updateRun(runId, { narrativeReportMarkdown: narrative });
  };
  insertRun('run-public', '公开航线推演', '# 公开报告\n港口贸易结构。', { asOfEpisodeId: 'ep-1' });
  insertRun('run-adult', '机密成人深研', '# 里线报告\n<adult_only>SECRET_INQUIRY</adult_only>', {
    povCharacterId: 'card-r18',
  });

  store.insertReadingSession({
    sessionId: 'read-public',
    projectPath,
    slug: '20261127-rp',
    title: '公开共读笔记',
    docIds: ['materials/public-guide.md'],
    status: 'active',
    turnCount: 1,
    artifactDirRelPath: 'reading/20261127-rp',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  });
  store.insertReadingSession({
    sessionId: 'read-adult',
    projectPath,
    slug: '20261127-ra',
    title: '成人禁忌共读',
    docIds: ['materials/secret-r18-ref.md'],
    status: 'active',
    turnCount: 1,
    artifactDirRelPath: 'reading/20261127-ra',
    createdAtMs: 1000,
    updatedAtMs: 1000,
  });

  return { projectPath, projectId, publicMaterialId, adultMaterialId };
}

describe('Round 25 SafeDelete & Chapter Rollback Dual-Track Isolation', () => {
  let baseDir: string;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(tmpdir(), 'closure-r25-safedel-'));
    fixture.home = baseDir;
    mkdirSync(path.join(baseDir, 'projects'), { recursive: true });
    closeAllDeepInquiryStores();
    closeAllDbs();
  });

  afterEach(() => {
    closeAllDeepInquiryStores();
    closeAllDbs();
    rmBestEffort(baseDir);
  });

  afterAll(() => {
    closeAllDeepInquiryStores();
    closeAllDbs();
  });

  it('propose_chapter_rollback({}) on dual-track public rail picks latest non-adult chapter and never leaks hidden adult chapters', async () => {
    const { projectPath } = seedDualTrackProject(baseDir, 'dual-rollback', 'dual_track_hybrid');

    const res = await proposeChapterRollbackHandler(makeToolCtx(projectPath, {}));
    const serialized = JSON.stringify(res);

    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.chapterId).toBe('ch-001');
    expect(res.metadata?.episodeIds).toEqual(['ep-1']);
    for (const secret of ['ch-002', 'ch-003', 'ep-2', 'ep-3', '机密里章标题', '纯前文标记里章']) {
      expect(serialized).not.toContain(secret);
    }

    // Probing adult chapter IDs directly matches nonexistent chapter oracle identically
    const probeAdultMeta = await proposeChapterRollbackHandler(
      makeToolCtx(projectPath, { chapterId: 'ch-002' }),
    );
    const probeAdultFm = await proposeChapterRollbackHandler(
      makeToolCtx(projectPath, { chapterId: 'ch-003' }),
    );
    const probeMissing = await proposeChapterRollbackHandler(
      makeToolCtx(projectPath, { chapterId: 'ch-missing' }),
    );

    expect(probeAdultMeta.metadata?.ok).toBe(false);
    expect(probeAdultMeta.metadata?.error).toBe('chapter-not-found:ch-002');
    expect(probeAdultFm.metadata?.ok).toBe(false);
    expect(probeAdultFm.metadata?.error).toBe('chapter-not-found:ch-003');
    expect(probeMissing.metadata?.ok).toBe(false);
    expect(probeMissing.metadata?.error).toBe('chapter-not-found:ch-missing');
    expect(probeAdultMeta.output).not.toContain('机密里章标题');
    expect(probeAdultFm.output).not.toContain('纯前文标记里章');
  });

  it('propose_chapter_rollback({}) returns no-chapters-to-rollback when only adult chapters exist in public track', async () => {
    const { projectPath } = seedDualTrackProject(baseDir, 'only-adult-ch', 'dual_track_hybrid', {
      onlyAdultChapters: true,
    });

    const res = await proposeChapterRollbackHandler(makeToolCtx(projectPath, {}));
    const serialized = JSON.stringify(res);

    expect(res.metadata?.ok).toBe(false);
    expect(res.metadata?.error).toBe('no-chapters-to-rollback');
    expect(serialized).not.toContain('ch-002');
    expect(serialized).not.toContain('ch-003');
    expect(serialized).not.toContain('机密里章标题');
  });

  it('delete_impact_preview & propose_safe_delete on public character exclude all adult chapters, cards, mentions, visual backlinks, and episodes', async () => {
    const { projectPath } = seedDualTrackProject(baseDir, 'dual-public-char', 'dual_track_hybrid');

    const previewRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'setting_card', id: 'card-hero' }),
    );
    const proposeRes = await proposeSafeDeleteHandler(
      makeToolCtx(projectPath, { kind: 'setting_card', id: 'card-hero', reason: '评估角色影响' }),
    );

    for (const res of [previewRes, proposeRes]) {
      const report = res.metadata?.report as DeleteImpactReport;
      const serialized = JSON.stringify(res);

      expect(report.exists).toBe(true);
      // Public signals preserved
      expect(report.hardNarrativeConflicts.some((r) => r.entityId === 'ch-001')).toBe(true);
      expect(report.autoCleanableRefs.some((r) => r.entityId === 'card-ally')).toBe(true);
      expect(report.autoCleanableRefs.some((r) => r.entityId === 'vis-public')).toBe(true);

      // Zero adult leaks across entire output + metadata
      for (const secret of [
        'ch-002',
        'ch-003',
        'ep-2',
        'ep-3',
        'card-r18',
        '绯樱里角色',
        'card-custom-r18',
        '自定义成人卡',
        'card-raw-scope-r18',
        '纯原始YAML成人卡',
        'edge-r18',
        'vis-adult',
        'secret-cg.png',
        'mat-adult',
        'run-adult',
        'read-adult',
      ]) {
        expect(serialized).not.toContain(secret);
      }
    }

    // Public visual asset backlink scan excludes adult card backlink
    const visPubRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'visual_asset', id: 'vis-public' }),
    );
    const visPubReport = visPubRes.metadata?.report as DeleteImpactReport;
    expect(visPubReport.exists).toBe(true);
    expect(visPubReport.hardNarrativeConflicts.some((r) => r.entityId === 'card-hero')).toBe(true);
    expect(visPubReport.hardNarrativeConflicts.some((r) => r.entityId === 'card-r18')).toBe(false);
    expect(JSON.stringify(visPubRes)).not.toContain('card-r18');
  });

  it('direct probing of adult chapter/card/visual/material/inquiry IDs exhibits zero existence, name, lock, or backlink oracle', async () => {
    const { projectPath, publicMaterialId, adultMaterialId } = seedDualTrackProject(
      baseDir,
      'dual-oracle',
      'dual_track_hybrid',
    );

    const adultProbes: Array<{ kind: string; id: string; secretTokens: string[] }> = [
      { kind: 'chapter', id: 'ch-002', secretTokens: ['机密里章标题', 'ep-2'] },
      { kind: 'chapter', id: 'ch-003', secretTokens: ['纯前文标记里章', 'ep-3'] },
      { kind: 'setting_card', id: 'card-r18', secretTokens: ['绯樱里角色', '锁定', 'card-hero'] },
      { kind: 'setting_card', id: 'card-custom-r18', secretTokens: ['自定义成人卡', 'card-hero'] },
      {
        kind: 'setting_card',
        id: 'card-raw-scope-r18',
        secretTokens: ['纯原始YAML成人卡', 'card-hero'],
      },
      {
        kind: 'visual_asset',
        id: 'vis-adult',
        secretTokens: ['card-hero', 'secret-cg.png', '有效引用'],
      },
      {
        kind: 'visual_asset',
        id: 'assets/studio/r18/secret-cg.png',
        secretTokens: ['vis-adult', 'card-hero', '有效引用'],
      },
      { kind: 'material', id: adultMaterialId, secretTokens: ['里线禁忌档案'] },
      {
        kind: 'deep_inquiry_run',
        id: 'run-adult',
        secretTokens: ['机密成人深研', 'SECRET_INQUIRY'],
      },
      { kind: 'deep_inquiry_run', id: 'read-adult', secretTokens: ['成人禁忌共读'] },
    ];

    for (const probe of adultProbes) {
      const missingId = `nonexistent-${probe.kind}-id`;
      const adultPreview = await deleteImpactPreviewHandler(
        makeToolCtx(projectPath, { kind: probe.kind, id: probe.id }),
      );
      const missingPreview = await deleteImpactPreviewHandler(
        makeToolCtx(projectPath, { kind: probe.kind, id: missingId }),
      );
      const adultReport = adultPreview.metadata?.report as DeleteImpactReport;
      const missingReport = missingPreview.metadata?.report as DeleteImpactReport;

      expect(adultReport.exists).toBe(false);
      expect(missingReport.exists).toBe(false);
      expect(adultReport.autoCleanableRefs).toEqual([]);
      expect(adultReport.reassignableRefs).toEqual([]);
      expect(adultReport.hardNarrativeConflicts).toEqual([]);
      expect(adultReport.blockedReason).toBeUndefined();
      expect(adultReport.recommendedSoftAction).toBeUndefined();
      expect(adultReport.recommendedChapterPolicy).toBeUndefined();
      expect(adultReport.basisRevision).toBe(missingReport.basisRevision);
      expect(adultReport.summaryZh).toBe(`未在当前项目中找到目标 ${probe.kind}:${probe.id}。`);

      const adultPropose = await proposeSafeDeleteHandler(
        makeToolCtx(projectPath, { kind: probe.kind, id: probe.id }),
      );
      const serializedBoth = JSON.stringify({ adultPreview, adultPropose });
      for (const secret of probe.secretTokens) {
        expect(serializedBoth).not.toContain(secret);
      }
    }

    // Confirm public counterparts remain discoverable
    for (const pub of [
      { kind: 'material', id: publicMaterialId },
      { kind: 'deep_inquiry_run', id: 'run-public' },
      { kind: 'deep_inquiry_run', id: 'read-public' },
    ]) {
      const res = await deleteImpactPreviewHandler(makeToolCtx(projectPath, pub));
      expect((res.metadata?.report as DeleteImpactReport).exists).toBe(true);
    }
  });

  it('explicit allowAdult: false remains Fail-Closed even on adult_native_r18 projects', async () => {
    const { projectPath } = seedDualTrackProject(
      baseDir,
      'adult-explicit-false',
      'adult_native_r18',
    );

    const rollbackRes = await executeChapterRollback({
      projectPath,
      dryRun: true,
      allowAdult: false,
    });
    expect(rollbackRes.ok).toBe(true);
    expect(rollbackRes.chapterId).toBe('ch-001');
    expect(rollbackRes.episodeIds).toEqual(['ep-1']);

    const runProbe = await previewDeleteImpact({
      projectPath,
      target: { kind: 'deep_inquiry_run', id: 'run-adult' },
      allowAdult: false,
    });
    const readProbe = await previewDeleteImpact({
      projectPath,
      target: { kind: 'deep_inquiry_run', id: 'read-adult' },
      allowAdult: false,
    });
    const cardProbe = await previewDeleteImpact({
      projectPath,
      target: { kind: 'setting_card', id: 'card-r18' },
      allowAdult: false,
    });

    expect(runProbe.exists).toBe(false);
    expect(readProbe.exists).toBe(false);
    expect(cardProbe.exists).toBe(false);
  });

  it('adult track (adult_native_r18 and dual-track adult readContext) allows full adult impact preview and chapter rollback', async () => {
    const { projectPath: adultProj, adultMaterialId } = seedDualTrackProject(
      baseDir,
      'adult-native',
      'adult_native_r18',
    );

    const rollbackAdult = await proposeChapterRollbackHandler(makeToolCtx(adultProj, {}));
    expect(rollbackAdult.metadata?.ok).toBe(true);
    expect(rollbackAdult.metadata?.chapterId).toBe('ch-003');
    expect(rollbackAdult.metadata?.episodeIds).toEqual(['ep-3']);

    const heroPreview = await deleteImpactPreviewHandler(
      makeToolCtx(adultProj, { kind: 'setting_card', id: 'card-hero' }),
    );
    const heroReport = heroPreview.metadata?.report as DeleteImpactReport;
    expect(heroReport.hardNarrativeConflicts.some((r) => r.entityId === 'ch-002')).toBe(true);
    expect(heroReport.autoCleanableRefs.some((r) => r.entityId === 'card-r18')).toBe(true);
    expect(heroReport.autoCleanableRefs.some((r) => r.entityId === 'vis-adult')).toBe(true);

    for (const target of [
      { kind: 'chapter', id: 'ch-002' },
      { kind: 'setting_card', id: 'card-r18' },
      { kind: 'visual_asset', id: 'vis-adult' },
      { kind: 'material', id: adultMaterialId },
      { kind: 'deep_inquiry_run', id: 'run-adult' },
      { kind: 'deep_inquiry_run', id: 'read-adult' },
    ]) {
      const res = await deleteImpactPreviewHandler(makeToolCtx(adultProj, target));
      expect((res.metadata?.report as DeleteImpactReport).exists).toBe(true);
    }

    // Dual-track project WITH adult chapter readContext also unlocks adult rail
    const { projectPath: dualProj } = seedDualTrackProject(
      baseDir,
      'dual-adult-ctx',
      'dual_track_hybrid',
    );
    const adultCtx = { target: { chapterId: 'ch-002' } };
    const dualAdultRollback = await proposeChapterRollbackHandler(
      makeToolCtx(dualProj, {}, adultCtx),
    );
    expect(dualAdultRollback.metadata?.ok).toBe(true);
    expect(dualAdultRollback.metadata?.chapterId).toBe('ch-003');

    const dualAdultCard = await deleteImpactPreviewHandler(
      makeToolCtx(dualProj, { kind: 'setting_card', id: 'card-r18' }, adultCtx),
    );
    const dualAdultCardReport = dualAdultCard.metadata?.report as DeleteImpactReport;
    expect(dualAdultCardReport.exists).toBe(true);
    expect(dualAdultCardReport.blockedReason).toContain('锁定');
  });

  it('R1 P2-1: filters all-adult promise beats/arrangements/occurrences even when keptPromiseIds is empty', async () => {
    const { projectPath, projectId } = seedDualTrackProject(
      baseDir,
      'r1-p2-1-promises',
      'dual_track_hybrid',
    );
    const yamlPath = path.join(projectPath, 'project.yaml');
    const rawDoc = yaml.parse(readFileSync(yamlPath, 'utf8')) as any;
    const workId = String(rawDoc.meta?.id ?? 'work-r25-p2-1');
    const sourceRef = {
      work: { namespace: 'project', workId, registryId: projectId },
      domain: 'chapter-file',
      sourceId: 'ch-001',
      clock: 'chapter-file-sha',
      revision: sha256Hex('ch-001-rev'),
    };
    rawDoc.scene_graph = {
      ...(rawDoc.scene_graph ?? {}),
      nodes: [
        {
          id: 'sc-public',
          title: '公开港口场景',
          storyTime: 1,
          presentationOrder: { chapter: 1, pos: 0 },
          episodeId: 'ep-1',
          assetRefs: ['card-hero'],
        },
      ],
      edges: [],
      lines: [],
    };
    rawDoc.promise_registry = {
      promises: [
        {
          id: 'pr-only-adult',
          title: '里线秘密伏笔',
          summary: '隐藏成人线的伏笔摘要',
          status: 'open',
          deadlineEpisodeId: 'ep-2',
          resolvedChapter: 'ch-002',
        },
      ],
      beats: [
        {
          id: 'beat-adult-1',
          promiseId: 'pr-only-adult',
          kind: 'plant',
          sceneRef: 'sc-public',
          episodeId: 'ep-1',
        },
      ],
      arrangements: [
        {
          id: 'arr-adult-1',
          promiseId: 'pr-only-adult',
          kind: 'plant',
          sceneRef: 'sc-public',
          episodeId: 'ep-1',
        },
      ],
      occurrences: [
        {
          id: 'occ-adult-1',
          promiseId: 'pr-only-adult',
          kind: 'plant',
          sceneRef: 'sc-public',
          episodeId: 'ep-1',
          publicationSetId: 'pub-set-1',
          groundingRef: {
            kind: 'published-source-span',
            version: 1,
            sourceRef,
            episodeId: 'ep-1',
            span: {
              coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
              bodyStart: 0,
              bodyEnd: 8,
              fullStart: 0,
              fullEnd: 8,
              spanSha256: sha256Hex('span-occ-1'),
            },
          },
          semanticClaim: {
            conclusion: 'partial',
            basisRefs: [sourceRef],
          },
        },
      ],
    };
    writeFileSync(yamlPath, yaml.stringify(rawDoc), 'utf8');
    invalidateParsedProjectDocumentCache(projectPath);

    // Public track: scanning public scene & public episode must NOT leak adult promise sub-entries
    const sceneRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'scene', id: 'sc-public' }),
    );
    const sceneReport = sceneRes.metadata?.report as DeleteImpactReport;
    const sceneSerialized = JSON.stringify(sceneRes);
    expect(sceneReport.exists).toBe(true);
    for (const secret of [
      'pr-only-adult',
      'beat-adult-1',
      'arr-adult-1',
      'occ-adult-1',
      'promise_registry',
    ]) {
      expect(sceneSerialized).not.toContain(secret);
    }

    const epRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'episode', id: 'ep-1' }),
    );
    const epSerialized = JSON.stringify(epRes);
    expect((epRes.metadata?.report as DeleteImpactReport).exists).toBe(true);
    expect(epSerialized).not.toContain('promise_registry');
    expect(epSerialized).not.toContain('pr-only-adult');

    // Adult track (dual_track_adult via adult readContext): sub-entries remain visible
    const adultSceneRes = await deleteImpactPreviewHandler(
      makeToolCtx(
        projectPath,
        { kind: 'scene', id: 'sc-public' },
        { target: { chapterId: 'ch-002' } },
      ),
    );
    const adultSceneReport = adultSceneRes.metadata?.report as DeleteImpactReport;
    expect(adultSceneReport.autoCleanableRefs.some((r) => r.entityId === 'beat-adult-1')).toBe(
      true,
    );
    expect(adultSceneReport.autoCleanableRefs.some((r) => r.entityId === 'arr-adult-1')).toBe(true);
    expect(adultSceneReport.hardNarrativeConflicts.some((r) => r.entityId === 'occ-adult-1')).toBe(
      true,
    );
  });

  it('R1 P2-2: adult chapter with empty episodeRefs: [] still implicitly maps its sort_order episode as adult', async () => {
    const { projectPath, projectId } = seedDualTrackProject(
      baseDir,
      'r1-p2-2-empty-eprefs',
      'dual_track_hybrid',
    );
    const yamlPath = path.join(projectPath, 'project.yaml');
    const rawDoc = yaml.parse(readFileSync(yamlPath, 'utf8')) as any;
    rawDoc.novel.chapters.push({
      id: 'ch-004',
      title: '第四章·空集纲引用里章',
      sort_order: 4,
      status: 'draft',
      word_count: 1400,
      distribution_mode: 'internal_unlocked',
      sections: [{ id: 'sec-4', title: '正文', sort_order: 1, content_file: 'chapters/ch-004.md' }],
      episodeRefs: [],
    });
    rawDoc.episode_outlines.push({
      id: 'ep-4',
      index: 4,
      title: '第四集·隐式归类里集',
      status: 'drafted',
      character_progressions: [{ characterId: 'card-hero', from: '隐式前', to: '隐式成人推进' }],
    });
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch-004.md'),
      '---\nrating_scope: adult_only\ndistribution_mode: internal_unlocked\n---\n# 第四章·空集纲引用里章\n林青隐藏正文。\n',
      'utf8',
    );
    writeFileSync(yamlPath, yaml.stringify(rawDoc), 'utf8');
    invalidateParsedProjectDocumentCache(projectPath);

    getDb()
      .prepare(
        `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, coarse_count, source, updated_at)
         VALUES (?, ?, ?, 'present', ?, 'full', datetime('now'))`,
      )
      .run(projectId, 'ep-4', 'card-hero', 6);

    // Public track: hero preview must NOT leak ep-4 (neither via episode_outlines nor closure_mention)
    const heroRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'setting_card', id: 'card-hero' }),
    );
    const heroSerialized = JSON.stringify(heroRes);
    expect(heroSerialized).not.toContain('ep-4');
    expect(heroSerialized).not.toContain('第四集·隐式归类里集');
    expect(heroSerialized).not.toContain('ch-004');

    // Direct probe of episode:ep-4 must be zero-oracle not-found
    const ep4Probe = await deleteImpactPreviewHandler(
      makeToolCtx(projectPath, { kind: 'episode', id: 'ep-4' }),
    );
    const ep4Report = ep4Probe.metadata?.report as DeleteImpactReport;
    expect(ep4Report.exists).toBe(false);
    expect(ep4Report.autoCleanableRefs).toEqual([]);
    expect(ep4Report.hardNarrativeConflicts).toEqual([]);
    expect(JSON.stringify(ep4Probe)).not.toContain('第四集·隐式归类里集');
  });
});
