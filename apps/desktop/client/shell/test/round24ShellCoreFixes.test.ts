import fs, { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconCost, DeconStylePayload, Material } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import { resolveClosureDataDir } from '../main/bootstrap/closureUserDirs';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

const fixture = vi.hoisted(() => ({
  home: '',
  watchedBySender: new Map<number, string>(),
  readNativeCost: vi.fn<(job: unknown) => Promise<DeconCost | undefined>>(),
  registerSelfWriteCalls: [] as Array<{
    target: string;
    lockHeld: boolean;
    existedAtCall: boolean;
  }>,
  publishDerivedCalls: [] as Array<{
    projectRoot: string;
    fullPath: string;
    content?: string;
    lockHeld: boolean;
  }>,
  windowEvents: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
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
    on: vi.fn(),
    once: vi.fn(),
    exit: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (channel: string, payload: unknown) => {
            fixture.windowEvents.push({ channel, payload });
          },
        },
      },
    ],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { trashItem: vi.fn(async () => undefined) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    resolveTaskModel: vi.fn(),
    assignmentThinkingControl: vi.fn(),
  };
});

vi.mock('../main/decon/deconNativeOperation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/decon/deconNativeOperation')>();
  return {
    ...actual,
    readDeconNativeCost: (job: unknown) => fixture.readNativeCost(job),
  };
});

vi.mock('../main/fs/projectWatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/projectWatcher')>();
  const { isProjectLockHeld } = await import('../main/fs/projectWriteLock');
  return {
    ...actual,
    registerSelfWrite: vi.fn((target: string) => {
      const projectDir = path.dirname(path.dirname(path.resolve(target)));
      fixture.registerSelfWriteCalls.push({
        target: path.resolve(target),
        lockHeld: isProjectLockHeld(projectDir),
        existedAtCall: fs.existsSync(target),
      });
      actual.registerSelfWrite(target);
    }),
  };
});

vi.mock('../main/ipc/projectFileIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectFileIpc')>();
  const { isProjectLockHeld } = await import('../main/fs/projectWriteLock');
  return {
    ...actual,
    publishDerivedSourceFileBestEffort: vi.fn(
      async (projectRoot: string, fullPath: string, content?: string) => {
        fixture.publishDerivedCalls.push({
          projectRoot: path.resolve(projectRoot),
          fullPath: path.resolve(fullPath),
          content,
          lockHeld: isProjectLockHeld(projectRoot),
        });
      },
    ),
  };
});

