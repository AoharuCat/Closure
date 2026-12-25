import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import type { DeleteImpactReport, DeconStylePayload, Material } from '@closure/shared-contracts';
import {
  createEmptyProjectDocument,
  invalidateParsedProjectDocumentCache,
  loadProject,
  saveProject,
} from '../main/sync';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (event: any, ...args: any[]) => unknown>(),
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
  ipcMain: {
    handle: vi.fn((channel: string, handler: (event: any, ...args: any[]) => unknown) => {
      fixture.ipcHandlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn((channel: string) => {
      fixture.ipcHandlers.delete(channel);
    }),
    removeListener: vi.fn(),
  },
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
    resolveTaskModel: vi.fn(),
    assignmentThinkingControl: vi.fn(),
  };
});

import { closeAllDbs, getDb } from '../main/db/index';
import { getDeconJob, upsertDeconProduct } from '../main/db/closure-decon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import { ensureProject } from '../main/db/projectRepository';
import { bindVisualAssetUse, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { createDeconJob, transitionDeconJob } from '../main/decon/deconJob';
import { createDeconIpcHandlers } from '../main/ipc/deconIpc';
import { allowPath } from '../main/core/pathGuard';
import { duplicateProject } from '../main/ipc/projectLifecycle';
import {
  executeSafeDelete,
  listTrashEntries,
  registerSafeDeleteIpc,
  restoreTrashEntry,
  SAFE_DELETE_IPC_CHANNELS,
  type ExecuteChapterRollbackResult,
  type ExecuteSafeDeleteResult,
  type RestoreTrashEntryResult,
  type TrashManifest,
} from '../main/ipc/safeDeleteCoordinator';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_SUBDIR,
} from '../main/core/showcaseExecutionPolicy';
import { STUDIO_STATE_RELATIVE } from '../main/imageStudio/store';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeMainFrameEvent(senderId: number): any {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      isDestroyed: () => false,
      mainFrame,
      once: vi.fn(),
    },
    senderFrame: mainFrame,
  };
}