import { closeAllDbs } from '../main/db/index';
import { closeAllProjectDbs, openProjectSqliteDatabase } from '../main/db/projectDatabase';
import {
  confirmTemporalFact,
  proposeTemporalFactCandidate,
  queryTemporalFactsAtChapter,
} from '../main/db/projectLedgerTemporal';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import { getDeconJob, upsertDeconJob, upsertDeconProduct } from '../main/db/closure-decon';
import { cleanChapterDerivedStateInProjectSqlite } from '../main/ipc/safeDeleteSqliteCleanup';
import { createDeconIpcHandlers, listInterruptedDeconJobs } from '../main/ipc/deconIpc';
import { allowPath, initProjectsRoot, revokePath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { subscribeToolEventsInternal, type ToolEvent } from '../main/core/toolNotify';
import { createEmptyProjectDocument, saveProject } from '../main/sync/localProjectRepository';
import {
  DEFAULT_MIN_LOG_FLUSH_BUDGET_MS,
  createMainShutdownCoordinator,
  type MainShutdownCoordinatorDeps,
} from '../main/lifecycle/mainShutdownCoordinator';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const OTHER_DERIVED_HASH = `sha256:${'c'.repeat(64)}`;
const NOW_ISO = '2026-11-27T04:00:00.000Z';

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function mkGlobalMaterial(materialId: string): Material {
  return {
    materialId,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '示范通用拆书材料',
    format: 'txt',
    ratingScope: 'general',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'global-sample.txt',
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: NOW_ISO,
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
      charCount: 1200,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 1200,
        paraStart: 0,
        paraEnd: 2,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

function createShutdownFixture(overrides: Partial<MainShutdownCoordinatorDeps> = {}) {
  const events: string[] = [];
  const coordinatorRef: { current?: ReturnType<typeof createMainShutdownCoordinator> } = {};
  const mocks = {
    stopObservability: vi.fn(),
    onBeginQuitDrain: vi.fn(),
    sealMineruInstallation: vi.fn(),
    startNativeParseDrain: vi.fn(async () => {}),
    startSdkNwmDrain: vi.fn(async () => {}),
    retireMineruInstallation: vi.fn(async (d: Promise<void>) => {
      await d;
    }),
    getMineruMaintenanceFailure: vi.fn(() => undefined),
    startLlamaDrain: vi.fn(async () => {}),
    disposeRerankerResourcesIpc: vi.fn(),
    disposeLocalLlamaResourcesIpc: vi.fn(),
    closeH2oResourceService: vi.fn(async () => {}),
    closeRerankerResources: vi.fn(async () => {}),
    prepareEmbeddingQuit: vi.fn(async () => {}),
    closeBrowserResearchHosts: vi.fn(async () => {}),
    closeAllDialogueHosts: vi.fn(async () => {}),
    disposeAntigravityAcpHostPool: vi.fn(async () => {}),
    closeChatGPTAuth: vi.fn(async () => {}),
    disposeOpenRouterIpc: vi.fn(),
    cancelOpenRouterSignIn: vi.fn(async () => {}),
    stopSyncWatchersAndRuntimes: vi.fn(),
    closeVectorIntegration: vi.fn(async (onBefore: () => Promise<void>) => {
      await onBefore();
    }),
    stopGlobalMaterialWatcher: vi.fn(),
    sealGlobalMaterialResources: vi.fn(),
    closeAllGlobalMaterialOwners: vi.fn(async () => {}),
    finishEmbeddingQuit: vi.fn(async () => {}),
    hasBackupPendingWork: vi.fn(() => false),
    flushBackupsWithBudget: vi.fn(async () => {}),
    wasAgyBridgeUsed: vi.fn(() => false),
    disposeAllSessionTranscriptSinks: vi.fn(),
    closeDurableGatewayOnQuit: vi.fn(),
    closeAllAgentSessionDbs: vi.fn(),
    isRegistryDbOpen: vi.fn(() => false),
    purgeShowcaseGlobalSqliteData: vi.fn(),
    clearEphemeralShowcaseProject: vi.fn(),
    closeRegistryDb: vi.fn(() => {
      events.push('registry-db-closed');
    }),
    closeDesktopLogs: vi.fn(async () => {
      events.push('logs-closed');
      return { healthy: true };
    }),
    requestAppQuit: vi.fn(() => {
      coordinatorRef.current!.handleWillQuit({ preventDefault: vi.fn() });
    }),
    exitApp: vi.fn((code: number) => {
      events.push(`exit-${code}`);
    }),
  };

  const deps: MainShutdownCoordinatorDeps = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...mocks,
    ...overrides,
  };
  const coordinator = createMainShutdownCoordinator(deps);
  coordinatorRef.current = coordinator;
  return { coordinator, mocks, deps, events };
}

describe('Round 24 (Convergence #20) — Shell Core Fixes', () => {
  const tempRoots: string[] = [];
  const allowedPaths: string[] = [];
  let globalOwner: BoundTestGlobalMaterialOwner | undefined;

  beforeEach(() => {
    closeAllProjectDbs();
    closeAllDbs();
    fixture.watchedBySender.clear();
    fixture.readNativeCost.mockReset();
    fixture.registerSelfWriteCalls = [];
    fixture.publishDerivedCalls = [];
    fixture.windowEvents = [];
    registerShowcaseSenderProjectResolver((senderId) => fixture.watchedBySender.get(senderId));

    const root = mkdtempSync(path.join(os.tmpdir(), 'closure-r24-shell-core-'));
    tempRoots.push(root);
    fixture.home = path.join(root, 'home');
    mkdirSync(path.join(resolveClosureDataDir({ homedir: fixture.home }), 'data'), {
      recursive: true,
    });
    initProjectsRoot(path.join(fixture.home, 'Documents'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    registerShowcaseSenderProjectResolver(null);
    await globalOwner?.close();
    globalOwner = undefined;
    closeAllProjectDbs();
    closeAllDbs();
    for (const p of allowedPaths.splice(0)) {
      try {
        revokePath(p);
      } catch {
        /* noop */
      }
    }
  });

  afterAll(() => {
    closeAllProjectDbs();
    closeAllDbs();
    for (const root of tempRoots) rmBestEffort(root);
  });

  describe.skipIf(!sqliteUsable)(
    '[Micro P1-3] safeDeleteSqliteCleanup preserves & reopens/stitches prior project_temporal_facts',
    () => {
      function createTemporalProject(name: string, chapterIds: string[]) {
        const dir = path.join(fixture.home, 'Documents', 'Closure', name);
        mkdirSync(path.join(dir, 'chapters'), { recursive: true });
        allowPath(dir);
        allowedPaths.push(dir);
        const doc = createEmptyProjectDocument(name, 'novel') as any;
        doc.meta.id = '24001';
        doc.novel = {
          volumes: [],
          chapters: chapterIds.map((id, idx) => ({
            id,
            title: `第${idx + 1}章`,
            sort_order: idx,
            status: 'draft',
            sections: [
              { id: `sec-${id}`, title: '正文', sort_order: 0, content_file: `chapters/${id}.md` },
            ],
          })),
        };
        saveProject(dir, doc);
        return { projectDir: dir, projectId: '24001' };
      }

      it('deletes facts from the deleted tail chapter and reopens the prior superseded fact to confirmed (NULL valid_to) without picking earlier facts', () => {
        const chapters = ['ch-0', 'ch-1', 'ch-2'];
        const { projectDir, projectId } = createTemporalProject('temporal-reopen', chapters);
        const db = openProjectSqliteDatabase(projectDir);

        const f0 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'status',
          factKind: 'state',
          value: 'childhood',
          sourceChapterId: 'ch-0',
          validFromChapterId: 'ch-0',
          chapterOrder: chapters,
          nowMs: 1000,
        });
        const f1 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'status',
          factKind: 'state',
          value: 'healthy',
          sourceChapterId: 'ch-1',
          validFromChapterId: 'ch-1',
          chapterOrder: chapters,
          nowMs: 2000,
        });
        const f2 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'status',
          factKind: 'state',
          value: 'injured',
          sourceChapterId: 'ch-2',
          validFromChapterId: 'ch-2',
          chapterOrder: chapters,
          nowMs: 3000,
        });
        expect(
          confirmTemporalFact(db, {
            factId: f0.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 1001,
          }).confirmed,
        ).toBe(true);
        expect(
          confirmTemporalFact(db, {
            factId: f1.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 2001,
          }).confirmed,
        ).toBe(true);
        expect(
          confirmTemporalFact(db, {
            factId: f2.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 3001,
          }).confirmed,
        ).toBe(true);

        // Verify pre-delete state: f0 -> ch-1 (superseded), f1 -> ch-2 (superseded), f2 -> NULL (confirmed)
        const f1Before = db
          .prepare(
            'SELECT valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get(f1.factId) as { valid_to_chapter_id: string | null; status: string };
        expect(f1Before).toEqual({ valid_to_chapter_id: 'ch-2', status: 'superseded' });

        cleanChapterDerivedStateInProjectSqlite(projectDir, 'ch-2', ['chapters/ch-2.md']);

        // ch-2 fact is deleted
        expect(
          db.prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ?').get(f2.factId),
        ).toBeUndefined();
        // ch-1 prior fact is PRESERVED and reopened to confirmed with NULL valid_to_chapter_id
        const f1After = db
          .prepare(
            'SELECT valid_from_chapter_id, valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get(f1.factId) as {
          valid_from_chapter_id: string | null;
          valid_to_chapter_id: string | null;
          status: string;
        };
        expect(f1After).toEqual({
          valid_from_chapter_id: 'ch-1',
          valid_to_chapter_id: null,
          status: 'confirmed',
        });
        // ch-0 earlier fact remains untouched
        const f0After = db
          .prepare(
            'SELECT valid_from_chapter_id, valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get(f0.factId) as {
          valid_from_chapter_id: string | null;
          valid_to_chapter_id: string | null;
          status: string;
        };
        expect(f0After).toEqual({
          valid_from_chapter_id: 'ch-0',
          valid_to_chapter_id: 'ch-1',
          status: 'superseded',
        });

        // Query at ch-1 on surviving chapter order ['ch-0', 'ch-1'] returns f1 ('healthy')
        const activeAtCh1 = queryTemporalFactsAtChapter(db, {
          projectId,
          chapterOrder: ['ch-0', 'ch-1'],
          atChapterId: 'ch-1',
          subjectKey: 'hero',
          predicate: 'status',
        });
        expect(activeAtCh1.map((x) => x.value)).toEqual(['healthy']);
      });

      it('stitches a prior fact to the earliest surviving later successor when deleting a middle chapter, and respects rating_scope & non-superseded status', () => {
        const chapters = ['ch-1', 'ch-2', 'ch-3', 'ch-4'];
        const { projectDir, projectId } = createTemporalProject('temporal-stitch', chapters);
        const db = openProjectSqliteDatabase(projectDir);

        const f1 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'location',
          factKind: 'state',
          value: 'village',
          sourceChapterId: 'ch-1',
          validFromChapterId: 'ch-1',
          chapterOrder: chapters,
          nowMs: 1000,
        });
        const f2 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'location',
          factKind: 'state',
          value: 'forest',
          sourceChapterId: 'ch-2',
          validFromChapterId: 'ch-2',
          chapterOrder: chapters,
          nowMs: 2000,
        });
        const f3 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'location',
          factKind: 'state',
          value: 'capital',
          sourceChapterId: 'ch-3',
          validFromChapterId: 'ch-3',
          chapterOrder: chapters,
          nowMs: 3000,
        });
        const f4 = proposeTemporalFactCandidate(db, {
          projectId,
          subjectKey: 'hero',
          subjectName: '林青',
          predicate: 'location',
          factKind: 'state',
          value: 'palace',
          sourceChapterId: 'ch-4',
          validFromChapterId: 'ch-4',
          chapterOrder: chapters,
          nowMs: 4000,
        });
        expect(
          confirmTemporalFact(db, {
            factId: f1.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 1001,
          }).confirmed,
        ).toBe(true);
        expect(
          confirmTemporalFact(db, {
            factId: f2.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 2001,
          }).confirmed,
        ).toBe(true);
        expect(
          confirmTemporalFact(db, {
            factId: f3.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 3001,
          }).confirmed,
        ).toBe(true);
        expect(
          confirmTemporalFact(db, {
            factId: f4.factId,
            projectId,
            chapterOrder: chapters,
            nowMs: 4001,
          }).confirmed,
        ).toBe(true);

        // Insert a non-superseded rejected row bounded by ch-2 & an adult_only successor at ch-3 for another predicate
        db.prepare(
          `INSERT INTO project_temporal_facts (
           fact_id, project_id, world_group_id, subject_key, subject_name, predicate,
           fact_kind, value, source_chapter_id, valid_from_chapter_id, valid_to_chapter_id,
           status, locked, rating_scope, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, 'state', ?, 'ch-1', 'ch-1', 'ch-2', ?, 0, ?, ?, ?)`,
        ).run(
          'f-rejected-prior',
          projectId,
          'hero',
          '林青',
          'mood',
          'calm',
          'rejected',
          'general',
          1000,
          1000,
        );
        db.prepare(
          `INSERT INTO project_temporal_facts (
           fact_id, project_id, world_group_id, subject_key, subject_name, predicate,
           fact_kind, value, source_chapter_id, valid_from_chapter_id, valid_to_chapter_id,
           status, locked, rating_scope, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, 'state', ?, 'ch-1', 'ch-1', 'ch-2', ?, 0, ?, ?, ?)`,
        ).run(
          'f-general-isolated',
          projectId,
          'hero',
          '林青',
          'bond',
          'ally',
          'superseded',
          'general',
          1000,
          1000,
        );
        db.prepare(
          `INSERT INTO project_temporal_facts (
           fact_id, project_id, world_group_id, subject_key, subject_name, predicate,
           fact_kind, value, source_chapter_id, valid_from_chapter_id, valid_to_chapter_id,
           status, locked, rating_scope, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, 'state', ?, 'ch-3', 'ch-3', NULL, ?, 0, ?, ?, ?)`,
        ).run(
          'f-adult-successor',
          projectId,
          'hero',
          '林青',
          'bond',
          'lover',
          'confirmed',
          'adult_only',
          3000,
          3000,
        );

        cleanChapterDerivedStateInProjectSqlite(projectDir, 'ch-2', ['chapters/ch-2.md']);

        // f2 deleted; f1 stitched directly to earliest surviving successor ch-3 (not ch-4), stays superseded
        expect(
          db.prepare('SELECT * FROM project_temporal_facts WHERE fact_id = ?').get(f2.factId),
        ).toBeUndefined();
        const f1After = db
          .prepare(
            'SELECT valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get(f1.factId) as { valid_to_chapter_id: string | null; status: string };
        expect(f1After).toEqual({ valid_to_chapter_id: 'ch-3', status: 'superseded' });

        // Query over surviving chapters ['ch-1', 'ch-3', 'ch-4'] yields exact continuous timeline
        const remainingOrder = ['ch-1', 'ch-3', 'ch-4'];
        expect(
          queryTemporalFactsAtChapter(db, {
            projectId,
            chapterOrder: remainingOrder,
            atChapterId: 'ch-1',
            subjectKey: 'hero',
            predicate: 'location',
          }).map((x) => x.value),
        ).toEqual(['village']);
        expect(
          queryTemporalFactsAtChapter(db, {
            projectId,
            chapterOrder: remainingOrder,
            atChapterId: 'ch-3',
            subjectKey: 'hero',
            predicate: 'location',
          }).map((x) => x.value),
        ).toEqual(['capital']);
        expect(
          queryTemporalFactsAtChapter(db, {
            projectId,
            chapterOrder: remainingOrder,
            atChapterId: 'ch-4',
            subjectKey: 'hero',
            predicate: 'location',
          }).map((x) => x.value),
        ).toEqual(['palace']);

        // Rejected row keeps status = 'rejected' (only clears valid_to_chapter_id)
        const rejAfter = db
          .prepare(
            'SELECT valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get('f-rejected-prior') as { valid_to_chapter_id: string | null; status: string };
        expect(rejAfter).toEqual({ valid_to_chapter_id: null, status: 'rejected' });

        // General fact is NOT cross-stitched to adult_only successor; it reopens to confirmed
        const genAfter = db
          .prepare(
            'SELECT valid_to_chapter_id, status FROM project_temporal_facts WHERE fact_id = ?',
          )
          .get('f-general-isolated') as { valid_to_chapter_id: string | null; status: string };
        expect(genAfter).toEqual({ valid_to_chapter_id: null, status: 'confirmed' });
      });
    },
  );

  describe.skipIf(!sqliteUsable)(
    '[Macro P1-1] 00000 showcase-readonly decon read handlers perform zero global SQLite writes',
    () => {
      const MAT_ID = 'mat-000000002401';
      const SHOWCASE_SENDER_ID = 24001;
      const NORMAL_SENDER_ID = 24002;

      it('skips orphan reconciliation in decon:list / listInterruptedDeconJobs and projects nativeCost + stale freshness in-memory only in decon:get/products/reports under 00000 sandbox', async () => {
        const showcaseDir = path.join(
          fixture.home,
          'Documents',
          'Closure',
          'showcase-sandbox',
          'magical-girl-rice-shower',
        );
        const normalDir = path.join(fixture.home, 'Documents', 'Closure', 'normal-book-r24');
        mkdirSync(path.join(showcaseDir, 'settings'), { recursive: true });
        mkdirSync(path.join(normalDir, 'settings'), { recursive: true });
        writeFileSync(path.join(showcaseDir, 'project.yaml'), 'meta:\n  name: Showcase\n', 'utf-8');
        writeFileSync(path.join(normalDir, 'project.yaml'), 'meta:\n  name: Normal\n', 'utf-8');
        allowPath(showcaseDir);
        allowPath(normalDir);
        allowedPaths.push(showcaseDir, normalDir);

        globalOwner = await bindTestGlobalMaterialOwner(fixture.home);
        ensureProject({
          name: 'Normal',
          type: 'novel',
          localFingerprint: path.resolve(normalDir),
          path: path.resolve(normalDir),
        });
        upsertMaterialRow(mkGlobalMaterial(MAT_ID));

        const initialCost: DeconCost = {
          totalTokens: 100,
          calls: 1,
          byPass: { p1a: { tokens: 100, calls: 1 } },
          estimated: true,
        };
        const projectedCost: DeconCost = {
          totalTokens: 777,
          calls: 4,
          byPass: { p1a: { tokens: 777, calls: 4 } },
          estimated: false,
        };

        const JOB_ID = 'decon-000000002401';
        upsertDeconJob({
          jobId: JOB_ID,
          materialRef: `global:${MAT_ID}`,
          tier: 'coarse',
          dimensions: [],
          status: 'running',
          budget: { totalTokens: 50_000, perPass: {} },
          cost: initialCost,
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
          error: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        });

        fixture.watchedBySender.set(SHOWCASE_SENDER_ID, showcaseDir);
        fixture.watchedBySender.set(NORMAL_SENDER_ID, normalDir);
        fixture.readNativeCost.mockResolvedValue(projectedCost);

        let currentDerivedHash = DERIVED_HASH;
        const handlers = createDeconIpcHandlers({
          readCurrentFingerprints: () => ({
            materialContentHash: CONTENT_HASH,
            derivedHash: currentDerivedHash,
          }),
          readMaterialDerivedText: () => null,
          now: () => new Date('2026-11-27T05:00:00.000Z'),
        });

        const showcaseEvent = makeMainEvent(SHOWCASE_SENDER_ID);

        // 1) decon:list under 00000 MUST NOT reconcile orphan running job into paused in SQLite
        const listed = await handlers.listDecon({}, showcaseEvent);
        expect(listed.map((j) => j.jobId)).toContain(JOB_ID);
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        // 2) listInterruptedDeconJobs(showcaseDir) MUST NOT reconcile orphan running job either
        listInterruptedDeconJobs(showcaseDir);
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        // 3) decon:get under 00000 MUST project nativeCost in-memory WITHOUT writing to SQLite
        const detail = await handlers.getDecon({ jobId: JOB_ID }, showcaseEvent);
        expect(detail).not.toBeNull();
        expect(detail?.job.cost).toEqual(projectedCost);
        expect(getDeconJob(JOB_ID)?.cost).toEqual(initialCost);

        // 4) Fingerprint mismatch under 00000 in getDecon / productsDecon / reportsDecon / listPlotRulerSourcesDecon MUST NOT mutate status to 'stale' in SQLite
        currentDerivedHash = OTHER_DERIVED_HASH;
        const staleGet = await handlers.getDecon({ jobId: JOB_ID }, showcaseEvent);
        expect(staleGet?.fresh).toBe(false);
        expect(staleGet?.freshReason).toBe('stale');
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        const staleProducts = await handlers.productsDecon({ jobId: JOB_ID }, showcaseEvent);
        expect(staleProducts).toEqual({ fresh: false, freshReason: 'stale', products: [] });
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        const staleReports = await handlers.reportsDecon({ jobId: JOB_ID }, showcaseEvent);
        expect(staleReports).toEqual({
          fresh: false,
          freshReason: 'stale',
          list: [],
          report: null,
        });
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        const staleRuler = await handlers.listPlotRulerSourcesDecon({}, showcaseEvent);
        expect(staleRuler.ok).toBe(true);
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        // Direct exportStyleDecon call under 00000 MUST reject BEFORE checkDeconJobFreshness mutates status to 'stale'
        await expect(
          handlers.exportStyleDecon({ jobId: JOB_ID, projectId: '00000' }, showcaseEvent),
        ).rejects.toThrow('showcase-sandbox-readonly');
        expect(getDeconJob(JOB_ID)?.status).toBe('running');

        // 5) Control check: under a normal project sender, decon:list reconciles orphan running -> paused & decon:get persists nativeCost
        currentDerivedHash = DERIVED_HASH;
        const normalEvent = makeMainEvent(NORMAL_SENDER_ID);
        await handlers.listDecon({}, normalEvent);
        expect(getDeconJob(JOB_ID)?.status).toBe('paused');

        await handlers.getDecon({ jobId: JOB_ID }, normalEvent);
        expect(getDeconJob(JOB_ID)?.cost).toEqual(projectedCost);
      });
    },
  );

  describe.skipIf(!sqliteUsable)(
    '[Macro P2-1] decon:export-style calls registerSelfWrite, notifyUI, and lazy publishDerivedSourceFileBestEffort',
    () => {
      it('registers self-write before atomicWriteFileSync inside lock, then notifies UI and publishes derived index without static derivedIndexBus import', async () => {
        // Static guard: deconIpc.ts must never statically import derivedIndexBus (prevents TDZ cycles)
        const deconIpcSource = readFileSync(
          path.resolve(__dirname, '../main/ipc/deconIpc.ts'),
          'utf-8',
        );
        expect(deconIpcSource).not.toMatch(/^import\s+[^;]*derivedIndexBus/m);

        const projectDir = path.join(fixture.home, 'Documents', 'Closure', 'style-export-r24');
        mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
        writeFileSync(path.join(projectDir, 'project.yaml'), 'meta:\n  name: StyleBook\n', 'utf-8');
        allowPath(projectDir);
        allowedPaths.push(projectDir);

        globalOwner = await bindTestGlobalMaterialOwner(fixture.home);
        ensureProject({
          name: 'StyleBook',
          type: 'novel',
          localFingerprint: path.resolve(projectDir),
          path: path.resolve(projectDir),
        });
        const projectId = getProject(path.resolve(projectDir))!.projectId;

        const STYLE_JOB_ID = 'decon-000000002402';
        const matId = 'mat-000000002402';
        upsertMaterialRow(mkGlobalMaterial(matId));
        upsertDeconJob({
          jobId: STYLE_JOB_ID,
          materialRef: `global:${matId}`,
          tier: 'coarse',
          dimensions: ['style'],
          status: 'done',
          budget: { totalTokens: 50_000, perPass: {} },
          cost: { totalTokens: 10, calls: 1, byPass: {}, estimated: true },
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
          error: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
        });

        const stylePayload: DeconStylePayload = {
          sections: {
            voice: '冷静克制的叙事腔调。',
            stats: '- 句子长度：均值 18.0 字（最短 6 / 最长 44，离散度 8.2，样本数 210）',
            syntax: '短句收束，节奏紧凑。',
            excerpt: '```text\n风格测试正文节选。\n```',
            appendix:
              '来源：《样本书》（材料 mat-000000002402）。本报告为本地拆书私用的节选级引用。',
          },
          excerptAnchors: [
            { chapterIndex: 0, charStart: 0, charEnd: 12, paraStart: 0, paraEnd: 1 },
          ],
          bookTitle: '样本书',
          materialId: matId,
        };
        upsertDeconProduct({
          jobId: STYLE_JOB_ID,
          pass: 'p4:style',
          unit: 'all',
          payload: stylePayload,
          updatedAt: NOW_ISO,
        });

        const internalEvents: ToolEvent[] = [];
        const unsubscribe = subscribeToolEventsInternal((ev) => internalEvents.push(ev));
        try {
          const handlers = createDeconIpcHandlers({
            readCurrentFingerprints: () => ({
              materialContentHash: CONTENT_HASH,
              derivedHash: DERIVED_HASH,
            }),
            readMaterialDerivedText: () => null,
          });
          const res = await handlers.exportStyleDecon({ jobId: STYLE_JOB_ID, projectId });
          expect(res).toMatchObject({ ok: true });

          const targetPath = path.resolve(projectDir, 'settings', 'style.md');
          expect(fs.existsSync(targetPath)).toBe(true);
          const writtenContent = readFileSync(targetPath, 'utf-8');

          // 1) registerSelfWrite called inside withProjectLock BEFORE files existed on disk
          //    (settings/style.md projection + settings/writing-rules.json styleConfirmed sync)
          const writingRulesPath = path.resolve(projectDir, 'settings', 'writing-rules.json');
          expect(fixture.registerSelfWriteCalls).toEqual([
            {
              target: targetPath,
              lockHeld: true,
              existedAtCall: false,
            },
            {
              target: writingRulesPath,
              lockHeld: true,
              existedAtCall: false,
            },
          ]);

          // 2) notifyUI emitted file:changed for /settings/style.md (both internal bus & BrowserWindow)
          expect(internalEvents).toContainEqual({
            type: 'file:changed',
            projectPath: path.resolve(projectDir),
            path: '/settings/style.md',
          });
          expect(fixture.windowEvents).toContainEqual({
            channel: 'tool:event',
            payload: {
              type: 'file:changed',
              projectPath: path.resolve(projectDir),
              path: '/settings/style.md',
            },
          });

          // 3) publishDerivedSourceFileBestEffort called AFTER lock release with target & content
          expect(fixture.publishDerivedCalls).toHaveLength(1);
          expect(fixture.publishDerivedCalls[0]).toEqual({
            projectRoot: path.resolve(projectDir),
            fullPath: targetPath,
            content: writtenContent,
            lockHeld: false,
          });
        } finally {
          unsubscribe();
        }
      });
    },
  );

  describe('[Micro P2-4] MainShutdownCoordinator reserves minimum log flush budget so closeDesktopLogs is never starved to 0ms', () => {
    it('gives closeDesktopLogs at least DEFAULT_MIN_LOG_FLUSH_BUDGET_MS (250ms) even after Phase 3 exhausts remainingQuitBudget()', async () => {
      vi.useFakeTimers();
      let logFlushCompleted = false;
      const closeDesktopLogs = vi.fn(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        logFlushCompleted = true;
        return { healthy: true };
      });
      const { coordinator, mocks } = createShutdownFixture({
        graceBudgetMs: 6_000,
        backupFlushBudgetMs: 2_000,
        logFlushCapMs: 1_000,
        hasBackupPendingWork: vi.fn(() => true),
        flushBackupsWithBudget: vi.fn(() => new Promise<void>(() => {})), // hangs until belt timer expires
        wasAgyBridgeUsed: vi.fn(() => true),
        closeDesktopLogs,
      });

      coordinator.handleWillQuit({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);

      // Phase 3 AGY grace (5750ms) + backup belt (3000ms) exhausts graceBudgetMs (remainingQuitBudget() === 0).
      await vi.advanceTimersByTimeAsync(8_750);
      expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
      expect(closeDesktopLogs).toHaveBeenCalledOnce();
      // Must NOT exit prematurely at 0ms while closeDesktopLogs is flushing!
      expect(logFlushCompleted).toBe(false);
      expect(mocks.exitApp).not.toHaveBeenCalled();

      // At +199ms still waiting; at +200ms closeDesktopLogs finishes cleanly and triggers exitApp(0)
      await vi.advanceTimersByTimeAsync(199);
      expect(mocks.exitApp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(logFlushCompleted).toBe(true);
      expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);
    });

    it('bounds a permanently hung closeDesktopLogs at DEFAULT_MIN_LOG_FLUSH_BUDGET_MS (250ms) after budget exhaustion, and respects smaller logFlushCapMs', async () => {
      vi.useFakeTimers();
      const closeDesktopLogsHung = vi.fn(() => new Promise<{ healthy: boolean }>(() => {}));
      const { coordinator, mocks } = createShutdownFixture({
        graceBudgetMs: 6_000,
        backupFlushBudgetMs: 2_000,
        logFlushCapMs: 1_000,
        hasBackupPendingWork: vi.fn(() => false),
        wasAgyBridgeUsed: vi.fn(() => true),
        closeDesktopLogs: closeDesktopLogsHung,
      });

      coordinator.handleWillQuit({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);

      // AGY grace reserves 250ms -> fires at 5750ms, leaving 250ms for closeDesktopLogs within 6000ms total budget
      await vi.advanceTimersByTimeAsync(5_750);
      expect(mocks.closeRegistryDb).toHaveBeenCalledOnce();
      expect(closeDesktopLogsHung).toHaveBeenCalledOnce();
      expect(mocks.exitApp).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(DEFAULT_MIN_LOG_FLUSH_BUDGET_MS - 1);
      expect(mocks.exitApp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);

      // Smaller logFlushCapMs (100ms) caps the floor so caller-provided cap is never exceeded
      const closeDesktopLogsCapped = vi.fn(() => new Promise<{ healthy: boolean }>(() => {}));
      const capped = createShutdownFixture({
        graceBudgetMs: 2_000,
        logFlushCapMs: 100,
        hasBackupPendingWork: vi.fn(() => false),
        wasAgyBridgeUsed: vi.fn(() => true),
        closeDesktopLogs: closeDesktopLogsCapped,
      });
      capped.coordinator.handleWillQuit({ preventDefault: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1_900);
      expect(closeDesktopLogsCapped).toHaveBeenCalledOnce();
      expect(capped.mocks.exitApp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(99);
      expect(capped.mocks.exitApp).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(capped.mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0);
    });
  });
});