function seedDualTrackProject(
  baseDir: string,
  name: string,
  profile: 'dual_track_hybrid' | 'adult_native_r18' | 'public_serialized',
  overridePath?: string,
) {
  const projectPath = overridePath ?? path.join(baseDir, name);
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
  writeFileSync(
    path.join(projectPath, 'settings', 'card-schema.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        appliedPresetIds: [],
        customCategories: [
          { id: 'custom:secret_cat', label: '里分类', baseType: 'character', adultOnly: true },
        ],
        customFields: [],
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-001.md'),
    '# 第一章·公开航线\n林青登船出发。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-002.md'),
    '---\nrating_scope: adult_only\ndistribution_mode: internal_unlocked\n---\n# 第二章·机密里章标题\n林青机密剧情。\n',
    'utf8',
  );
  writeFileSync(
    path.join(projectPath, 'chapters', 'ch-003.md'),
    '---\nrating_scope: adult_only\n---\n# 第三章·纯前文里章\n纯前文里章正文。\n',
    'utf8',
  );

  const doc = createEmptyProjectDocument(`测试书-${name}`, 'novel') as any;
  doc.novel = {
    ...(doc.novel ?? {}),
    volumes: [],
    chapters: [
      {
        id: 'ch-001',
        title: '第一章·公开航线',
        sort_order: 1,
        status: 'draft',
        word_count: 800,
        sections: [
          { id: 'sec-1', title: '正文', sort_order: 1, content_file: 'chapters/ch-001.md' },
        ],
        episodeRefs: ['ep-1'],
      },
      {
        id: 'ch-002',
        title: '第二章·机密里章标题',
        sort_order: 2,
        status: 'draft',
        word_count: 1200,
        distribution_mode: 'internal_unlocked',
        sections: [
          { id: 'sec-2', title: '正文', sort_order: 1, content_file: 'chapters/ch-002.md' },
        ],
        episodeRefs: ['ep-2'],
      },
      {
        id: 'ch-003',
        title: '第三章·纯前文里章',
        sort_order: 3,
        status: 'draft',
        word_count: 1300,
        sections: [
          { id: 'sec-3', title: '正文', sort_order: 1, content_file: 'chapters/ch-003.md' },
        ],
        episodeRefs: ['ep-3'],
      },
    ],
  };
  doc.episode_outlines = [
    { id: 'ep-1', index: 1, title: '第一集·公开', status: 'drafted' },
    { id: 'ep-2', index: 2, title: '第二集·里线', status: 'drafted' },
    { id: 'ep-3', index: 3, title: '第三集·纯前文里线', status: 'drafted' },
  ];
  doc.asset_cards = [
    { id: 'card-hero', type: 'character', name: '林青', status: 'active', relationships: [] },
    {
      id: 'card-ally',
      type: 'character',
      name: '公开同伴阿舟',
      status: 'active',
      relationships: [],
    },
    {
      id: 'card-r18',
      type: 'character',
      name: '绯樱里角色',
      status: 'active',
      adultOnly: true,
      tags: ['R18'],
      relationships: [],
    },
  ];

  saveProject(projectPath, doc);
  invalidateParsedProjectDocumentCache(projectPath);

  const registered = ensureProject({
    localFingerprint: projectPath,
    path: projectPath,
    name: `测试书-${name}`,
    type: 'novel',
  });
  const projectId = registered.projectId;
  doc.meta = { ...(doc.meta ?? {}), project_id: projectId, version: 5 };
  saveProject(projectPath, doc);

  const yamlPath = path.join(projectPath, 'project.yaml');
  const rawYaml = yaml.parse(readFileSync(yamlPath, 'utf8')) as any;
  rawYaml.asset_cards.push({
    id: 'card-raw-r18',
    type: 'character',
    name: '纯YAML成人卡',
    status: 'active',
    rating_scope: 'adult_only',
  });
  writeFileSync(yamlPath, yaml.stringify(rawYaml), 'utf8');
  invalidateParsedProjectDocumentCache(projectPath);

  const db = getDb();
  const insertMat = db.prepare(
    `INSERT INTO closure_material (
       material_id, scope, project_id, kind, name, source_path, format,
       provenance_json, quality_json, chapters_json, chunk_spans_json,
       content_hash, char_count, status, rating_scope, updated_at
     ) VALUES (?, 'project', ?, 'prose', ?, ?, 'md', '{}', '{}', '[]', '[]', ?, 100, 'ready', ?, datetime('now'))`,
  );
  const publicMaterialId = `mat-pub-${name}`;
  const adultMaterialId = `mat-r18-${name}`;
  insertMat.run(
    publicMaterialId,
    projectId,
    '公开航海志',
    'materials/public-guide.md',
    sha256Hex('pub'),
    'general',
  );
  insertMat.run(
    adultMaterialId,
    projectId,
    '里线禁忌档案',
    'materials/secret-r18.md',
    sha256Hex('r18'),
    'adult_only',
  );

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
    sha256: sha256Hex(`vis-pub-${name}`),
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
    sha256: sha256Hex(`vis-r18-${name}`),
    relativePath: 'assets/studio/r18/secret-cg.png',
    mimeType: 'image/png',
    byteLength: 7,
    width: 512,
    height: 512,
    ratingScope: 'adult_only',
  });
  bindVisualAssetUse({
    useId: `use-r18-${name}`,
    projectId,
    assetId: 'vis-adult',
    target: { kind: 'character-portrait', subjectId: 'card-r18', slot: 'portrait' },
  });

  writeFileSync(
    path.join(projectPath, STUDIO_STATE_RELATIVE),
    JSON.stringify({
      format: 1,
      novelId: doc.meta.id,
      registryId: projectId,
      revision: 1,
      workbench: { version: 2, activeTabId: 't1', tabs: [] },
      versions: [],
      media: [
        {
          assetId: 'vis-public',
          version: 1,
          novelId: doc.meta.id,
          registryId: projectId,
          relativePath: 'assets/studio/hero-public.png',
          sha256: sha256Hex(`vis-pub-${name}`),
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
          novelId: doc.meta.id,
          registryId: projectId,
          relativePath: 'assets/studio/r18/secret-cg.png',
          sha256: sha256Hex(`vis-r18-${name}`),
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
      uses: [],
    }),
    'utf8',
  );

  if (!overridePath?.includes(SHOWCASE_SANDBOX_SUBDIR)) {
    const store = getDeepInquiryStore(projectPath);
    store.insertRun({
      summary: {
        runId: 'run-adult',
        projectPath,
        slug: '20261127-run-adult',
        mode: 'research',
        title: '机密成人深研',
        rootQuestion: '成人问题',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 10,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261127-run-adult',
        createdAtMs: 1000,
        updatedAtMs: 1000,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        povCharacterId: 'card-r18',
      },
    });
    store.updateRun('run-adult', {
      narrativeReportMarkdown: '# 里线\n<adult_only>SECRET</adult_only>',
    });
  }

  return { projectPath, projectId, publicMaterialId, adultMaterialId };
}

describe.skipIf(!sqliteUsable)(
  'Round 30 Shell SafeDelete Dual-Track, DuplicateProject StylePacks & Decon Export Auth Fixes',
  () => {
    let baseDir: string;
    let globalOwner: BoundTestGlobalMaterialOwner | undefined;
    const senderProjects = new Map<number, string>();

    beforeEach(() => {
      baseDir = mkdtempSync(path.join(tmpdir(), 'closure-r30-shell-'));
      fixture.home = baseDir;
      fixture.ipcHandlers.clear();
      senderProjects.clear();
      mkdirSync(path.join(baseDir, 'projects'), { recursive: true });
      closeAllDeepInquiryStores();
      closeAllDbs();
      registerShowcaseSenderProjectResolver((sid) => senderProjects.get(sid));
      registerSafeDeleteIpc();
    });

    afterEach(async () => {
      registerShowcaseSenderProjectResolver(null);
      await globalOwner?.close();
      globalOwner = undefined;
      closeAllDeepInquiryStores();
      closeAllDbs();
      rmBestEffort(baseDir);
    });

    afterAll(() => {
      registerShowcaseSenderProjectResolver(null);
      closeAllDeepInquiryStores();
      closeAllDbs();
    });

    describe('[Macro P1-1] SafeDelete direct IPC channels & coordinator authoritative allowAdult dual-track isolation', () => {
      it('blocks probing, dryRun/real execution, and chapter rollback of adult targets on dual_track_public, public_serialized, and 00000 sandbox even with spoofed allowAdult', async () => {
        const dual = seedDualTrackProject(baseDir, 'dual-ipc', 'dual_track_hybrid');
        const pub = seedDualTrackProject(baseDir, 'pub-ipc', 'public_serialized');
        const showcasePath = path.join(baseDir, SHOWCASE_SANDBOX_SUBDIR);
        const showcase = seedDualTrackProject(
          baseDir,
          'showcase-ipc',
          'adult_native_r18',
          showcasePath,
        );

        senderProjects.set(101, dual.projectPath);
        senderProjects.set(102, pub.projectPath);
        senderProjects.set(103, showcase.projectPath);

        const evDual = makeMainFrameEvent(101);
        const evPub = makeMainFrameEvent(102);
        const evShowcase = makeMainFrameEvent(103);

        const previewHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.previewImpact)!;
        const executeHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.executeSafe)!;
        const rollbackHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.rollbackChapter)!;

        // 1) dual_track_hybrid (book-level / public rail): spoofed allowAdult: true is ignored
        for (const target of [
          { kind: 'chapter', id: 'ch-002' },
          { kind: 'chapter', id: 'ch-003' },
          { kind: 'setting_card', id: 'card-r18' },
          { kind: 'setting_card', id: 'card-raw-r18' },
          { kind: 'visual_asset', id: 'vis-adult' },
          { kind: 'visual_asset', id: 'assets/studio/r18/secret-cg.png' },
          { kind: 'material', id: dual.adultMaterialId },
          { kind: 'deep_inquiry_run', id: 'run-adult' },
        ]) {
          const preview = (await previewHandler(evDual, {
            projectPath: dual.projectPath,
            target,
            allowAdult: true,
          })) as DeleteImpactReport;
          expect(preview.exists).toBe(false);
          expect(preview.summaryZh).toBe(`未在当前项目中找到目标 ${target.kind}:${target.id}。`);
          expect(JSON.stringify(preview)).not.toMatch(
            /机密里章标题|绯樱里角色|纯YAML成人卡|里线禁忌档案|机密成人深研|有效引用/,
          );

          const execDry = (await executeHandler(evDual, {
            projectPath: dual.projectPath,
            target,
            dryRun: true,
            forceHardConflicts: true,
            confirmUnlockLocked: true,
            allowAdult: true,
          })) as ExecuteSafeDeleteResult;
          expect(execDry.applied).toBe(false);
          expect(execDry.report.exists).toBe(false);

          const execReal = (await executeHandler(evDual, {
            projectPath: dual.projectPath,
            target,
            dryRun: false,
            forceHardConflicts: true,
            confirmUnlockLocked: true,
            allowAdult: true,
          })) as ExecuteSafeDeleteResult;
          expect(execReal.applied).toBe(false);
          expect(execReal.report.exists).toBe(false);
        }

        // Verify adult files & cards are completely intact after blocked delete attempts
        expect(existsSync(path.join(dual.projectPath, 'chapters', 'ch-002.md'))).toBe(true);
        expect(existsSync(path.join(dual.projectPath, 'chapters', 'ch-003.md'))).toBe(true);
        expect(
          existsSync(path.join(dual.projectPath, 'assets', 'studio', 'r18', 'secret-cg.png')),
        ).toBe(true);
        expect(
          loadProject(dual.projectPath)?.asset_cards?.some((c: any) => c.id === 'card-r18'),
        ).toBe(true);

        // Rollback on dual_track_public picks public latest chapter and rejects probing ch-002 identically to missing
        const rbDualLatest = (await rollbackHandler(evDual, {
          projectPath: dual.projectPath,
          dryRun: true,
          allowAdult: true,
        })) as ExecuteChapterRollbackResult;
        expect(rbDualLatest.ok).toBe(true);
        expect(rbDualLatest.chapterId).toBe('ch-001');

        const rbDualAdult = (await rollbackHandler(evDual, {
          projectPath: dual.projectPath,
          chapterId: 'ch-002',
          dryRun: false,
          allowAdult: true,
        })) as ExecuteChapterRollbackResult;
        expect(rbDualAdult.ok).toBe(false);
        expect(rbDualAdult.error).toBe('chapter-not-found:ch-002');
        expect(existsSync(path.join(dual.projectPath, 'chapters', 'ch-002.md'))).toBe(true);

        // 2) public_serialized: even passing targetChapterId: 'ch-002' or adult readContext NEVER unlocks adult
        const pubProbeWithCtx = (await previewHandler(evPub, {
          projectPath: pub.projectPath,
          target: { kind: 'chapter', id: 'ch-002' },
          targetChapterId: 'ch-002',
          readContext: { target: { chapterId: 'ch-002' } },
          allowAdult: true,
        })) as DeleteImpactReport;
        expect(pubProbeWithCtx.exists).toBe(false);

        const pubExecWithCtx = (await executeHandler(evPub, {
          projectPath: pub.projectPath,
          target: { kind: 'setting_card', id: 'card-r18' },
          targetChapterId: 'ch-002',
          dryRun: false,
        })) as ExecuteSafeDeleteResult;
        expect(pubExecWithCtx.applied).toBe(false);
        expect(pubExecWithCtx.report.exists).toBe(false);

        // 3) 00000 showcase sandbox: even if writing-rules says adult_native_r18, preview/dryRun/rollback stay Fail-Closed
        const showcasePreview = (await previewHandler(evShowcase, {
          projectPath: showcase.projectPath,
          target: { kind: 'setting_card', id: 'card-r18' },
          allowAdult: true,
        })) as DeleteImpactReport;
        expect(showcasePreview.exists).toBe(false);

        const showcaseExecDry = await executeSafeDelete({
          projectPath: showcase.projectPath,
          target: { kind: 'chapter', id: 'ch-002' },
          dryRun: true,
          allowAdult: true,
        });
        expect(showcaseExecDry.applied).toBe(false);
        expect(showcaseExecDry.report.exists).toBe(false);
      });

      it('filters stamped and legacy-unstamped adult trash manifests from delete:list-trash and blocks delete:restore-trash on non-adult tracks without existence oracle', async () => {
        const dual = seedDualTrackProject(baseDir, 'dual-trash', 'dual_track_hybrid');
        senderProjects.set(201, dual.projectPath);
        const evDual = makeMainFrameEvent(201);

        const executeHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.executeSafe)!;
        const listTrashHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.listTrash)!;
        const restoreTrashHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.restoreTrash)!;

        // Delete a public card in dual_track_public -> should succeed and preserve hidden adult cards/chapters
        const pubDel = (await executeHandler(evDual, {
          projectPath: dual.projectPath,
          target: { kind: 'setting_card', id: 'card-ally' },
          operationId: 'op_pub_ally',
        })) as ExecuteSafeDeleteResult;
        expect(pubDel.ok).toBe(true);
        expect(pubDel.applied).toBe(true);
        expect(
          loadProject(dual.projectPath)?.asset_cards?.some((c: any) => c.id === 'card-r18'),
        ).toBe(true);
        expect(existsSync(path.join(dual.projectPath, 'chapters', 'ch-002.md'))).toBe(true);

        // Delete an adult chapter while in authorized dual_track_adult context (targetChapterId: 'ch-002')
        const adultChDel = (await executeHandler(evDual, {
          projectPath: dual.projectPath,
          target: { kind: 'chapter', id: 'ch-003' },
          chapterPolicy: 'rollback_latest_keep_episode',
          operationId: 'op_adult_ch3',
          targetChapterId: 'ch-002',
        })) as ExecuteSafeDeleteResult;
        expect(adultChDel.ok).toBe(true);
        expect(adultChDel.applied).toBe(true);

        // Delete an adult card in authorized dual_track_adult context, then strip `ratingScope` to simulate legacy manifest
        const adultCardDel = (await executeHandler(evDual, {
          projectPath: dual.projectPath,
          target: { kind: 'setting_card', id: 'card-r18' },
          operationId: 'op_legacy_adult_card',
          targetChapterId: 'ch-002',
        })) as ExecuteSafeDeleteResult;
        expect(adultCardDel.ok).toBe(true);
        expect(adultCardDel.applied).toBe(true);
        const legacyCardManifestPath = path.join(
          dual.projectPath,
          '.closure',
          'trash',
          'op_legacy_adult_card',
          'manifest.json',
        );
        const legacyCardManifest = JSON.parse(readFileSync(legacyCardManifestPath, 'utf8'));
        delete legacyCardManifest.ratingScope;
        writeFileSync(legacyCardManifestPath, JSON.stringify(legacyCardManifest, null, 2), 'utf8');

        // Seed a legacy-unstamped adult SQLite-row trash manifest (no backedUpFiles, only backedUpSqliteRows)
        const sqlTrashDir = path.join(dual.projectPath, '.closure', 'trash', 'op_legacy_adult_sql');
        mkdirSync(sqlTrashDir, { recursive: true });
        const legacySqlManifest: TrashManifest = {
          version: 1,
          opId: 'op_legacy_adult_sql',
          createdAt: '2099-01-01T00:00:00.000Z',
          operationKind: 'safe_delete',
          projectId: dual.projectId,
          target: { kind: 'material', id: 'mat-deleted-legacy', label: '隐藏成人SQL材料' },
          summaryZh: '已删除隐藏成人SQL材料',
          backedUpFiles: [],
          backedUpSqliteRows: [
            {
              table: 'closure_material',
              rows: [
                {
                  material_id: 'mat-deleted-legacy',
                  project_id: dual.projectId,
                  rating_scope: 'adult_only',
                  name: '绝密成人材料',
                },
              ],
            },
          ],
          removedRefs: ['closure_material.mat-deleted-legacy'],
          updatedRefs: [],
        };
        writeFileSync(
          path.join(sqlTrashDir, 'manifest.json'),
          JSON.stringify(legacySqlManifest, null, 2),
          'utf8',
        );

        // Now call delete:list-trash from dual_track_public (no adult targetChapterId, even with spoofed allowAdult: true)
        const publicTrash = (await listTrashHandler(evDual, {
          projectPath: dual.projectPath,
          allowAdult: true,
        })) as { entries: TrashManifest[] };
        expect(publicTrash.entries.map((e) => e.opId)).toEqual(['op_pub_ally']);
        expect(publicTrash.entries[0]!.newerEntriesCount).toBe(0);
        const serializedPublicTrash = JSON.stringify(publicTrash);
        for (const secret of [
          'op_adult_ch3',
          'op_legacy_adult_card',
          'op_legacy_adult_sql',
          'ch-003',
          'card-r18',
          '绯樱里角色',
          '隐藏成人SQL材料',
          '绝密成人材料',
        ]) {
          expect(serializedPublicTrash).not.toContain(secret);
        }

        // Calling delete:restore-trash on any adult opId in dual_track_public returns trash-entry-not-found (zero oracle)
        for (const hiddenOpId of ['op_adult_ch3', 'op_legacy_adult_card', 'op_legacy_adult_sql']) {
          const res = (await restoreTrashHandler(evDual, {
            projectPath: dual.projectPath,
            opId: hiddenOpId,
            allowAdult: true,
          })) as RestoreTrashEntryResult;
          expect(res.ok).toBe(false);
          expect(res.restored).toBe(false);
          expect(res.error).toBe(`trash-entry-not-found:${hiddenOpId}`);
        }

        // Authorized dual_track_adult context (targetChapterId: 'ch-002') CAN list all 4 entries and restore adult card
        const adultTrash = (await listTrashHandler(evDual, {
          projectPath: dual.projectPath,
          targetChapterId: 'ch-002',
        })) as { entries: TrashManifest[] };
        expect(adultTrash.entries.map((e) => e.opId)).toEqual(
          expect.arrayContaining([
            'op_pub_ally',
            'op_adult_ch3',
            'op_legacy_adult_card',
            'op_legacy_adult_sql',
          ]),
        );

        const restoredAdult = (await restoreTrashHandler(evDual, {
          projectPath: dual.projectPath,
          opId: 'op_legacy_adult_card',
          targetChapterId: 'ch-002',
        })) as RestoreTrashEntryResult;
        expect(restoredAdult.ok).toBe(true);
        expect(restoredAdult.restored).toBe(true);
        expect(
          loadProject(dual.projectPath)?.asset_cards?.some((c: any) => c.id === 'card-r18'),
        ).toBe(true);

        // Direct listTrashEntries / restoreTrashEntry with explicit allowAdult: false also filters identically
        const directHidden = await listTrashEntries({
          projectPath: dual.projectPath,
          allowAdult: false,
        });
        expect(directHidden.entries.map((e) => e.opId)).toEqual(['op_pub_ally']);
        const directRestoreBlocked = await restoreTrashEntry({
          projectPath: dual.projectPath,
          opId: 'op_adult_ch3',
          allowAdult: false,
        });
        expect(directRestoreBlocked.ok).toBe(false);
        expect(directRestoreBlocked.error).toBe('trash-entry-not-found:op_adult_ch3');
      });

      it('allows full SafeDelete IPC operations on adult_native_r18 projects without extra context', async () => {
        const adult = seedDualTrackProject(baseDir, 'adult-native-ipc', 'adult_native_r18');
        senderProjects.set(301, adult.projectPath);
        const evAdult = makeMainFrameEvent(301);

        const previewHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.previewImpact)!;
        const rollbackHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.rollbackChapter)!;
        const listTrashHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.listTrash)!;

        const preview = (await previewHandler(evAdult, {
          projectPath: adult.projectPath,
          target: { kind: 'setting_card', id: 'card-r18' },
        })) as DeleteImpactReport;
        expect(preview.exists).toBe(true);

        const rb = (await rollbackHandler(evAdult, {
          projectPath: adult.projectPath,
          operationId: 'op_r18_rb_ch3',
        })) as ExecuteChapterRollbackResult;
        expect(rb.ok).toBe(true);
        expect(rb.rolledBack).toBe(true);
        expect(rb.chapterId).toBe('ch-003');

        const trash = (await listTrashHandler(evAdult, {
          projectPath: adult.projectPath,
        })) as { entries: TrashManifest[] };
        expect(trash.entries.some((e) => e.opId === 'op_r18_rb_ch3')).toBe(true);
      });

      it('[P1-3] executes real public latest-chapter delete and public volume delete in dual_track_public without being blocked by hidden adult chapters, while preserving all hidden adult content intact', async () => {
        // Case A: executeSafeDelete (dryRun: false) deleting public latest chapter ch-001 (sort_order: 1)
        // via rollback_latest_keep_episode while hidden higher-order adult chapters ch-002 (2) and ch-003 (3) exist.
        const dualCh = seedDualTrackProject(baseDir, 'dual-pub-latest-ch', 'dual_track_hybrid');
        senderProjects.set(311, dualCh.projectPath);
        const evDualCh = makeMainFrameEvent(311);
        const previewHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.previewImpact)!;
        const executeHandler = fixture.ipcHandlers.get(SAFE_DELETE_IPC_CHANNELS.executeSafe)!;

        const chPreview = (await previewHandler(evDualCh, {
          projectPath: dualCh.projectPath,
          target: { kind: 'chapter', id: 'ch-001' },
        })) as DeleteImpactReport;
        expect(chPreview.exists).toBe(true);
        expect(chPreview.blockedReason).toBeUndefined();
        expect(chPreview.recommendedChapterPolicy).toBe('rollback_latest_keep_episode');

        const chExec = (await executeHandler(evDualCh, {
          projectPath: dualCh.projectPath,
          target: { kind: 'chapter', id: 'ch-001' },
          chapterPolicy: 'rollback_latest_keep_episode',
          dryRun: false,
        })) as ExecuteSafeDeleteResult;
        expect(chExec.ok).toBe(true);
        expect(chExec.applied).toBe(true);
        expect(chExec.error).toBeUndefined();
        expect(JSON.stringify(chExec)).not.toMatch(
          /ch-002|ch-003|card-r18|机密里章标题|纯前文里章|绯樱里角色/,
        );

        // Public chapter deleted from disk & project.yaml; ALL hidden adult chapters & cards preserved 100% intact!
        expect(existsSync(path.join(dualCh.projectPath, 'chapters', 'ch-001.md'))).toBe(false);
        expect(existsSync(path.join(dualCh.projectPath, 'chapters', 'ch-002.md'))).toBe(true);
        expect(existsSync(path.join(dualCh.projectPath, 'chapters', 'ch-003.md'))).toBe(true);
        const docAfterChDel = loadProject(dualCh.projectPath) as any;
        expect(docAfterChDel.novel.chapters.map((c: any) => c.id)).toEqual(['ch-002', 'ch-003']);
        expect(docAfterChDel.asset_cards.some((c: any) => c.id === 'card-r18')).toBe(true);
        expect(docAfterChDel.episode_outlines.some((ep: any) => ep.id === 'ep-2')).toBe(true);

        // Case B: executeSafeDelete (dryRun: false) deleting a public volume whose ONLY landed chapter is hidden adult ch-002!
        const dualVol = seedDualTrackProject(baseDir, 'dual-pub-vol', 'dual_track_hybrid');
        const volYamlPath = path.join(dualVol.projectPath, 'project.yaml');
        const volRawDoc = yaml.parse(readFileSync(volYamlPath, 'utf8')) as any;
        volRawDoc.outline_v2 = {
          ...(volRawDoc.outline_v2 ?? {}),
          phases: [
            { id: 'vol-pub-1', title: '第一卷·公开测试卷', order: 1 },
            { id: 'vol-pub-2', title: '第二卷·公开后续卷', order: 2 },
          ],
        };
        // Bind hidden adult ep-2 (with landed ch-002.md) to vol-pub-1; public ep-1 belongs to vol-pub-2
        for (const ep of volRawDoc.episode_outlines) {
          if (ep.id === 'ep-1') ep.phase_ref = 'vol-pub-2';
          if (ep.id === 'ep-2') ep.phase_ref = 'vol-pub-1';
        }
        for (const ch of volRawDoc.novel.chapters) {
          if (ch.id === 'ch-002') ch.volume_id = 'vol-pub-1';
        }
        writeFileSync(volYamlPath, yaml.stringify(volRawDoc), 'utf8');
        invalidateParsedProjectDocumentCache(dualVol.projectPath);

        senderProjects.set(312, dualVol.projectPath);
        const evDualVol = makeMainFrameEvent(312);

        const volPreview = (await previewHandler(evDualVol, {
          projectPath: dualVol.projectPath,
          target: { kind: 'volume', id: 'vol-pub-1' },
        })) as DeleteImpactReport;
        expect(volPreview.exists).toBe(true);
        expect(volPreview.blockedReason).toBeUndefined();
        expect(volPreview.hardNarrativeConflicts).toEqual([]);

        const volExec = (await executeHandler(evDualVol, {
          projectPath: dualVol.projectPath,
          target: { kind: 'volume', id: 'vol-pub-1' },
          dryRun: false,
        })) as ExecuteSafeDeleteResult;
        expect(volExec.ok).toBe(true);
        expect(volExec.applied).toBe(true);
        expect(volExec.error).toBeUndefined();
        expect(JSON.stringify(volExec)).not.toMatch(/ch-002|ep-2|机密里章标题/);

        // Volume deleted; hidden adult ch-002 & ep-2 & chapters/ch-002.md 100% preserved with detached dangling phase_ref/volume_id!
        expect(existsSync(path.join(dualVol.projectPath, 'chapters', 'ch-002.md'))).toBe(true);
        const docAfterVolDel = loadProject(dualVol.projectPath) as any;
        expect(docAfterVolDel.outline_v2.phases.map((p: any) => p.id)).toEqual(['vol-pub-2']);
        const keptCh2 = docAfterVolDel.novel.chapters.find((c: any) => c.id === 'ch-002');
        const keptEp2 = docAfterVolDel.episode_outlines.find((ep: any) => ep.id === 'ep-2');
        expect(keptCh2).toBeDefined();
        expect(keptCh2.volume_id).toBeUndefined();
        expect(keptEp2).toBeDefined();
        expect(keptEp2.phase_ref).toBeUndefined();
      });
    });

    describe('[Macro P1-3] duplicateProject rewrites assets/images/visual-style-packs.json projectId', () => {
      it('rewrites project-scoped and projectId-bearing style packs to the new projectId while leaving source and pure-global entries untouched', async () => {
        const sourcePath = path.join(baseDir, 'projects', 'StylePackSource');
        allowPath(path.join(baseDir, 'projects'));
        const sourceDoc = createEmptyProjectDocument('StylePackSource', 'novel') as any;
        saveProject(sourcePath, sourceDoc);
        const srcReg = ensureProject({
          name: 'StylePackSource',
          type: 'novel',
          localFingerprint: sourcePath,
          path: sourcePath,
        });
        sourceDoc.meta.project_id = srcReg.projectId;
        saveProject(sourcePath, sourceDoc);

        const stylePacksPath = path.join(sourcePath, 'assets', 'images', 'visual-style-packs.json');
        mkdirSync(path.dirname(stylePacksPath), { recursive: true });
        const initialPacks = [
          {
            packId: 'pack-proj-1',
            formatVersion: 1,
            name: '本书水彩风',
            scope: 'project',
            projectId: srcReg.projectId,
          },
          {
            packId: 'pack-proj-null',
            formatVersion: 1,
            name: '缺ID项目包',
            scope: 'project',
            projectId: null,
          },
          {
            packId: 'pack-global-pure',
            formatVersion: 1,
            name: '纯全局包',
            scope: 'global',
            projectId: null,
          },
          {
            packId: 'pack-global-bound',
            formatVersion: 1,
            name: '带项目ID全局包',
            scope: 'global',
            projectId: srcReg.projectId,
          },
        ];
        writeFileSync(stylePacksPath, JSON.stringify(initialPacks, null, 2), 'utf8');

        const dup = await duplicateProject(sourcePath, 'StylePackCopy');
        expect(dup.ok).toBe(true);
        if (!dup.ok || !dup.project) return;
        const newProjectId = dup.project.projectId;
        expect(newProjectId).not.toBe(srcReg.projectId);

        const copiedPacks = JSON.parse(
          readFileSync(
            path.join(dup.project.path, 'assets', 'images', 'visual-style-packs.json'),
            'utf8',
          ),
        ) as Array<Record<string, unknown>>;
        expect(copiedPacks.find((p) => p.packId === 'pack-proj-1')?.projectId).toBe(newProjectId);
        expect(copiedPacks.find((p) => p.packId === 'pack-proj-null')?.projectId).toBe(
          newProjectId,
        );
        expect(copiedPacks.find((p) => p.packId === 'pack-global-pure')?.projectId).toBeNull();
        expect(copiedPacks.find((p) => p.packId === 'pack-global-bound')?.projectId).toBe(
          newProjectId,
        );

        // Source project file remains completely untouched
        const sourcePacksAfter = JSON.parse(readFileSync(stylePacksPath, 'utf8')) as Array<
          Record<string, unknown>
        >;
        expect(sourcePacksAfter.find((p) => p.packId === 'pack-proj-1')?.projectId).toBe(
          srcReg.projectId,
        );
      });

      it('skips cleanly when visual-style-packs.json is missing or corrupt JSON without failing duplicateProject', async () => {
        const sourceMissing = path.join(baseDir, 'projects', 'StylePackMissing');
        const sourceCorrupt = path.join(baseDir, 'projects', 'StylePackCorrupt');
        allowPath(path.join(baseDir, 'projects'));

        for (const [dir, title] of [
          [sourceMissing, 'StylePackMissing'],
          [sourceCorrupt, 'StylePackCorrupt'],
        ] as const) {
          const doc = createEmptyProjectDocument(title, 'novel') as any;
          saveProject(dir, doc);
          const reg = ensureProject({
            name: title,
            type: 'novel',
            localFingerprint: dir,
            path: dir,
          });
          doc.meta.project_id = reg.projectId;
          saveProject(dir, doc);
        }

        const corruptFile = path.join(sourceCorrupt, 'assets', 'images', 'visual-style-packs.json');
        mkdirSync(path.dirname(corruptFile), { recursive: true });
        writeFileSync(corruptFile, '{not-valid-json', 'utf8');

        const dupMissing = await duplicateProject(sourceMissing, 'StylePackMissingCopy');
        expect(dupMissing.ok).toBe(true);
        if (dupMissing.ok && dupMissing.project) {
          expect(
            existsSync(
              path.join(dupMissing.project.path, 'assets', 'images', 'visual-style-packs.json'),
            ),
          ).toBe(false);
        }

        const dupCorrupt = await duplicateProject(sourceCorrupt, 'StylePackCorruptCopy');
        expect(dupCorrupt.ok).toBe(true);
      });
    });

    describe('[Macro P2-1] decon:export-style authorizes sender/project/track BEFORE checkDeconJobFreshness can mutate job status to stale', () => {
      const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
      const ORIG_DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
      const DRIFTED_DERIVED_HASH = `sha256:${'c'.repeat(64)}`;
      const NOW = new Date('2026-11-27T12:00:00.000Z');

      const STYLE_PAYLOAD: DeconStylePayload = {
        sections: { voice: '冷峻叙述。' },
        excerptAnchors: [],
        bookTitle: '拆书测试',
        materialId: 'mat-placeholder',
      };

      function mkMat(
        materialId: string,
        scope: 'project' | 'global',
        projectId: string | null,
        ratingScope: 'general' | 'adult_only',
      ): Material {
        return {
          materialId,
          scope,
          projectId,
          kind: 'prose',
          name: `材料-${materialId}`,
          format: 'txt',
          ratingScope,
          provenance: {
            medium: 'novel_text',
            tier: 'original',
            sourcePath: 'novel.txt',
            via: 'direct-read',
            extractor: 'builtin-text',
            ingestedAt: NOW.toISOString(),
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
            parseNotes: [],
            charCount: 100,
            chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
          },
          chapters: [
            {
              index: 0,
              title: '第1章',
              charStart: 0,
              charEnd: 100,
              paraStart: 0,
              paraEnd: 0,
              confidence: 'high',
              method: 'regex',
            },
          ],
          chunkSpans: [],
          contentHash: CONTENT_HASH,
          status: 'ready',
        };
      }

      it('rejects cross-project sender, cross-project job owner, nonexistent project, and adult->all-ages export WITHOUT marking the foreign/adult job stale', async () => {
        globalOwner = await bindTestGlobalMaterialOwner(baseDir);

        const projADir = path.join(baseDir, 'projects', 'DeconProjA');
        const projBDir = path.join(baseDir, 'projects', 'DeconProjB');
        mkdirSync(path.join(projADir, 'settings'), { recursive: true });
        mkdirSync(path.join(projBDir, 'settings'), { recursive: true });
        allowPath(projADir);
        allowPath(projBDir);
        writeFileSync(
          path.join(projADir, 'settings', 'writing-rules.json'),
          JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
          'utf8',
        );
        writeFileSync(
          path.join(projBDir, 'settings', 'writing-rules.json'),
          JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
          'utf8',
        );

        const recA = ensureProject({
          name: 'DeconProjA',
          type: 'novel',
          localFingerprint: projADir,
          path: projADir,
        });
        const recB = ensureProject({
          name: 'DeconProjB',
          type: 'novel',
          localFingerprint: projBDir,
          path: projBDir,
        });

        const matB = 'mat-0000000000b1';
        const matGlobalAdult = 'mat-0000000000a1';
        upsertMaterialRow(mkMat(matB, 'project', recB.projectId, 'general'));
        upsertMaterialRow(mkMat(matGlobalAdult, 'global', null, 'adult_only'));

        const freshDeps = {
          readCurrentFingerprints: () => ({
            materialContentHash: CONTENT_HASH,
            derivedHash: ORIG_DERIVED_HASH,
          }),
          now: () => NOW,
        };
        const createdB = createDeconJob(
          { materialId: matB, tier: 'coarse', dimensions: ['style'] },
          freshDeps,
        );
        const createdAdult = createDeconJob(
          { materialId: matGlobalAdult, tier: 'coarse', dimensions: ['style'] },
          freshDeps,
        );
        expect(createdB.ok).toBe(true);
        expect(createdAdult.ok).toBe(true);
        if (!createdB.ok || !createdAdult.ok) return;

        const jobBId = createdB.job.jobId;
        const jobAdultId = createdAdult.job.jobId;
        for (const jid of [jobBId, jobAdultId]) {
          transitionDeconJob(jid, 'start', undefined, freshDeps);
          transitionDeconJob(jid, 'finish', undefined, freshDeps);
          upsertDeconProduct({
            jobId: jid,
            pass: 'p4:style',
            unit: 'all',
            payload: { ...STYLE_PAYLOAD, materialId: jid },
            updatedAt: NOW.toISOString(),
          });
          expect(getDeconJob(jid)?.status).toBe('done');
        }

        // Now construct handlers with DRIFTED fingerprints so any call reaching checkDeconJobFreshness flips status to 'stale'!
        const driftedHandlers = createDeconIpcHandlers({
          readCurrentFingerprints: () => ({
            materialContentHash: CONTENT_HASH,
            derivedHash: DRIFTED_DERIVED_HASH,
          }),
          now: () => NOW,
          runPipeline: () => Promise.resolve({ status: 'done' }),
          notify: () => undefined,
        });

        senderProjects.set(401, projADir);
        senderProjects.set(402, projBDir);
        const evA = makeMainFrameEvent(401);
        const evB = makeMainFrameEvent(402);

        // 1) Cross-project sender (Window A passes Project B's projectId + jobB)
        const crossSenderRes = await driftedHandlers.exportStyleDecon(
          { jobId: jobBId, projectId: recB.projectId },
          evA,
        );
        expect(crossSenderRes.ok).toBe(false);
        expect(getDeconJob(jobBId)?.status).toBe('done');

        // 2) Cross-project private job owner (Window A passes Project A's projectId + Project B's jobB)
        const crossOwnerRes = await driftedHandlers.exportStyleDecon(
          { jobId: jobBId, projectId: recA.projectId },
          evA,
        );
        expect(crossOwnerRes.ok).toBe(false);
        expect(getDeconJob(jobBId)?.status).toBe('done');

        // 3) Nonexistent target projectId with unbound event
        const missingProjRes = await driftedHandlers.exportStyleDecon({
          jobId: jobBId,
          projectId: '99999',
        });
        expect(missingProjRes.ok).toBe(false);
        if (!missingProjRes.ok) expect(missingProjRes.error).toBe('project-not-found');
        expect(getDeconJob(jobBId)?.status).toBe('done');

        // 4) All-ages project trying to export adult_only global job
        const adultBlockedRes = await driftedHandlers.exportStyleDecon(
          { jobId: jobAdultId, projectId: recA.projectId },
          evA,
        );
        expect(adultBlockedRes.ok).toBe(false);
        expect(getDeconJob(jobAdultId)?.status).toBe('done');

        // 5) Positive: authorized Project B owner hitting drifted job DOES check freshness and marks it stale
        const authorizedStaleRes = await driftedHandlers.exportStyleDecon(
          { jobId: jobBId, projectId: recB.projectId },
          evB,
        );
        expect(authorizedStaleRes.ok).toBe(false);
        if (!authorizedStaleRes.ok) expect(authorizedStaleRes.message).toContain('失配');
        expect(getDeconJob(jobBId)?.status).toBe('stale');
      });
    });
  },
);
