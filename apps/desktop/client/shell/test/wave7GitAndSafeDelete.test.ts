import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  createEmptyAtlas,
  makeAtlasCommand,
  applyAtlasCommand,
  serializeAtlasDocument,
} from '@closure/shared-contracts/atlas';
import { projectDocumentSchema } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (_e: unknown, ...args: unknown[]) => Promise<unknown>>(),
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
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
    handle: vi.fn(
      (channel: string, handler: (_e: unknown, ...args: unknown[]) => Promise<unknown>) => {
        fixture.ipcHandlers.set(channel, (e: unknown, ...args: unknown[]) => {
          const ev =
            e && typeof e === 'object' && Object.keys(e as object).length === 0
              ? (() => {
                  const mainFrame = { isDestroyed: () => false };
                  return {
                    sender: { id: 1, mainFrame, isDestroyed: () => false },
                    senderFrame: mainFrame,
                  };
                })()
              : e;
          return handler(ev, ...args);
        });
      },
    ),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: vi.fn((channel: string, payload: unknown) => {
            fixture.sentEvents.push({ channel, payload });
          }),
        },
      },
    ]),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showErrorBox: vi.fn(),
  },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  Tray: vi.fn(),
  nativeImage: { createFromPath: vi.fn(), createEmpty: vi.fn() },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  protocol: { handle: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  shell: { trashItem: vi.fn(async () => undefined), openPath: vi.fn(), openExternal: vi.fn() },
}));

vi.mock('electron-updater', () => ({ default: {} }));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/modelGatewayIpc')>()),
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
  };
});

import { allowPath } from '../main/core/pathGuard';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import {
  WORKBENCH_DISCUSSION_READ_TOOLS,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject, purgeProjectDerivedRows } from '../main/db/projectRepository';
import {
  getCustomWorldTable,
  listCustomWorldTables,
  mutateCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { openClosurePiStorage } from '../main/runtime/piDurable/storage';
import { assertNoPendingNativeRestore } from '../main/runtime/piDurable/nativeRestoreReceipt';
import { isProtectedRuntimePiece, qualifyRestoreFootprint } from '../main/fs/restoreProtection';
import { ensureOrisonGitIgnore } from '../main/fs/localHistory';
import { reconcileProjectSources } from '../main/fs/sourceObserver';
import type { NativeRestoreWriteOwner } from '../main/runtime/piDurable/nativeRestoreAuthorWrite';
import {
  createGitBranchSwitchCoordinator,
  createGitRestoreCoordinator,
  type GitBranchSwitchResult,
} from '../main/ipc/gitRestoreCoordinator';
import {
  createNode,
  getFileAtCommitWithDiff,
  initRepo,
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../main/ipc/gitIpc';
import {
  createMilestoneCheckpoint,
  getTimelineRadarSummary,
} from '../main/ipc/milestoneCheckpointService';
import {
  gitCommitHandler,
  gitCreateCheckpointHandler,
  gitDiffHandler,
  proposeGitRestoreHandler,
} from '../main/ipc/toolHandlers/gitHandlers';
import {
  planCardRelationDelta,
  planCharacterGraphDelta,
  readCharacterGraphWriteState,
} from '../main/characterGraph/commands';
import { deleteDeepInquiryRun, deleteDeepReadingSession } from '../main/ipc/deepInquiryIpc';
import { resolveInquiryDbPath } from '../main/runtime/deepInquiry/sqliteStore';
import {
  applyStudioCommand,
  STUDIO_STATE_RELATIVE,
  trashStudioMediaAsset,
  type StudioState,
} from '../main/imageStudio/store';
import { mapStoredChaptersFromDocument, mergeSortedDiskWithStored } from '../main/ipc/projectIpc';
import {
  executeChapterRollback,
  executeSafeDelete,
  listTrashEntries,
  previewDeleteImpact,
  registerSafeDeleteIpc,
  restoreTrashEntry,
} from '../main/ipc/safeDeleteCoordinator';
import {
  deleteImpactPreviewHandler,
  proposeChapterRollbackHandler,
  proposeSafeDeleteHandler,
} from '../main/ipc/toolHandlers/safeDeleteHandlers';
import { rmBestEffort } from './rmBestEffort';

function makeToolCtx(projectDir: string, params: Record<string, unknown>) {
  return {
    params,
    projectDir,
    sessionId: 'test-session',
    abort: new AbortController().signal,
  };
}

function createRegisteredNovelProject(rootDir: string, folderName: string) {
  const projectDir = path.join(rootDir, folderName);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  allowPath(projectDir);

  const doc = createEmptyProjectDocument(folderName, 'novel');
  const reg = ensureProject({
    name: folderName,
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  doc.meta.project_id = reg.projectId;
  doc.narrative_domain = { version: 1, cardNodes: [], issues: [] } as any;
  saveProject(projectDir, doc);
  return { projectDir, projectId: reg.projectId, workId: doc.meta.id, doc };
}

function sealNoopResources(owner: NativeRestoreWriteOwner): void {
  for (const kind of [
    'agent',
    'native',
    'materials',
    'backup',
    'transcripts',
    'watchers',
  ] as const) {
    owner.attach(kind, {
      assertSealed() {},
      async drain() {},
      release() {},
    });
  }
}

function wireGitCoordinatorsForTest() {
  const executeRestore = createGitRestoreCoordinator({ sealResources: sealNoopResources });
  const executeBranchSwitch = createGitBranchSwitchCoordinator({
    sealResources: sealNoopResources,
  });
  setRestoreProjectRunChecker(() => false);
  setRestoreSourceReconciler(async (p) => {
    const out = reconcileProjectSources(p, { channel: 'git-restore' });
    if ('error' in out) {
      return {
        state: 'failed',
        errorCode: 'reconcile-failed',
        totalFailures: 1,
        failures: [out.error],
      };
    }
    return {
      state: out.failures.length ? 'failed' : 'completed',
      ...(out.failures.length
        ? {
            errorCode: 'reconcile-failed',
            totalFailures: out.failures.length,
            failures: out.failures.slice(0, 16),
          }
        : {}),
    };
  });
  registerGitIpc(
    (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
    executeRestore,
    executeBranchSwitch,
  );
}

describe('Wave 7 Batch 2A — M9 Git Timeline & M8 SafeDelete / Chapter Rollback', () => {
  let rootTempDir = '';
  const origResourcesDesc = Object.getOwnPropertyDescriptor(process, 'resourcesPath');

  beforeEach(() => {
    closeDb();
    resetSqliteVecState();
    fixture.ipcHandlers.clear();
    fixture.sentEvents = [];
    const nativeTmp = fs.realpathSync.native(tmpdir());
    rootTempDir = fs.realpathSync.native(mkdtempSync(path.join(nativeTmp, 'closure-w7-git-del-')));
    fixture.home = path.join(rootTempDir, 'home');
    const resourcesDir = path.join(rootTempDir, 'resources');
    mkdirSync(fixture.home, { recursive: true });
    mkdirSync(path.join(resourcesDir, 'craft-kb'), { recursive: true });
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesDir });
    allowPath(rootTempDir);
    getDb();
  });

  afterEach(() => {
    setRestoreSourceReconciler(undefined);
    setRestoreProjectRunChecker(null);
    if (origResourcesDesc) {
      Object.defineProperty(process, 'resourcesPath', origResourcesDesc);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
    closeDb();
    if (rootTempDir) {
      rmBestEffort(rootTempDir);
    }
  });

  afterAll(() => {
    closeDb();
  });

  it('M9.1 protects dual-namespace (.closure & .orison) inquiry.sqlite + trash across restoreProtection and ExecuteGitRestore', async () => {
    expect(isProtectedRuntimePiece('.closure/runtime/pi-durable.sqlite')).toBe(true);
    expect(isProtectedRuntimePiece('.closure/inquiry/inquiry.sqlite')).toBe(true);
    expect(isProtectedRuntimePiece('.closure/inquiry/inquiry.sqlite-wal')).toBe(true);
    expect(isProtectedRuntimePiece('.closure/inquiry/inquiry.sqlite-shm')).toBe(true);
    expect(isProtectedRuntimePiece('.closure/trash/op_01/manifest.json')).toBe(true);
    expect(isProtectedRuntimePiece('.orison/inquiry/inquiry.sqlite')).toBe(true);
    expect(isProtectedRuntimePiece('.orison/trash/op_legacy/manifest.json')).toBe(true);
    expect(isProtectedRuntimePiece('chapters/ch_01.md')).toBe(false);
    expect(isProtectedRuntimePiece('project.yaml')).toBe(false);

    const { projectDir, projectId } = createRegisteredNovelProject(rootTempDir, 'm9-restore-proj');
    ensureOrisonGitIgnore(projectDir);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n初版内容', 'utf8');
    await initRepo(projectDir);
    const firstLog = await git.log({ fs, dir: projectDir, depth: 1 });
    const firstOid = firstLog[0]!.oid;

    // Seed protected runtime files under .closure/inquiry and .closure/trash
    const inquiryDir = path.join(projectDir, '.closure', 'inquiry');
    const trashDir = path.join(projectDir, '.closure', 'trash', 'keep_me');
    mkdirSync(inquiryDir, { recursive: true });
    mkdirSync(trashDir, { recursive: true });
    const inquiryDbFile = path.join(inquiryDir, 'inquiry.sqlite');
    const inqDb = new Database(inquiryDbFile);
    inqDb.exec(
      "CREATE TABLE inquiry_runs (run_id TEXT PRIMARY KEY); INSERT INTO inquiry_runs VALUES ('run_live');",
    );
    inqDb.close();
    writeFileSync(path.join(trashDir, 'manifest.json'), '{"version":1,"opId":"keep_me"}', 'utf8');

    // Advance commit with ch_02 + orphan SQLite rows
    const docV2 = loadProject(projectDir)!;
    docV2.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一集' } as any,
      { id: 'ep_02', index: 1, title: '第二集' } as any,
    ];
    docV2.novel = {
      ...(docV2.novel ?? {}),
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 10,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 'ch_01_main', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 10 },
          ],
        } as any,
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 12,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 'ch_02_main', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 12 },
          ],
        } as any,
      ],
    };
    saveProject(projectDir, docV2);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n新增章节正文', 'utf8');
    await createNode(projectDir, 'feat: write ch_02');
    reconcileProjectSources(projectDir);

    await expect(qualifyRestoreFootprint(projectDir, firstOid)).resolves.toBeUndefined();

    // Seed ch_02 / ep_02 derived rows in projects.db
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text, chapter_id)
       VALUES (?, ?, 'chapter', 'chapter', 'ch_02', '新增章节正文', '新增章节正文', 'ch_02')`,
    ).run(`${projectId}:ch_02#c0`, projectId);
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text)
       VALUES (?, ?, 'chapter_summary', 'chapter_summary', 'ep_02', '第二章梗概', '第二章梗概')`,
    ).run(`${projectId}:ep_02#summary`, projectId);

    wireGitCoordinatorsForTest();
    const restoreHandler = fixture.ipcHandlers.get('git:restore-version')!;
    const restoreRes = (await restoreHandler(
      {},
      {
        projectPath: projectDir,
        targetOid: firstOid,
        actionId: 'w7-restore-action-1',
      },
    )) as { state: string; effect: string };
    expect(restoreRes.state).toBe('restored');
    expect(restoreRes.effect).toBe('confirmed');
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_02.md'))).toBe(false);
    // Protected runtime files must survive untouched!
    expect(existsSync(inquiryDbFile)).toBe(true);
    expect(existsSync(path.join(trashDir, 'manifest.json'))).toBe(true);

    // Orphan ch_02 chunk & ep_02 #summary entries were reconciled out of projects.db
    const remainingCh2Entries = db
      .prepare(
        "SELECT entry_id FROM closure_entry WHERE project_id = ? AND (chapter_id = 'ch_02' OR entry_id = ?)",
      )
      .all(projectId, `${projectId}:ep_02#summary`);
    expect(remainingCh2Entries).toEqual([]);
  });

  it('M9.2 stages deletions while ignoring runtime paths, computes unified diffs, reads file-at-commit with diff, creates checkpoints, and keeps propose_git_restore read-only', async () => {
    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'm9-git-tools');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '第一行\n第二行\n第三行\n',
      'utf8',
    );
    writeFileSync(path.join(projectDir, 'chapters', 'temp_draft.md'), '待删草稿\n', 'utf8');
    mkdirSync(path.join(projectDir, '.closure', 'sessions'), { recursive: true });
    writeFileSync(path.join(projectDir, '.closure', 'sessions', 'session.jsonl'), '[]\n', 'utf8');
    mkdirSync(path.join(projectDir, '.closure', 'inquiry'), { recursive: true });
    const dummyInqDb = new Database(path.join(projectDir, '.closure', 'inquiry', 'inquiry.sqlite'));
    dummyInqDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    dummyInqDb.close();

    await initRepo(projectDir);
    const initLogs = await git.log({ fs, dir: projectDir, depth: 1 });
    const baseOid = initLogs[0]!.oid;

    // Modify ch_01.md, delete temp_draft.md, add .closure/trash file
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '第一行\n第二行（修订版）\n第三行\n第四行\n',
      'utf8',
    );
    fs.unlinkSync(path.join(projectDir, 'chapters', 'temp_draft.md'));
    mkdirSync(path.join(projectDir, '.closure', 'trash', 'op_x'), { recursive: true });
    writeFileSync(
      path.join(projectDir, '.closure', 'trash', 'op_x', 'manifest.json'),
      '{}',
      'utf8',
    );

    // Unified diff against working tree before committing
    const worktreeDiff = await gitDiffHandler(
      makeToolCtx(projectDir, { filepath: 'chapters/ch_01.md' }),
    );
    expect(worktreeDiff.output).toContain('--- a/chapters/ch_01.md');
    expect(worktreeDiff.output).toContain('+++ b/chapters/ch_01.md');
    expect(worktreeDiff.output).toContain('-第二行');
    expect(worktreeDiff.output).toContain('+第二行（修订版）');

    // Stage & commit via git_create_checkpoint
    const cpRes = await gitCreateCheckpointHandler(
      makeToolCtx(projectDir, {
        category: 'milestone',
        label: '第一章定稿',
        tag: 'ch/01',
      }),
    );
    expect(cpRes.metadata?.committed).toBe(true);
    expect(cpRes.metadata?.tag).toBe('ch/01');
    const secondOid = String(cpRes.metadata?.oid);

    // Verify temp_draft.md was removed from HEAD tree & .closure/* was never staged into Git
    const headTree = await git.readTree({
      fs,
      dir: projectDir,
      oid: (await git.readCommit({ fs, dir: projectDir, oid: secondOid })).commit.tree,
    });
    const trackedRootNames = headTree.tree.map((e) => e.path);
    expect(trackedRootNames).not.toContain('.closure');

    const chTreeEntry = headTree.tree.find((e) => e.path === 'chapters');
    const chSubTree = await git.readTree({ fs, dir: projectDir, oid: chTreeEntry!.oid });
    expect(chSubTree.tree.map((e) => e.path)).toEqual(['ch_01.md']);

    // Tag collision auto-suffixes -r2 when allowEmpty checkpoint is created
    const cpCollision = await createMilestoneCheckpoint({
      projectPath: projectDir,
      category: 'manual',
      label: '第一章二校',
      tag: 'ch/01',
      allowEmpty: true,
    });
    expect(cpCollision.committed).toBe(true);
    expect(cpCollision.tag).toBe('ch/01-r2');

    // File at commit with diff vs parent without checking out
    const atCommit = await getFileAtCommitWithDiff(projectDir, secondOid, 'chapters/ch_01.md');
    expect(atCommit.status).toBe('modified');
    expect(atCommit.content).toContain('第二行（修订版）');
    expect(atCommit.unifiedDiff).toContain('-第二行');
    expect(atCommit.unifiedDiff).toContain('+第二行（修订版）');

    // Timeline radar summary
    const radar = await getTimelineRadarSummary(projectDir);
    expect(radar.isRepo).toBe(true);
    expect(radar.currentBranch).toBeTruthy();

    // propose_git_restore MUST NOT execute checkout!
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '未保存最新手稿\n', 'utf8');
    const proposal = await proposeGitRestoreHandler(
      makeToolCtx(projectDir, {
        oid: baseOid,
        reason: '回退到初版对比',
      }),
    );
    expect(proposal.metadata?.proposalType).toBe('git_restore_proposal');
    expect(proposal.metadata?.requiresAuthorConfirmation).toBe(true);
    expect(proposal.metadata?.executed).toBe(false);
    // Working tree file must remain untouched!
    expect(readFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), 'utf8')).toBe(
      '未保存最新手稿\n',
    );

    // git:file-at-commit backward compatibility via IPC registration
    wireGitCoordinatorsForTest();
    const fileAtCommitHandler = fixture.ipcHandlers.get('git:file-at-commit')!;
    const legacyContent = await fileAtCommitHandler({}, projectDir, baseOid, 'chapters/ch_01.md');
    expect(typeof legacyContent).toBe('string');
    expect(legacyContent).toContain('第二行\n');
    const richDetail = (await fileAtCommitHandler(
      {},
      { projectPath: projectDir, oid: secondOid, filepath: 'chapters/ch_01.md', includeDiff: true },
    )) as Record<string, unknown>;
    expect(richDetail.unifiedDiff).toContain('+第二行（修订版）');
  });

  it('M9.3 creates and switches IF branches via quiesced coordinator and reconciles SQLite derived rows', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(rootTempDir, 'm9-if-branch');
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.novel = {
      ...(doc.novel ?? {}),
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 10,
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 10 },
          ],
        } as any,
      ],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n主线剧情', 'utf8');
    await initRepo(projectDir);
    reconcileProjectSources(projectDir);

    wireGitCoordinatorsForTest();
    const switchHandler = fixture.ipcHandlers.get('git:branch-switch')!;
    const listBranchHandler = fixture.ipcHandlers.get('git:branch-list')!;

    const mainBranchRes = await git.currentBranch({ fs, dir: projectDir });
    const mainBranch = mainBranchRes || 'main';

    // Switch & create IF branch `if/dark-route`
    const createdIf = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: 'dark-route',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
    )) as GitBranchSwitchResult;
    expect(createdIf.ok).toBe(true);
    if (!createdIf.ok) return;
    expect(createdIf.currentBranch).toBe('if/dark-route');
    expect(createdIf.createdBranch).toBe(true);

    const listedBranches = (await listBranchHandler({}, projectDir)) as {
      currentBranch: string;
      branches: Array<{ name: string; isIfBranch: boolean }>;
    };
    expect(listedBranches.currentBranch).toBe('if/dark-route');
    expect(listedBranches.branches.some((b) => b.name === 'if/dark-route' && b.isIfBranch)).toBe(
      true,
    );

    // Add IF-only chapter ch_if_02 on if/dark-route + seed derived row in projects.db
    const docIf = loadProject(projectDir)!;
    docIf.novel!.chapters.push({
      id: 'ch_if_02',
      title: '黑化支线章',
      sort_order: 1,
      status: 'final',
      word_count: 20,
      sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch_if_02.md', word_count: 20 }],
    } as any);
    saveProject(projectDir, docIf);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_if_02.md'),
      '# 黑化支线\nIF线独有内容',
      'utf8',
    );

    const db = getDb();
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text, chapter_id)
       VALUES (?, ?, 'chapter', 'chapter', 'ch_if_02', 'IF线独有内容', 'IF线独有内容', 'ch_if_02')`,
    ).run(`${projectId}:ch_if_02#c0`, projectId);

    // Switch back to mainBranch (dirty IF branch auto-saved first!)
    const backToMain = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: mainBranch,
        createIfMissing: false,
      },
    )) as GitBranchSwitchResult;
    expect(backToMain.ok).toBe(true);
    if (!backToMain.ok) return;
    expect(backToMain.currentBranch).toBe(mainBranch);
    expect(Boolean(backToMain.autoSavedPreOid)).toBe(true);
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_if_02.md'))).toBe(false);

    // IF-only chapter chunk row was cleaned out of SQLite when switching back to main!
    const ifChunksOnMain = db
      .prepare('SELECT entry_id FROM closure_entry WHERE project_id = ? AND chapter_id = ?')
      .all(projectId, 'ch_if_02');
    expect(ifChunksOnMain).toHaveLength(0);
  });

  it('M8.1 allows removing dangling characterGraph edges pointing to deleted or deprecated cards while preserving active lock checks', () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'm8-graph-deadlock',
    );
    const doc = loadProject(projectDir)!;
    doc.asset_cards = [
      { id: 'card_hero', type: 'character', name: '主角', status: 'active', locked: false } as any,
      {
        id: 'card_old',
        type: 'character',
        name: '已退场配角',
        status: 'deprecated',
        locked: false,
      } as any,
      {
        id: 'card_locked',
        type: 'character',
        name: '锁定女主',
        status: 'active',
        locked: true,
      } as any,
    ];
    doc.relationship_graph = {
      nodes: [
        { id: 'n_hero', assetCardId: 'card_hero', label: '主角', type: 'character', locked: false },
        {
          id: 'n_old',
          assetCardId: 'card_old',
          label: '已退场配角',
          type: 'character',
          locked: false,
        },
        {
          id: 'n_deleted',
          assetCardId: 'card_vanished',
          label: '已删角色',
          type: 'character',
          locked: false,
        },
        {
          id: 'n_locked',
          assetCardId: 'card_locked',
          label: '锁定女主',
          type: 'character',
          locked: false,
        },
      ],
      edges: [
        {
          id: 'edge_deprecated',
          from: 'n_hero',
          to: 'n_old',
          relationType: 'alliance',
          sourceRefs: [],
          direction: 'symmetric',
          assertionKind: 'objective',
        } as any,
        {
          id: 'edge_deleted_card',
          from: 'n_hero',
          to: 'n_deleted',
          relationType: 'rivalry',
          sourceRefs: [],
          direction: 'directed',
          assertionKind: 'objective',
        } as any,
        {
          id: 'edge_locked_endpoint',
          from: 'n_hero',
          to: 'n_locked',
          relationType: 'romance',
          sourceRefs: [],
          direction: 'symmetric',
          assertionKind: 'objective',
        } as any,
      ],
    } as any;
    saveProject(projectDir, projectDocumentSchema.parse(doc));

    const state1 = readCharacterGraphWriteState(projectId);
    const removedDep = planCharacterGraphDelta(state1, {
      op: 'remove-edge',
      edgeId: 'edge_deprecated',
    });
    expect(removedDep.graph.edges.map((e) => e.id)).not.toContain('edge_deprecated');

    const removedVanished = planCardRelationDelta(state1, {
      op: 'remove-relation',
      edgeId: 'edge_deleted_card',
    });
    expect(removedVanished.graph.edges.map((e) => e.id)).not.toContain('edge_deleted_card');

    // Active locked endpoint MUST still block remove-edge with endpoint-locked!
    expect(() =>
      planCharacterGraphDelta(state1, {
        op: 'remove-edge',
        edgeId: 'edge_locked_endpoint',
      }),
    ).toThrow('endpoint-locked');
  });

  it('M8.2 purgeProjectDerivedRows cleans all per-project tables in projects.db without touching sibling projects', () => {
    const p1 = createRegisteredNovelProject(rootTempDir, 'm8-purge-target');
    const p2 = createRegisteredNovelProject(rootTempDir, 'm8-purge-survivor');
    const db = getDb();
    const now = new Date().toISOString();

    const vecCols = (
      db.prepare('PRAGMA table_info(closure_vector_payload)').all() as Array<{ name: string }>
    ).map((c) => c.name);

    for (const p of [p1, p2]) {
      db.prepare(
        `INSERT INTO tasks (task_id, project_id, task_type, name, description, input_text, status)
         VALUES (?, ?, 'write', 't', 'd', 'in', 'completed')`,
      ).run(`t_${p.projectId}`, p.projectId);
      db.prepare(
        `INSERT INTO project_assets (asset_id, project_id, asset_type, asset_name, asset_status, relative_path)
         VALUES (?, ?, 'image', 'a.png', 'ready', 'assets/a.png')`,
      ).run(`a_${p.projectId}`, p.projectId);
      db.prepare(`INSERT INTO task_asset_refs (task_id, asset_id) VALUES (?, ?)`).run(
        `t_${p.projectId}`,
        `a_${p.projectId}`,
      );
      db.prepare(
        `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text)
         VALUES (?, ?, 'chapter', 'chapter', 'ch1', 'hello', 'hello')`,
      ).run(`${p.projectId}:ch_01#c0`, p.projectId);

      // Build dynamic valid row for closure_vector_payload
      const vecRowValues: Record<string, unknown> = {
        payload_key: `vec_${p.projectId}`,
        vector_id: `vec_${p.projectId}`,
        lane: 'entry',
        owner_kind: 'entry',
        entry_id: `${p.projectId}:ch_01#c0`,
        policy: 'chapter-chunks',
        owner_hash: 'h1',
        retired: 0,
        source_json: JSON.stringify({ work: { registryId: p.projectId } }),
        binding_json: JSON.stringify({ work: { registryId: p.projectId } }),
        payload_json: '{}',
        model_key: 'm1',
        dim: 4,
        updated_at: 100,
        updated_at_ms: 100,
        created_at_ms: 100,
      };
      const usedVecCols = vecCols.filter((col) => col in vecRowValues);
      if (usedVecCols.length > 0) {
        db.prepare(
          `INSERT INTO closure_vector_payload (${usedVecCols.join(', ')}) VALUES (${usedVecCols.map(() => '?').join(', ')})`,
        ).run(...usedVecCols.map((col) => vecRowValues[col]));
      }

      db.prepare(
        `INSERT INTO closure_setting_link_document (project_id, entry_id, basis_json, updated_at)
         VALUES (?, ?, '{}', ?)`,
      ).run(p.projectId, `${p.projectId}:ch_01#c0`, now);
      db.prepare(
        `INSERT INTO closure_relation (relation_id, project_id, src_entry_id, tgt_entry_id, relation_type, updated_at)
         VALUES (?, ?, 'c1', 'c2', 'ally', ?)`,
      ).run(`rel_${p.projectId}`, p.projectId, now);
      db.prepare(
        `INSERT INTO closure_foreshadow (foreshadow_id, project_id, title, summary, status, updated_at)
         VALUES (?, ?, 'f1', 'f1 summary', 'open', ?)`,
      ).run(`fs_${p.projectId}`, p.projectId, now);
      db.prepare(
        `INSERT INTO closure_world_subject (project_id, id, type, name, first_seen_story_time)
         VALUES (?, 'hero', 'character', '主角', 1)`,
      ).run(p.projectId);
      db.prepare(
        `INSERT INTO closure_world_slice (project_id, id, story_time, title, episode_id)
         VALUES (?, 'sl_1', 1, 'Ep1', 'ep_1')`,
      ).run(p.projectId);
      db.prepare(
        `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
         VALUES (?, 'sl_1', ?, 'hero', '/hp', 'replace', '100', 'physical', 'derived')`,
      ).run(`pa_${p.projectId}`, p.projectId);
      db.prepare(
        `INSERT INTO closure_world_checkpoint (project_id, subject_id, at_story_time, state, patch_rowid_high, patch_count_folded)
         VALUES (?, 'hero', 1, '{}', 1, 1)`,
      ).run(p.projectId);
      db.prepare(
        `INSERT INTO closure_world_generation (project_id, episode_id, generation, status, axis_outcomes_json, created_at_ms)
         VALUES (?, 'ep_1', 1, 'published', '{}', 100)`,
      ).run(p.projectId);
      db.prepare(
        `INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at)
         VALUES (?, 'inventory', '{}', ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
         VALUES (?, 'inventory', 'gold', '{"amount":50}', 0, ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_world_custom_delta (id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at)
         VALUES (?, ?, 'inventory', 'gold', 1, 'ch_01', 'ep_1', '{}', null, '{"amount":50}', 'derived', ?)`,
      ).run(`cd_${p.projectId}`, p.projectId, now);
      db.prepare(
        `INSERT INTO closure_chapter_summary (project_id, episode_id, episode_index, summary, patch_rowid_high, updated_at)
         VALUES (?, 'ep_1', 0, '{}', 1, ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_arc_summary (project_id, arc_ref, arc_kind, audit_kind, from_episode_index, to_episode_index, result, produced_at)
         VALUES (?, 'arc_1', 'main', 'full', 0, 1, '{}', ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_feedback_ledger (project_id, episode_id, artifact_key, payload, produced_at)
         VALUES (?, 'ep_1', 'review.latest', '{}', ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, source, updated_at)
         VALUES (?, 'ep_1', 'hero', 'present', 'full', ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_mention_signals (project_id, episode_id, signals, updated_at)
         VALUES (?, 'ep_1', '[]', ?)`,
      ).run(p.projectId, now);
      db.prepare(
        `INSERT INTO closure_material (material_id, scope, project_id, name, source_path, format, provenance_json, quality_json, chapters_json, content_hash, char_count, updated_at)
         VALUES (?, 'project', ?, 'Ref', 'materials/ref.md', 'md', '{}', '{}', '[]', 'h1', 10, ?)`,
      ).run(`mat_${p.projectId}`, p.projectId, now);
      db.prepare(
        `INSERT INTO closure_source_observation (observation_id, namespace, registry_id, work_id, domain, source_id, channel, present, clock_family, revision, observed_at_ms, recorded_at_ms)
         VALUES (?, 'project', ?, ?, 'project-document', 'project.yaml', 'open', 1, 'stat', 'r1', 100, 100)`,
      ).run(`obs_${p.projectId}`, p.projectId, p.workId);
    }

    const purgeRes = purgeProjectDerivedRows(p1.projectId);
    expect(purgeRes.totalDeletedRows).toBeGreaterThanOrEqual(20);

    const projectIdTables = [
      'tasks',
      'project_assets',
      'closure_entry',
      'closure_setting_link_document',
      'closure_relation',
      'closure_foreshadow',
      'closure_world_subject',
      'closure_world_slice',
      'closure_world_patch',
      'closure_world_checkpoint',
      'closure_world_generation',
      'closure_world_custom_table',
      'closure_world_custom_row',
      'closure_world_custom_delta',
      'closure_chapter_summary',
      'closure_arc_summary',
      'closure_feedback_ledger',
      'closure_mention',
      'closure_mention_signals',
      'closure_material',
    ];
    for (const tbl of projectIdTables) {
      const p1Count = (
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}" WHERE project_id = ?`)
          .get(p1.projectId) as {
          cnt: number;
        }
      ).cnt;
      const p2Count = (
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}" WHERE project_id = ?`)
          .get(p2.projectId) as {
          cnt: number;
        }
      ).cnt;
      expect(p1Count, `expected 0 rows in ${tbl} for purged project`).toBe(0);
      expect(p2Count, `expected survivor rows intact in ${tbl}`).toBe(1);
    }

    const vecPkCol = vecCols.includes('payload_key') ? 'payload_key' : 'vector_id';
    expect(
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM closure_vector_payload WHERE ${vecPkCol} = ?`)
        .get(`vec_${p1.projectId}`),
    ).toEqual({ cnt: 0 });
    expect(
      db
        .prepare(`SELECT COUNT(*) AS cnt FROM closure_vector_payload WHERE ${vecPkCol} = ?`)
        .get(`vec_${p2.projectId}`),
    ).toEqual({ cnt: 1 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM closure_source_observation WHERE namespace = 'project' AND registry_id = ?",
        )
        .get(p1.projectId),
    ).toEqual({ cnt: 0 });
    expect(
      db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM closure_source_observation WHERE namespace = 'project' AND registry_id = ?",
        )
        .get(p2.projectId),
    ).toEqual({ cnt: 1 });
    // Registration row in `projects` remains so archiveProject can mark deleted_at cleanly
    expect(getProject(p1.projectDir)?.projectId).toBe(p1.projectId);
  });

  it('M8.3 supports intermediate chapter delete policies (preserve_gap_freeze vs renumber_shift), preserves sortOrder gaps in mergeSortedDiskWithStored, and restores from .closure/trash', async () => {
    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'm8-inter-chapters');
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [
      { id: 'ep_1', index: 0, title: '第一集' } as any,
      { id: 'ep_2', index: 1, title: '第二集' } as any,
      { id: 'ep_3', index: 2, title: '第三集' } as any,
    ];
    doc.novel = {
      ...(doc.novel ?? {}),
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          display_number: '0',
          status: 'final',
          word_count: 10,
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 10 },
          ],
        } as any,
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          display_number: '1',
          status: 'final',
          word_count: 12,
          sections: [
            { id: 's2', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 12 },
          ],
        } as any,
        {
          id: 'ch_03',
          title: '第三章',
          sort_order: 2,
          display_number: '2',
          status: 'final',
          word_count: 15,
          sections: [
            { id: 's3', sort_order: 0, content_file: 'chapters/ch_03.md', word_count: 15 },
          ],
        } as any,
      ],
    };
    saveProject(projectDir, doc);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '---\norder: 0\n---\n# 第一章\n一',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_02.md'),
      '---\norder: 1\n---\n# 第二章\n二',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_03.md'),
      '---\norder: 2\n---\n# 第三章\n三',
      'utf8',
    );
    await initRepo(projectDir);

    // 1) Delete ch_02 with `preserve_gap_freeze`: ch_03 MUST keep sort_order = 2 (no index collapse!)
    const freezeDel = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_02' },
      chapterPolicy: 'preserve_gap_freeze',
      forceHardConflicts: true,
      operationId: 'op_freeze_ch02',
    });
    expect(freezeDel.ok).toBe(true);
    expect(freezeDel.applied).toBe(true);
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_02.md'))).toBe(false);

    const afterFreezeDoc = loadProject(projectDir)!;
    const chAfterFreeze = afterFreezeDoc.novel!.chapters;
    expect(
      chAfterFreeze.map((c) => ({ id: c.id, sort: c.sort_order, eps: c.episodeRefs })),
    ).toEqual([
      { id: 'ch_01', sort: 0, eps: ['ep_1'] },
      { id: 'ch_03', sort: 2, eps: ['ep_3'] },
    ]);

    // Verify mergeSortedDiskWithStored preserves intentional gap [0, 2]!
    const storedMapped = mapStoredChaptersFromDocument(afterFreezeDoc as any);
    const mergedWithGap = mergeSortedDiskWithStored(
      [
        {
          id: 'ch_01',
          fileName: 'ch_01.md',
          title: '第一章',
          contentFile: 'chapters/ch_01.md',
          explicitOrder: 0,
          wordCount: 4,
        },
        {
          id: 'ch_03',
          fileName: 'ch_03.md',
          title: '第三章',
          contentFile: 'chapters/ch_03.md',
          explicitOrder: 2,
          wordCount: 4,
        },
      ],
      storedMapped,
    );
    expect(mergedWithGap.map((c) => c.sortOrder)).toEqual([0, 2]);
    expect(mergedWithGap.map((c) => c.episodeRefs)).toEqual([['ep_1'], ['ep_3']]);

    // 2) List & restore from .closure/trash!
    const trashList = await listTrashEntries({ projectPath: projectDir });
    expect(trashList.entries.some((e) => e.opId === 'op_freeze_ch02')).toBe(true);

    const restored = await restoreTrashEntry({
      projectPath: projectDir,
      opId: 'op_freeze_ch02',
    });
    expect(restored.ok).toBe(true);
    expect(restored.restored).toBe(true);
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_02.md'))).toBe(true);
    expect(loadProject(projectDir)!.novel!.chapters.map((c) => c.id)).toEqual([
      'ch_01',
      'ch_02',
      'ch_03',
    ]);

    // 3) Delete ch_02 with `renumber_shift`: ch_03 shifts sort_order 2 -> 1 while keeping episodeRefs ['ep_3']!
    const shiftDel = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_02' },
      chapterPolicy: 'renumber_shift',
      forceHardConflicts: true,
      operationId: 'op_shift_ch02',
    });
    expect(shiftDel.ok).toBe(true);
    const afterShiftDoc = loadProject(projectDir)!;
    expect(
      afterShiftDoc.novel!.chapters.map((c) => ({
        id: c.id,
        sort: c.sort_order,
        eps: c.episodeRefs,
      })),
    ).toEqual([
      { id: 'ch_01', sort: 0, eps: ['ep_1'] },
      { id: 'ch_03', sort: 1, eps: ['ep_3'] },
    ]);
    expect(readFileSync(path.join(projectDir, 'chapters', 'ch_03.md'), 'utf8')).toContain(
      'order: 1',
    );
  });

  it('M8.4 executes clean latest-chapter rollback (prose, #summary, chunks, world slices, custom system table deltas, story-sync mutations, episode outline policy) and trash restore', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'm8-latest-rollback',
    );
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一集', status: 'drafted' } as any,
      { id: 'ep_02', index: 1, title: '第二集', status: 'drafted' } as any,
    ];
    doc.asset_cards = [
      {
        id: 'card_hero',
        type: 'character',
        name: '主角',
        status: 'active',
        evolutionStages: [
          {
            stageId: 'st_1',
            label: '初入江湖',
            status: 'active',
            visibility: 'public',
            effectiveFromChapterId: 'ch_01',
          },
          {
            stageId: 'st_2',
            label: '二章突破',
            status: 'active',
            visibility: 'public',
            effectiveFromChapterId: 'ch_02',
          },
        ],
      } as any,
      {
        id: 'card_sync_npc',
        type: 'character',
        name: '路人甲',
        status: 'draft',
        source: 'story-sync',
        created_by_chapter: 'ch_02',
      } as any,
    ];
    doc.promise_registry = {
      promises: [
        {
          id: 'pr_1',
          title: '第一章伏笔',
          summary: '伏笔一说明',
          status: 'fulfilled',
          resolvedChapter: 'ch_02',
        } as any,
        {
          id: 'pr_2',
          title: '第二章新埋伏笔',
          summary: '伏笔二说明',
          status: 'open',
          source_type: 'emergent',
        } as any,
      ],
      beats: [{ id: 'beat_pr2_plant', promiseId: 'pr_2', sceneRef: 'ch_02', kind: 'plant' } as any],
      arrangements: [],
      occurrences: [],
    } as any;
    doc.novel = {
      ...(doc.novel ?? {}),
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 20,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 20 },
          ],
        } as any,
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 25,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 's2', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 25 },
          ],
        } as any,
      ],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n开篇内容', 'utf8');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_02.md'),
      '# 第二章\n待回滚末章内容',
      'utf8',
    );
    mkdirSync(path.join(projectDir, '.closure', 'lint'), { recursive: true });
    writeFileSync(
      path.join(projectDir, '.closure', 'lint', 'ch_02.json'),
      '{"warnings":[]}',
      'utf8',
    );
    await initRepo(projectDir);

    // Seed SQLite derived rows for ch_02 / ep_02 + custom table delta
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text, chapter_id, updated_at)
       VALUES (?, ?, 'chapter', 'chapter', 'ch_02', '待回滚末章内容', '待回滚末章内容', 'ch_02', ?)`,
    ).run(`${projectId}:ch_02#c0`, projectId, now);
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text, updated_at)
       VALUES (?, ?, 'chapter_summary', 'chapter_summary', 'ep_02', '第二章摘要', '第二章摘要', ?)`,
    ).run(`${projectId}:ep_02#summary`, projectId, now);
    db.prepare(
      `INSERT INTO closure_chapter_summary (project_id, episode_id, episode_index, summary, patch_rowid_high, updated_at)
       VALUES (?, 'ep_02', 1, '{"synopsis":"二章"}', 1, ?)`,
    ).run(projectId, now);
    db.prepare(
      `INSERT INTO closure_world_subject (project_id, id, type, name, first_seen_story_time)
       VALUES (?, 'card_hero', 'character', '主角', 1)`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_world_slice (project_id, id, story_time, title, episode_id)
       VALUES (?, 'sl_ep2', 2, 'Ep2', 'ep_02')`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
       VALUES ('pa_ep2', 'sl_ep2', ?, 'card_hero', '/level', 'replace', '2', 'physical', 'derived')`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at)
       VALUES (?, 'stats', '{}', ?)`,
    ).run(projectId, now);
    db.prepare(
      `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
       VALUES (?, 'stats', 'gold', '{"gold":250}', 0, ?)`,
    ).run(projectId, now);
    db.prepare(
      `INSERT INTO closure_world_custom_delta (id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at)
       VALUES ('delta_ch2', ?, 'stats', 'gold', 2, 'ch_02', 'ep_02', '{"op":"set"}', '{"gold":100}', '{"gold":250}', 'derived', ?)`,
    ).run(projectId, now);
    db.prepare(
      `INSERT INTO closure_mention (project_id, episode_id, entry_id, presence, source, updated_at)
       VALUES (?, 'ep_02', 'card_hero', 'present', 'full', ?)`,
    ).run(projectId, now);

    const rbRes = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
      operationId: 'rb_ch02_test',
    });
    expect(rbRes.ok).toBe(true);
    expect(rbRes.rolledBack).toBe(true);
    expect(rbRes.chapterId).toBe('ch_02');
    expect(Boolean(rbRes.preRollbackGitCommitOid)).toBe(true);
    expect(existsSync(path.join(projectDir, 'chapters', 'ch_02.md'))).toBe(false);
    expect(existsSync(path.join(projectDir, '.closure', 'lint', 'ch_02.json'))).toBe(false);

    // SQLite assertions: chunks, #summary, chapter_summary, world_slice/patch, mentions cleaned, custom row reverted to before_json!
    expect(rbRes.sqliteSummary.removedChunkAndSummaryEntries).toBe(2);
    expect(rbRes.sqliteSummary.removedChapterSummaries).toBe(1);
    expect(rbRes.sqliteSummary.removedWorldPatches).toBe(1);
    expect(rbRes.sqliteSummary.removedWorldSlices).toBe(1);
    expect(rbRes.sqliteSummary.rolledBackCustomDeltas).toBe(1);
    const goldRow = db
      .prepare(
        'SELECT data_json FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? AND row_id = ?',
      )
      .get(projectId, 'stats', 'gold') as { data_json: string };
    expect(JSON.parse(goldRow.data_json)).toEqual({ gold: 100 });

    // YAML story-sync & episode_outlines assertions
    const afterDoc = loadProject(projectDir)! as Record<string, any>;
    expect(afterDoc.novel.chapters.map((c: any) => c.id)).toEqual(['ch_01']);
    expect(afterDoc.episode_outlines.find((e: any) => e.id === 'ep_02')?.status).toBe('planned');
    expect(afterDoc.asset_cards.map((c: any) => c.id)).toEqual(['card_hero']);
    expect(afterDoc.asset_cards[0].evolutionStages.map((s: any) => s.stageId)).toEqual(['st_1']);
    expect(afterDoc.promise_registry.promises).toEqual([
      expect.objectContaining({ id: 'pr_1', status: 'open' }),
    ]);
    expect(afterDoc.promise_registry.promises[0].resolvedChapter).toBeUndefined();
  });

  it('M8.5 handles Atlas cascade, DeepInquiry run/session delete, ImageStudio soft-trash & empty-trash, and strictly read-only safeDelete tool proposals', async () => {
    const { projectDir, projectId, workId } = createRegisteredNovelProject(
      rootTempDir,
      'm8-surfaces',
    );
    const doc = loadProject(projectDir)!;
    doc.asset_cards = [
      { id: 'loc_tower', type: 'location', name: '观星塔', status: 'active' } as any,
    ];
    saveProject(projectDir, doc);

    // Create maps/atlas.json with a binding pointing to loc_tower
    let ws = createEmptyAtlas(projectId);
    const bootstrapCmd = makeAtlasCommand(
      ws,
      { operationId: 'op_init_atlas', projectId, actor: { kind: 'author', id: 'u1' } },
      [
        {
          collection: 'domains',
          id: 'dom_1',
          op: 'put',
          value: {
            domainId: 'dom_1',
            version: 1,
            name: '主大陆',
            scale: 'regional',
          } as any,
        },
        {
          collection: 'bindings',
          id: 'bind_tower',
          op: 'put',
          value: {
            bindingId: 'bind_tower',
            version: 1,
            targetCollection: 'domains',
            targetId: 'dom_1',
            externalKind: 'location_card',
            externalId: 'loc_tower',
            syncMode: 'manual',
          } as any,
        },
      ],
      'design_revision',
    );
    const appliedAtlas = applyAtlasCommand(ws, bootstrapCmd);
    if (appliedAtlas.receipt.status === 'applied') {
      ws = appliedAtlas.workspace;
    }
    mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
    writeFileSync(path.join(projectDir, 'maps', 'atlas.json'), serializeAtlasDocument(ws), 'utf8');

    // Seed DeepInquiry SQLite run & reading session
    const inqDbPath = resolveInquiryDbPath(projectDir);
    mkdirSync(path.dirname(inqDbPath), { recursive: true });
    const inqDb = new Database(inqDbPath);
    inqDb.exec(`
      CREATE TABLE inquiry_runs (run_id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE inquiry_events (id INTEGER PRIMARY KEY, run_id TEXT);
      CREATE TABLE reading_sessions (session_id TEXT PRIMARY KEY, status TEXT);
      CREATE TABLE reading_notes (note_id TEXT PRIMARY KEY, session_id TEXT);
      INSERT INTO inquiry_runs VALUES ('inq_01', 'completed');
      INSERT INTO inquiry_events VALUES (1, 'inq_01');
      INSERT INTO reading_sessions VALUES ('read_01', 'completed');
      INSERT INTO reading_notes VALUES ('n1', 'read_01');
    `);
    inqDb.close();

    const delRunRes = await deleteDeepInquiryRun(projectDir, 'inq_01');
    expect(delRunRes.ok).toBe(true);
    expect(delRunRes.deleted).toBe(true);
    const delSessionRes = await deleteDeepReadingSession(projectDir, 'read_01');
    expect(delSessionRes.ok).toBe(true);
    expect(delSessionRes.deleted).toBe(true);

    // Seed ImageStudio state & test soft-trash + trash.detached + storage.empty-trash
    const studioState: StudioState = {
      format: 1,
      novelId: workId,
      registryId: projectId,
      revision: 1,
      workbench: { version: 2, tabs: [], activeTabId: '' },
      versions: [],
      media: [
        {
          assetId: 'img_01',
          version: 1,
          novelId: workId,
          registryId: projectId,
          relativePath: 'assets/images/studio-abc.png',
          sha256: createHash('sha256').update('png').digest('hex'),
          mimeType: 'image/png',
          width: 512,
          height: 512,
          provenance: {
            kind: 'import',
            sourceName: 'cover.png',
            receivedAt: new Date().toISOString(),
            upstreamVersionId: null,
          },
          stage: 'bound',
          error: null,
        },
      ],
      uses: [{ target: { kind: 'novel_cover' } as any, assetId: 'img_01', revision: 1 }],
    };
    mkdirSync(path.join(projectDir, path.dirname(STUDIO_STATE_RELATIVE)), { recursive: true });
    writeFileSync(
      path.join(projectDir, STUDIO_STATE_RELATIVE),
      JSON.stringify(studioState),
      'utf8',
    );

    trashStudioMediaAsset(studioState, 'img_01', { trashOpId: 'op_img' });
    expect((applyStudioCommand(studioState, 'library.cards', {}).data as unknown[]).length).toBe(0);
    expect(
      (applyStudioCommand(studioState, 'trash.detached', {}).data as { items: unknown[] }).items
        .length,
    ).toBe(1);
    const emptied = applyStudioCommand(studioState, 'storage.empty-trash', {});
    expect(emptied.changed).toBe(true);
    expect(studioState.media).toHaveLength(0);

    // Tool handlers: preview + propose_safe_delete + propose_chapter_rollback are strictly read-only!
    const previewRes = await deleteImpactPreviewHandler(
      makeToolCtx(projectDir, { kind: 'setting_card', id: 'loc_tower' }),
    );
    expect(previewRes.metadata?.readOnly).toBe(true);
    expect(previewRes.metadata?.executed).toBe(false);

    const safeDelProp = await proposeSafeDeleteHandler(
      makeToolCtx(projectDir, {
        target: { kind: 'setting_card', id: 'loc_tower' },
        reason: '合并重复地点设定卡',
      }),
    );
    expect(safeDelProp.metadata?.proposalType).toBe('safe_delete_proposal');
    expect(safeDelProp.metadata?.requiresAuthorConfirmation).toBe(true);
    expect(safeDelProp.metadata?.executed).toBe(false);
    // Card MUST still exist in project.yaml!
    expect(loadProject(projectDir)!.asset_cards?.some((c) => c.id === 'loc_tower')).toBe(true);

    const rbProp = await proposeChapterRollbackHandler(
      makeToolCtx(projectDir, { policy: 'rollback_latest_keep_episode' }),
    );
    expect(rbProp.metadata?.proposalType).toBe('chapter_rollback_proposal');
    expect(rbProp.metadata?.requiresAuthorConfirmation).toBe(true);
    expect(rbProp.metadata?.executed).toBe(false);

    // Register SafeDelete IPC channels cleanly
    registerSafeDeleteIpc();
    expect(fixture.ipcHandlers.has('delete:preview-impact')).toBe(true);
    expect(fixture.ipcHandlers.has('delete:execute-safe')).toBe(true);
    expect(fixture.ipcHandlers.has('delete:rollback-chapter')).toBe(true);
    expect(fixture.ipcHandlers.has('delete:list-trash')).toBe(true);
    expect(fixture.ipcHandlers.has('delete:restore-trash')).toBe(true);
  });

  it('Step 1B wires all 11 Batch 2 toolExecution handlers, keeps proposal/read tools non-mutating, and exposes UNIFIED_RETRIEVAL in WORKBENCH_DISCUSSION_READ_TOOLS', async () => {
    const registered = new Set(listRegisteredTools());
    for (const toolId of [
      'world_table_define',
      'world_table_mutate',
      'query_world_tables',
      'card_schema_read',
      'card_schema_update',
      'relationship_graph_update',
      'git_create_checkpoint',
      'propose_git_restore',
      'delete_impact_preview',
      'propose_safe_delete',
      'propose_chapter_rollback',
    ]) {
      expect(registered.has(toolId), `missing toolExecution handler: ${toolId}`).toBe(true);
    }
    for (const unifiedId of [
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
    ] as const) {
      expect(WORKBENCH_DISCUSSION_READ_TOOLS).toContain(unifiedId);
    }

    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'step1b-tool-wiring');
    await initRepo(projectDir);
    const commit1 = await createNode(projectDir, '基线存档');

    const abort = new AbortController().signal;
    const schemaReadRes = await handleToolExecute({
      toolId: 'card_schema_read',
      params: { includePresets: true },
      projectDir,
      sessionId: 'step1b-sess',
      abort,
    });
    expect(schemaReadRes.metadata?.ok).toBe(true);
    expect(Array.isArray(schemaReadRes.metadata?.availablePresets)).toBe(true);

    const tableQueryRes = await handleToolExecute({
      toolId: 'query_world_tables',
      params: {},
      projectDir,
      sessionId: 'step1b-sess',
      abort,
    });
    expect(tableQueryRes.output).toBeDefined();

    const restoreProposalRes = await handleToolExecute({
      toolId: 'propose_git_restore',
      params: { targetOid: commit1.oid, reason: '预览恢复' },
      projectDir,
      sessionId: 'step1b-sess',
      abort,
    });
    expect(restoreProposalRes.metadata?.proposalType).toBe('git_restore_proposal');
    expect(restoreProposalRes.metadata?.executed).toBe(false);

    const safeDeleteProposalRes = await handleToolExecute({
      toolId: 'propose_safe_delete',
      params: { target: { kind: 'setting_card', id: 'nonexistent' }, reason: '预览安全删除' },
      projectDir,
      sessionId: 'step1b-sess',
      abort,
    });
    expect(safeDeleteProposalRes.metadata?.proposalType).toBe('safe_delete_proposal');
    expect(safeDeleteProposalRes.metadata?.executed).toBe(false);
  });

  it('P0-1 releases pi-durable git-restore admission latch on both branch-switch success and post-drain failure paths', async () => {
    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'p0-1-branch-latch');
    await initRepo(projectDir);
    ensureOrisonGitIgnore(projectDir);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '# 第一章\n\n正史主线开端。\n',
      'utf8',
    );
    await createNode(projectDir, '主线基线');

    // Initialize real .closure/runtime/pi-durable.sqlite with closure_pi_admission_latch table.
    const piDbPath = path.join(
      projectDir,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    mkdirSync(path.dirname(piDbPath), { recursive: true });
    const storage = await openClosurePiStorage({
      dbPath: piDbPath,
      openMode: 'create',
      ownerId: `desktop-main:${projectDir}`,
    });
    await storage.storage.close(BACKGROUND_CONTEXT);

    // Seal hold that mirrors host.drainForRestore(owner) setting closure_pi_admission_latch.
    const sealWithLatch = (owner: NativeRestoreWriteOwner): void => {
      for (const kind of ['agent', 'materials', 'backup', 'transcripts', 'watchers'] as const) {
        owner.attach(kind, {
          assertSealed() {},
          async drain() {},
          release() {},
        });
      }
      owner.attach('native', {
        assertSealed() {},
        async drain() {
          const s = await openClosurePiStorage({
            dbPath: piDbPath,
            openMode: 'existing-only',
            ownerId: `desktop-main:${projectDir}`,
          });
          try {
            await s.adapter.transactionSyncQueued((tx) => {
              tx.runSync(
                'UPDATE closure_pi_admission_latch SET latched = 1, reason = ?, latched_at_ms = ? WHERE singleton = 1',
                owner.latchReason,
                Date.now(),
              );
            });
          } finally {
            await s.storage.close(BACKGROUND_CONTEXT);
          }
        },
        release() {},
      });
    };

    const executeBranchSwitch = createGitBranchSwitchCoordinator({ sealResources: sealWithLatch });
    const executeRestore = createGitRestoreCoordinator({ sealResources: sealNoopResources });
    setRestoreProjectRunChecker(() => false);
    setRestoreSourceReconciler(async () => ({ state: 'completed' }));
    registerGitIpc(
      (_event, project) => ({ projectPath: String(project), assertCurrent() {} }),
      executeRestore,
      executeBranchSwitch,
    );

    const switchHandler = fixture.ipcHandlers.get('git:branch-switch')!;
    const okRes = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: 'alt-latch-test',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
    )) as GitBranchSwitchResult;
    expect(okRes.ok, JSON.stringify(okRes)).toBe(true);
    expect(okRes.currentBranch).toBe('if/alt-latch-test');

    // Latch MUST be cleared so assertNoPendingNativeRestore & withProjectLock succeed!
    expect(() => assertNoPendingNativeRestore(projectDir)).not.toThrow();
    expect(await withProjectLock(projectDir, () => 'reopened-ok')).toBe('reopened-ok');

    // Also verify post-drain failure path clears the latch instead of permanently bricking the project!
    const failRes = await executeBranchSwitch(
      {
        projectPath: projectDir,
        branchName: 'fail-after-drain',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
      { projectPath: projectDir, assertCurrent() {} },
      {
        getRoot: async () => projectDir,
        normalizeBranchName: (name) => `if/${name}`,
        currentBranch: async () => 'if/alt-latch-test',
        listBranches: async () => ['main', 'if/alt-latch-test'],
        autoSaveDirtyWorktree: async () => ({ saved: false }),
        switchOrCreateBranch: async () => {
          throw new Error('synthetic-switch-failure-after-drain');
        },
        assertNoActiveRun: () => {},
        reconcile: async () => ({ state: 'completed' }),
      },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.error?.detail).toContain('synthetic-switch-failure-after-drain');
    expect(() => assertNoPendingNativeRestore(projectDir)).not.toThrow();
    expect(await withProjectLock(projectDir, () => 'still-unlocked')).toBe('still-unlocked');
  });

  it('P0-2 restores closure_world_custom_row row-by-row from previousRows arrays on branch switch & chapter rollback without corrupting data_json', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'p0-2-custom-table-rollback',
    );
    await initRepo(projectDir);
    wireGitCoordinatorsForTest();

    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [{ id: 'ep_01', index: 0, title: '第一章', status: 'drafted' } as any];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          episodeRefs: ['ep_01'],
          sections: [{ id: 'sec_01', sort_order: 0, content_file: 'chapters/ch_01.md' }],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '# 第一章\n\n主角获得青云剑。\n',
      'utf8',
    );
    await createNode(projectDir, '主线第1章');

    const mainBranch = (await git.currentBranch({ fs, dir: projectDir })) || 'main';

    // Create a real custom world system table via worldCustomTablesRepository
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'bag_items',
        name: '储物袋',
        category: 'inventory_ledger',
        mode: 'multi_row',
        columns: [
          { key: 'item_name', label: '物品名', type: 'text', defaultValue: '' },
          { key: 'qty', label: '数量', type: 'number', min: 0, defaultValue: 1 },
        ],
      },
      [{ rowKey: 'sword_01', values: { item_name: '青云剑', qty: 1 } }],
    );
    // Main-branch ch_01 delta: sword_01 qty 1 -> 2
    const mainMut = mutateCustomWorldTable({
      projectId,
      tableId: 'bag_items',
      op: { op: 'set', rowKey: 'sword_01', column: 'qty', value: 2 },
      storyTime: 1,
      chapterId: 'ch_01',
      episodeId: 'ep_01',
      source: 'chapter',
    });
    expect(mainMut.ok).toBe(true);

    // Switch to IF branch & write ch_02 + multi-row custom table delta (modifies sword_01 & adds jade_02)
    const switchHandler = fixture.ipcHandlers.get('git:branch-switch')!;
    const toIf = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: 'p02-alt',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
    )) as GitBranchSwitchResult;
    expect(toIf.ok).toBe(true);

    const ifDoc = loadProject(projectDir)!;
    ifDoc.episode_outlines = [
      ...ifDoc.episode_outlines!,
      { id: 'ep_if_02', index: 1, title: '支线二章', status: 'drafted' } as any,
    ];
    ifDoc.novel!.chapters.push({
      id: 'ch_if_02',
      title: '支线二章',
      sort_order: 1,
      status: 'draft',
      episodeRefs: ['ep_if_02'],
      sections: [{ id: 'sec_if_02', sort_order: 0, content_file: 'chapters/ch_if_02.md' }],
    });
    saveProject(projectDir, ifDoc);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_if_02.md'),
      '# 支线二章\n\n捡到寒玉佩。\n',
      'utf8',
    );

    const ifMut = mutateCustomWorldTable({
      projectId,
      tableId: 'bag_items',
      ops: [
        { op: 'set', rowKey: 'sword_01', column: 'qty', value: 5 },
        { op: 'upsert_row', rowKey: 'jade_02', values: { item_name: '寒玉佩', qty: 3 } },
      ],
      storyTime: 2,
      chapterId: 'ch_if_02',
      episodeId: 'ep_if_02',
      source: 'chapter',
    });
    expect(ifMut.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toHaveLength(2);

    // Switch back to main -> orphan ch_if_02 delta must roll back cleanly without writing an array into data_json!
    const backToMain = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: mainBranch,
        createIfMissing: false,
      },
    )) as GitBranchSwitchResult;
    expect(backToMain.ok).toBe(true);

    // Must NOT throw Zod "expected record, received array" on list / radar / detail!
    const tablesAfterSwitch = listCustomWorldTables(projectId);
    expect(tablesAfterSwitch).toHaveLength(1);
    expect(tablesAfterSwitch[0]!.rowCount).toBe(1);
    expect(tablesAfterSwitch[0]!.deltaCount).toBe(1);
    const radarAfterSwitch = summarizeCustomWorldTablesForRadar(projectId);
    expect(radarAfterSwitch.tableCount).toBe(1);
    const detailAfterSwitch = getCustomWorldTable(projectId, 'bag_items')!;
    expect(detailAfterSwitch.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } },
    ]);

    // Now test executeChapterRollback + restoreTrashEntry with real array-format before_json too!
    const doc2 = loadProject(projectDir)!;
    doc2.episode_outlines = [
      ...doc2.episode_outlines!,
      { id: 'ep_02', index: 1, title: '第二章', status: 'drafted' } as any,
    ];
    doc2.novel!.chapters.push({
      id: 'ch_02',
      title: '第二章',
      sort_order: 1,
      status: 'draft',
      episodeRefs: ['ep_02'],
      sections: [{ id: 'sec_02', sort_order: 0, content_file: 'chapters/ch_02.md' }],
    });
    saveProject(projectDir, doc2);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_02.md'),
      '# 第二章\n\n获得卷轴。\n',
      'utf8',
    );

    const ch2Mut = mutateCustomWorldTable({
      projectId,
      tableId: 'bag_items',
      ops: [
        { op: 'set', rowKey: 'sword_01', column: 'qty', value: 9 },
        { op: 'upsert_row', rowKey: 'scroll_03', values: { item_name: '古卷', qty: 1 } },
      ],
      storyTime: 2,
      chapterId: 'ch_02',
      episodeId: 'ep_02',
      source: 'chapter',
    });
    expect(ch2Mut.ok).toBe(true);

    const rb = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
    });
    expect(rb.ok).toBe(true);
    expect(rb.sqliteSummary.rolledBackCustomDeltas).toBe(1);

    // Verify world:custom-tables-list / radar / detail read cleanly after chapter rollback
    expect(summarizeCustomWorldTablesForRadar(projectId).tableCount).toBe(1);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } },
    ]);

    // Verify restoreTrashEntry restores both sword_01(9) and scroll_03 cleanly!
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: rb.opId });
    expect(restored.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 9 } },
      { rowKey: 'scroll_03', values: { item_name: '古卷', qty: 1 } },
    ]);
  });

  it('gitIpc P1 getCommitDiff filters out directory tree entries and only emits blob file diffs', async () => {
    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'p1-commit-diff-blobs');
    await initRepo(projectDir);
    wireGitCoordinatorsForTest();

    // Commit 1: only project.yaml (no chapters/ or settings/ directories yet)
    await createNode(projectDir, '初始提交');

    // Commit 2: add nested directories chapters/ and settings/notes/
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    mkdirSync(path.join(projectDir, 'settings', 'notes'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '# 第一章\n\n正文内容。\n',
      'utf8',
    );
    writeFileSync(path.join(projectDir, 'settings', 'notes', 'world.md'), '# 世界设定\n', 'utf8');
    const c2 = await createNode(projectDir, '新增章节与设定目录');

    const diffHandler = fixture.ipcHandlers.get('git:commit-diff')!;
    const c2Diffs = (await diffHandler({}, projectDir, c2.oid)) as Array<{
      filepath: string;
      status: 'added' | 'modified' | 'deleted';
    }>;
    expect(c2Diffs).toEqual(
      expect.arrayContaining([
        { filepath: 'chapters/ch_01.md', status: 'added' },
        { filepath: 'settings/notes/world.md', status: 'added' },
      ]),
    );
    expect(c2Diffs.map((d) => d.filepath)).not.toContain('chapters');
    expect(c2Diffs.map((d) => d.filepath)).not.toContain('settings');
    expect(c2Diffs.map((d) => d.filepath)).not.toContain('settings/notes');

    // Commit 3: modify ch_01.md and delete settings/notes/world.md (removing settings tree)
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_01.md'),
      '# 第一章\n\n修改后的正文内容。\n',
      'utf8',
    );
    fs.rmSync(path.join(projectDir, 'settings', 'notes', 'world.md'));
    const c3 = await createNode(projectDir, '改章并删设定目录');

    const c3Diffs = (await diffHandler({}, projectDir, c3.oid)) as Array<{
      filepath: string;
      status: 'added' | 'modified' | 'deleted';
    }>;
    expect(c3Diffs).toEqual([
      { filepath: 'chapters/ch_01.md', status: 'modified' },
      { filepath: 'settings/notes/world.md', status: 'deleted' },
    ]);
  });

  it('Major 1: rolls back same-millisecond multi-delta mutations deterministically by (story_time DESC, rowid DESC) on both Git branch switch and chapter rollback', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'major1-same-ms-rowid',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [{ id: 'ep_01', index: 0, title: '第一章', status: 'drafted' } as any];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'draft',
          episodeRefs: ['ep_01'],
          sections: [{ id: 'sec_01', sort_order: 0, content_file: 'chapters/ch_01.md' }],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n主线起点\n', 'utf8');
    await initRepo(projectDir);
    wireGitCoordinatorsForTest();

    const mainBranch = (await git.currentBranch({ fs, dir: projectDir })) || 'main';

    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'bag_items',
        name: '储物袋',
        category: 'inventory_ledger',
        mode: 'multi_row',
        columns: [
          { key: 'item_name', label: '物品名', type: 'text', defaultValue: '' },
          { key: 'qty', label: '数量', type: 'number', min: 0, defaultValue: 1 },
        ],
      },
      [{ rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } }],
    );

    // 1) Branch switch path (`gitRestoreCoordinator.ts` -> `reconcileDerivedIndexesAfterGitTransition`)
    const switchHandler = fixture.ipcHandlers.get('git:branch-switch')!;
    const toIf = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: 'same-ms-branch',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
    )) as GitBranchSwitchResult;
    expect(toIf.ok).toBe(true);

    const ifDoc = loadProject(projectDir)!;
    ifDoc.episode_outlines!.push({
      id: 'ep_if_02',
      index: 1,
      title: '支线二章',
      status: 'drafted',
    } as any);
    ifDoc.novel!.chapters.push({
      id: 'ch_if_02',
      title: '支线二章',
      sort_order: 1,
      status: 'draft',
      episodeRefs: ['ep_if_02'],
      sections: [{ id: 'sec_if_02', sort_order: 0, content_file: 'chapters/ch_if_02.md' }],
    });
    saveProject(projectDir, ifDoc);
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch_if_02.md'),
      '# 支线二章\n连写两次变更\n',
      'utf8',
    );

    // Earlier delta has lexicographically LARGER id (`ffff`) than later delta (`0000`),
    // and we force identical `created_at` timestamps so `id DESC` would invert rollback order!
    const ifFirst = mutateCustomWorldTable({
      projectId,
      tableId: 'bag_items',
      deltaId: 'bag_items@t2:ffff-earlier',
      ops: [
        { op: 'set', rowKey: 'sword_01', column: 'qty', value: 5 },
        { op: 'upsert_row', rowKey: 'herb_mid', values: { item_name: '中途药草', qty: 1 } },
      ],
      storyTime: 2,
      chapterId: 'ch_if_02',
      episodeId: 'ep_if_02',
      source: 'chapter',
    });
    expect(ifFirst.ok).toBe(true);

    const ifSecond = mutateCustomWorldTable({
      projectId,
      tableId: 'bag_items',
      deltaId: 'bag_items@t2:0000-later',
      ops: [
        { op: 'set', rowKey: 'sword_01', column: 'qty', value: 9 },
        { op: 'upsert_row', rowKey: 'jade_end', values: { item_name: '末段玉佩', qty: 2 } },
      ],
      storyTime: 2,
      chapterId: 'ch_if_02',
      episodeId: 'ep_if_02',
      source: 'chapter',
    });
    expect(ifSecond.ok).toBe(true);

    const db = getDb();
    const fixedTs = '2026-11-20T00:00:00.000Z';
    db.prepare(
      `UPDATE closure_world_custom_delta SET created_at = ?
       WHERE project_id = ? AND id IN ('bag_items@t2:ffff-earlier', 'bag_items@t2:0000-later')`,
    ).run(fixedTs, projectId);

    const backMain = (await switchHandler(
      {},
      {
        projectPath: projectDir,
        branchName: mainBranch,
        createIfMissing: false,
      },
    )) as GitBranchSwitchResult;
    expect(backMain.ok).toBe(true);
    // Must revert cleanly to qty=2 (before ffff-earlier), NOT qty=5 + herb_mid!
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } },
    ]);

    // 2) Chapter rollback path (`safeDeleteCoordinator.ts`) + trash restore preserving rowid order
    const doc2 = loadProject(projectDir)!;
    doc2.episode_outlines!.push({
      id: 'ep_02',
      index: 1,
      title: '第二章',
      status: 'drafted',
    } as any);
    doc2.novel!.chapters.push({
      id: 'ch_02',
      title: '第二章',
      sort_order: 1,
      status: 'draft',
      episodeRefs: ['ep_02'],
      sections: [{ id: 'sec_02', sort_order: 0, content_file: 'chapters/ch_02.md' }],
    });
    saveProject(projectDir, doc2);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n同毫秒多写\n', 'utf8');

    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'bag_items',
        deltaId: 'bag_items@t2:zzzz-first',
        ops: [
          { op: 'set', rowKey: 'sword_01', column: 'qty', value: 6 },
          { op: 'upsert_row', rowKey: 'scroll_mid', values: { item_name: '中段残卷', qty: 1 } },
        ],
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
      }).ok,
    ).toBe(true);

    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'bag_items',
        deltaId: 'bag_items@t2:0001-second',
        ops: [{ op: 'set', rowKey: 'sword_01', column: 'qty', value: 11 }],
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
      }).ok,
    ).toBe(true);

    db.prepare(
      `UPDATE closure_world_custom_delta SET created_at = ?
       WHERE project_id = ? AND id IN ('bag_items@t2:zzzz-first', 'bag_items@t2:0001-second')`,
    ).run(fixedTs, projectId);

    const rb1 = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
    });
    expect(rb1.ok).toBe(true);
    expect(rb1.sqliteSummary.rolledBackCustomDeltas).toBe(2);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } },
    ]);

    // Restore from trash and roll back a SECOND time -> relative rowid order must survive restore!
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: rb1.opId });
    expect(restored.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 11 } },
      { rowKey: 'scroll_mid', values: { item_name: '中段残卷', qty: 1 } },
    ]);

    const rb2 = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
    });
    expect(rb2.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 2 } },
    ]);
  });

  it('Major 2: reports honest branch/preOid when post-checkout reconcile or derived reindex throws, and marks unquiesced when drain or release fails', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'major2-branch-honesty',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 10,
          sections: [
            { id: 's1', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 10 },
          ],
        } as any,
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n主线正文\n', 'utf8');
    await initRepo(projectDir);
    const mainBranch = (await git.currentBranch({ fs, dir: projectDir })) || 'main';
    const baseOid = await git.resolveRef({ fs, dir: projectDir, ref: 'HEAD' });

    // Seed an orphan SQLite chapter chunk so we can verify derived SQLite reconciliation still runs even when actions.reconcile throws!
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_entry (entry_id, project_id, entry_type, source_kind, name, body_text, index_text, chapter_id)
       VALUES (?, ?, 'chapter', 'chapter', 'ch_ghost', '幽灵章', '幽灵章', 'ch_ghost')`,
    ).run(`${projectId}:ch_ghost#c0`, projectId);

    const coord = createGitBranchSwitchCoordinator({ sealResources: sealNoopResources });

    // Case 2A: switchOrCreateBranch succeeds, then actions.reconcile THROWS!
    const fakeAutoSaved = '1'.repeat(40);
    const fakeNewHead = '2'.repeat(40);
    const recThrowRes = await coord(
      {
        projectPath: projectDir,
        branchName: 'reconcile-boom',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
      { projectPath: projectDir, assertCurrent() {} },
      {
        getRoot: async () => projectDir,
        normalizeBranchName: (name) => `if/${name}`,
        currentBranch: async () => mainBranch,
        listBranches: async () => [mainBranch],
        autoSaveDirtyWorktree: async () => ({ saved: true, oid: fakeAutoSaved }),
        switchOrCreateBranch: async () => ({ headOid: fakeNewHead, created: true }),
        assertNoActiveRun: () => {},
        reconcile: async () => {
          throw new Error('synthetic-reconcile-explosion');
        },
      },
    );
    expect(recThrowRes.ok).toBe(false);
    expect(recThrowRes.previousBranch).toBe(mainBranch);
    // MUST honestly reflect the switched HEAD & created branch & autoSavedPreOid!
    expect(recThrowRes.currentBranch).toBe('if/reconcile-boom');
    expect(recThrowRes.createdBranch).toBe(true);
    expect(recThrowRes.autoSavedPreOid).toBe(fakeAutoSaved);
    expect(recThrowRes.headOid).toBe(fakeNewHead);
    expect(recThrowRes.reconciled).toBe(false);
    expect(recThrowRes.error?.code).toBe('reconcile-failed');
    expect(recThrowRes.error?.detail).toContain('synthetic-reconcile-explosion');
    // Derived SQLite cleanup MUST NOT have been skipped!
    const ghostRows = db
      .prepare('SELECT entry_id FROM closure_entry WHERE project_id = ? AND chapter_id = ?')
      .all(projectId, 'ch_ghost');
    expect(ghostRows).toHaveLength(0);
    // Lock released cleanly so subsequent project lock succeeds
    expect(await withProjectLock(projectDir, () => 'unlocked-after-reconcile-throw')).toBe(
      'unlocked-after-reconcile-throw',
    );

    // Case 2B: switchOrCreateBranch + reconcile succeed, then post-switch derived index reconcile encounters malformed project.yaml (isolated warning, does not mask switched HEAD!)
    const originalProjectYaml = readFileSync(path.join(projectDir, 'project.yaml'), 'utf8');
    const derivedWarnRes = await coord(
      {
        projectPath: projectDir,
        branchName: 'derived-warn-ok',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
      { projectPath: projectDir, assertCurrent() {} },
      {
        getRoot: async () => projectDir,
        normalizeBranchName: (name) => `if/${name}`,
        currentBranch: async () => mainBranch,
        listBranches: async () => [mainBranch],
        autoSaveDirtyWorktree: async () => ({ saved: true, oid: fakeAutoSaved }),
        switchOrCreateBranch: async () => {
          // Corrupt on-disk project.yaml after checkout so loadProject inside reconcileDerivedIndexesAfterGitTransition throws/fails
          writeFileSync(path.join(projectDir, 'project.yaml'), '::invalid: [yaml\n', 'utf8');
          return { headOid: baseOid, created: true };
        },
        assertNoActiveRun: () => {},
        reconcile: async () => ({ state: 'completed' }),
      },
    );
    writeFileSync(path.join(projectDir, 'project.yaml'), originalProjectYaml, 'utf8');
    expect(derivedWarnRes.ok).toBe(true);
    expect(derivedWarnRes.currentBranch).toBe('if/derived-warn-ok');
    expect(derivedWarnRes.createdBranch).toBe(true);
    expect(derivedWarnRes.autoSavedPreOid).toBe(fakeAutoSaved);
    expect(derivedWarnRes.reconciled).toBe(true);

    // Case 2C: owner.drain() fails -> releaseOwnerWithLatch fails closed (restore-owner-not-drained),
    // MUST return error.code === 'unquiesced' (NOT swallow releaseErr into branch-switch-failed)!
    const { projectDir: drainFailDir } = createRegisteredNovelProject(
      rootTempDir,
      'major2-drain-fail',
    );
    ensureOrisonGitIgnore(drainFailDir);
    await initRepo(drainFailDir);
    const drainMain = (await git.currentBranch({ fs, dir: drainFailDir })) || 'main';
    const drainFailCoord = createGitBranchSwitchCoordinator({
      sealResources(owner) {
        for (const kind of ['agent', 'native', 'backup', 'transcripts', 'watchers'] as const) {
          owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
        }
        owner.attach('materials', {
          assertSealed() {},
          async drain() {
            throw new Error('materials-drain-stuck');
          },
          release() {},
        });
      },
    });
    const drainFailRes = await drainFailCoord(
      {
        projectPath: drainFailDir,
        branchName: 'never-entered',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
      { projectPath: drainFailDir, assertCurrent() {} },
      {
        getRoot: async () => drainFailDir,
        normalizeBranchName: (name) => `if/${name}`,
        currentBranch: async () => drainMain,
        listBranches: async () => [drainMain],
        autoSaveDirtyWorktree: async () => ({ saved: false }),
        switchOrCreateBranch: async () => ({ headOid: '3'.repeat(40), created: true }),
        assertNoActiveRun: () => {},
        reconcile: async () => ({ state: 'completed' }),
      },
    );
    expect(drainFailRes.ok).toBe(false);
    expect(drainFailRes.currentBranch).toBe(drainMain);
    expect(drainFailRes.createdBranch).toBe(false);
    expect(drainFailRes.error?.code).toBe('unquiesced');
    expect(drainFailRes.error?.detail).toContain('restore-owner-not-drained');
    // Project write admission remains sealed/held!
    await expect(withProjectLock(drainFailDir, () => 'should-fail')).rejects.toThrow();

    // Case 2D: switchOrCreateBranch succeeds, then releaseOwnerWithLatch fails -> MUST report honest currentBranch AND code === 'unquiesced'!
    const { projectDir: releaseFailDir } = createRegisteredNovelProject(
      rootTempDir,
      'major2-release-fail',
    );
    ensureOrisonGitIgnore(releaseFailDir);
    await initRepo(releaseFailDir);
    const releaseMain = (await git.currentBranch({ fs, dir: releaseFailDir })) || 'main';
    const releaseFailCoord = createGitBranchSwitchCoordinator({
      sealResources(owner) {
        for (const kind of ['agent', 'native', 'backup', 'transcripts', 'watchers'] as const) {
          owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
        }
        owner.attach('materials', {
          assertSealed() {},
          async drain() {},
          release() {
            throw new Error('materials-release-failed');
          },
        });
      },
    });
    const releaseFailRes = await releaseFailCoord(
      {
        projectPath: releaseFailDir,
        branchName: 'stuck-after-switch',
        createIfMissing: true,
        ensureIfPrefix: true,
      },
      { projectPath: releaseFailDir, assertCurrent() {} },
      {
        getRoot: async () => releaseFailDir,
        normalizeBranchName: (name) => `if/${name}`,
        currentBranch: async () => releaseMain,
        listBranches: async () => [releaseMain],
        autoSaveDirtyWorktree: async () => ({ saved: true, oid: fakeAutoSaved }),
        switchOrCreateBranch: async () => ({ headOid: fakeNewHead, created: true }),
        assertNoActiveRun: () => {},
        reconcile: async () => ({ state: 'completed' }),
      },
    );
    expect(releaseFailRes.ok).toBe(false);
    expect(releaseFailRes.currentBranch).toBe('if/stuck-after-switch');
    expect(releaseFailRes.createdBranch).toBe(true);
    expect(releaseFailRes.autoSavedPreOid).toBe(fakeAutoSaved);
    expect(releaseFailRes.headOid).toBe(fakeNewHead);
    expect(releaseFailRes.error?.code).toBe('unquiesced');
    expect(releaseFailRes.error?.detail).toContain('materials-release-failed');
    await expect(withProjectLock(releaseFailDir, () => 'should-stay-held')).rejects.toThrow();
  });

  it('Major 3 + Minor 6: intermediate chapter safe delete preserves ch_03 custom world table rows (both Tier 1 causal replay and Tier 2 causal dependency fallback), backs up slice before patch, and restores 100% losslessly from trash', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'major3-mid-chapter-del',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一章', status: 'drafted' } as any,
      { id: 'ep_02', index: 1, title: '第二章', status: 'drafted' } as any,
      { id: 'ep_03', index: 2, title: '第三章', status: 'drafted' } as any,
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 'sec_01', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 120,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 'sec_02', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 120 },
          ],
        },
        {
          id: 'ch_03',
          title: '第三章',
          sort_order: 2,
          status: 'final',
          word_count: 140,
          episodeRefs: ['ep_03'],
          sections: [
            { id: 'sec_03', sort_order: 0, content_file: 'chapters/ch_03.md', word_count: 140 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n开端\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n中间章\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_03.md'), '# 第三章\n后续章\n', 'utf8');
    await initRepo(projectDir);

    // Table A (Tier 1 replayable): ch_01 -> ch_02 -> ch_03 modify same table `bag_items`
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'bag_items',
        name: '储物袋',
        category: 'inventory_ledger',
        mode: 'multi_row',
        columns: [
          { key: 'item_name', label: '物品名', type: 'text', defaultValue: '' },
          { key: 'qty', label: '数量', type: 'number', min: 0, defaultValue: 1 },
        ],
      },
      [{ rowKey: 'sword_01', values: { item_name: '青云剑', qty: 1 } }],
    );

    // Table B (Tier 1 arithmetic replay): gold ledger with add ops across ch_01 -> ch_02 -> ch_03
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'hero_gold',
        name: '灵石账本',
        category: 'system_panel',
        mode: 'singleton_kv',
        columns: [{ key: 'gold', label: '灵石', type: 'currency', min: 0, defaultValue: 100 }],
      },
      [{ rowKey: 'main', values: { gold: 100 } }],
    );

    // Table C (Tier 2 causal dependency fallback): ch_03 upgrades `ring_shared` created in ch_02 + adds `armor_ch3`
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'relic_bag',
        name: '法宝栏',
        category: 'inventory_ledger',
        mode: 'multi_row',
        columns: [
          { key: 'item_name', label: '法宝', type: 'text', defaultValue: '' },
          { key: 'lvl', label: '品阶', type: 'number', min: 1, defaultValue: 1 },
        ],
      },
      [{ rowKey: 'blade_01', values: { item_name: '长刀', lvl: 1 } }],
    );

    // ch_01 mutations (t=1)
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'bag_items',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'set', rowKey: 'sword_01', column: 'qty', value: 2 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'hero_gold',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 50 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'relic_bag',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'set', rowKey: 'blade_01', column: 'lvl', value: 2 },
      }).ok,
    ).toBe(true);

    // ch_02 mutations (t=2) — intermediate chapter to be deleted!
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'bag_items',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'sword_01', column: 'qty', value: 3 },
          { op: 'upsert_row', rowKey: 'herb_ch2', values: { item_name: '二章灵草', qty: 4 } },
        ],
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'hero_gold',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 200 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'relic_bag',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'blade_01', column: 'lvl', value: 3 },
          { op: 'upsert_row', rowKey: 'ring_shared', values: { item_name: '青铜戒', lvl: 1 } },
          { op: 'upsert_row', rowKey: 'potion_ch2', values: { item_name: '二章丹药', lvl: 1 } },
        ],
      }).ok,
    ).toBe(true);

    // ch_03 mutations (t=3) — surviving later chapter!
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'bag_items',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'sword_01', column: 'qty', value: 7 },
          { op: 'upsert_row', rowKey: 'shield_ch3', values: { item_name: '三章玄盾', qty: 1 } },
        ],
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'hero_gold',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 30 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'relic_bag',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'ring_shared', column: 'lvl', value: 5 },
          { op: 'upsert_row', rowKey: 'armor_ch3', values: { item_name: '三章宝甲', lvl: 2 } },
        ],
      }).ok,
    ).toBe(true);

    // Seed closure_world_slice + closure_world_patch for ep_02 to assert Minor 6 backup order!
    const db = getDb();
    db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, kind, title, summary, episode_id)
       VALUES ('ep_02:2', ?, 2, 'chapter', '第二章世界切片', '切片摘要', 'ep_02')`,
    ).run(projectId);
    db.prepare(
      `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
       VALUES ('patch_ep02_1', 'ep_02:2', ?, 'subj_hero', 'location', 'replace', '"灵泉"', 'physical', 'derived')`,
    ).run(projectId);

    // Delete intermediate chapter ch_02 with preserve_gap_freeze
    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_02' },
      chapterPolicy: 'preserve_gap_freeze',
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.applied).toBe(true);

    // Tier 1 assertions (`bag_items` & `hero_gold`): ch_03 rows intact, ch_02 cleanly undone, asOf(3) consistent!
    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 7 } },
      { rowKey: 'shield_ch3', values: { item_name: '三章玄盾', qty: 1 } },
    ]);
    expect(projectCustomWorldTableAtStoryTime(projectId, 'bag_items', 3)!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 7 } },
      { rowKey: 'shield_ch3', values: { item_name: '三章玄盾', qty: 1 } },
    ]);
    expect(getCustomWorldTable(projectId, 'hero_gold')!.rows).toEqual([
      { rowKey: 'main', values: { gold: 180 } },
    ]);

    // Tier 2 assertions (`relic_bag`): ch_02 pure row (`potion_ch2`) removed & untouched cell (`blade_01.lvl`) reverted 3->2,
    // while ch_03's `ring_shared(lvl=5)` and `armor_ch3(lvl=2)` are preserved 100% intact!
    expect(getCustomWorldTable(projectId, 'relic_bag')!.rows).toEqual([
      { rowKey: 'blade_01', values: { item_name: '长刀', lvl: 2 } },
      { rowKey: 'ring_shared', values: { item_name: '青铜戒', lvl: 5 } },
      { rowKey: 'armor_ch3', values: { item_name: '三章宝甲', lvl: 2 } },
    ]);

    // No ch_02 deltas remain; ch_01 and ch_03 deltas survive!
    const remainingCh2Deltas = db
      .prepare(
        "SELECT id FROM closure_world_custom_delta WHERE project_id = ? AND chapter_id = 'ch_02'",
      )
      .all(projectId);
    expect(remainingCh2Deltas).toHaveLength(0);
    const remainingCh3Deltas = db
      .prepare(
        "SELECT id FROM closure_world_custom_delta WHERE project_id = ? AND chapter_id = 'ch_03'",
      )
      .all(projectId);
    expect(remainingCh3Deltas).toHaveLength(3);

    // Minor 6 assertion: trash manifest backs up parent `closure_world_slice` BEFORE child `closure_world_patch`!
    const manifestPath = path.join(projectDir, delRes.trashManifestPath!);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      backedUpSqliteRows: Array<{ table: string; rows: unknown[] }>;
    };
    const sliceIdx = manifest.backedUpSqliteRows.findIndex(
      (g) => g.table === 'closure_world_slice',
    );
    const patchIdx = manifest.backedUpSqliteRows.findIndex(
      (g) => g.table === 'closure_world_patch',
    );
    expect(sliceIdx).toBeGreaterThanOrEqual(0);
    expect(patchIdx).toBeGreaterThan(sliceIdx);

    // Trash restore: 100% lossless restoration of all 3 custom tables, historical as-of snapshots, and world slice/patch!
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(restored.restored).toBe(true);

    expect(getCustomWorldTable(projectId, 'bag_items')!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 7 } },
      { rowKey: 'herb_ch2', values: { item_name: '二章灵草', qty: 4 } },
      { rowKey: 'shield_ch3', values: { item_name: '三章玄盾', qty: 1 } },
    ]);
    expect(projectCustomWorldTableAtStoryTime(projectId, 'bag_items', 2)!.rows).toEqual([
      { rowKey: 'sword_01', values: { item_name: '青云剑', qty: 3 } },
      { rowKey: 'herb_ch2', values: { item_name: '二章灵草', qty: 4 } },
    ]);
    expect(getCustomWorldTable(projectId, 'hero_gold')!.rows).toEqual([
      { rowKey: 'main', values: { gold: 380 } },
    ]);
    expect(getCustomWorldTable(projectId, 'relic_bag')!.rows).toEqual([
      { rowKey: 'blade_01', values: { item_name: '长刀', lvl: 3 } },
      { rowKey: 'ring_shared', values: { item_name: '青铜戒', lvl: 5 } },
      { rowKey: 'potion_ch2', values: { item_name: '二章丹药', lvl: 1 } },
      { rowKey: 'armor_ch3', values: { item_name: '三章宝甲', lvl: 2 } },
    ]);

    const restoredSlices = db
      .prepare("SELECT id FROM closure_world_slice WHERE project_id = ? AND id = 'ep_02:2'")
      .all(projectId);
    const restoredPatches = db
      .prepare("SELECT id FROM closure_world_patch WHERE project_id = ? AND id = 'patch_ep02_1'")
      .all(projectId);
    expect(restoredSlices).toHaveLength(1);
    expect(restoredPatches).toHaveLength(1);
  });

  it('Mid-chapter Major 1: aborts Tier 1 replay and falls back to Tier 2 when out-of-band upsertCustomWorldTable edits columns, rows, or inlineRender between ch_02..ch_03 or after ch_03', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'major1-tier1-continuity',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一章', status: 'drafted' } as any,
      { id: 'ep_02', index: 1, title: '第二章', status: 'drafted' } as any,
      { id: 'ep_03', index: 2, title: '第三章', status: 'drafted' } as any,
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 'sec_01', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 'sec_02', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_03',
          title: '第三章',
          sort_order: 2,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_03'],
          sections: [
            { id: 'sec_03', sort_order: 0, content_file: 'chapters/ch_03.md', word_count: 100 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n开端\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n中间章\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_03.md'), '# 第三章\n后续章\n', 'utf8');
    await initRepo(projectDir);

    // Table 1: out-of-band upsertCustomWorldTable BETWEEN ch_02 and ch_03 (breaks adjacent windowDeltas continuity)
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'party_between',
        name: '小队战力表（章间改表）',
        category: 'attribute_sheet',
        mode: 'multi_row',
        columns: [
          { key: 'name', label: '姓名', type: 'text', defaultValue: '' },
          { key: 'atk', label: '攻击', type: 'number', min: 0, defaultValue: 10 },
        ],
      },
      [{ rowKey: 'hero', values: { name: '主角', atk: 10 } }],
    );

    // Table 2: out-of-band upsertCustomWorldTable AFTER ch_03 (breaks last windowDelta -> live DB continuity)
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'party_after',
        name: '小队战力表（章后改表）',
        category: 'attribute_sheet',
        mode: 'multi_row',
        columns: [
          { key: 'name', label: '姓名', type: 'text', defaultValue: '' },
          { key: 'atk', label: '攻击', type: 'number', min: 0, defaultValue: 10 },
        ],
      },
      [{ rowKey: 'hero', values: { name: '主角', atk: 10 } }],
    );

    // Table 3: out-of-band upsertCustomWorldTable AFTER ch_03 updating ONLY inlineRender (rows stay identical!)
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'inline_only_after',
        name: '灵石面板（仅改渲染模板）',
        category: 'system_panel',
        mode: 'singleton_kv',
        columns: [{ key: 'gold', label: '灵石', type: 'currency', min: 0, defaultValue: 100 }],
      },
      [{ rowKey: 'main', values: { gold: 100 } }],
    );

    // ch_01 (t=1)
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_between',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'set', rowKey: 'hero', column: 'atk', value: 12 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_after',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'set', rowKey: 'hero', column: 'atk', value: 12 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'inline_only_after',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 20 },
      }).ok,
    ).toBe(true);

    // ch_02 (t=2) — intermediate chapter to delete
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_between',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'hero', column: 'atk', value: 15 },
          { op: 'upsert_row', rowKey: 'npc_ch2', values: { name: '二章过客', atk: 5 } },
        ],
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_after',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'hero', column: 'atk', value: 14 },
          { op: 'upsert_row', rowKey: 'temp_ch2', values: { name: '二章临时队友', atk: 6 } },
        ],
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'inline_only_after',
        storyTime: 2,
        chapterId: 'ch_02',
        episodeId: 'ep_02',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 100 },
      }).ok,
    ).toBe(true);

    // Out-of-band upsertCustomWorldTable BETWEEN ch_02 and ch_03 on `party_between`
    const betweenInlineRender = {
      fullTemplate: '【小队】{{name}} | 攻击 {{atk}} | 称号 {{title}}',
      compactDeltaTemplate: '战力变更：{{delta}}',
      omitZeroOrEmpty: true,
    };
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'party_between',
        name: '小队战力表（章间改表）',
        category: 'attribute_sheet',
        mode: 'multi_row',
        columns: [
          { key: 'name', label: '姓名', type: 'text', defaultValue: '' },
          { key: 'atk', label: '攻击', type: 'number', min: 0, defaultValue: 10 },
          { key: 'title', label: '称号', type: 'text', defaultValue: '无' },
        ],
        inlineRender: betweenInlineRender,
      },
      [
        { rowKey: 'hero', values: { name: '主角', atk: 15, title: '剑主' } },
        { rowKey: 'npc_ch2', values: { name: '二章过客', atk: 5, title: '路人' } },
        { rowKey: 'ally_between', values: { name: '章间队友', atk: 20, title: '护卫' } },
      ],
    );

    // ch_03 (t=3)
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_between',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        op: { op: 'set', rowKey: 'hero', column: 'atk', value: 18 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'party_after',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        op: { op: 'set', rowKey: 'hero', column: 'atk', value: 19 },
      }).ok,
    ).toBe(true);
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'inline_only_after',
        storyTime: 3,
        chapterId: 'ch_03',
        episodeId: 'ep_03',
        source: 'chapter',
        op: { op: 'add', rowKey: 'main', column: 'gold', amount: 40 },
      }).ok,
    ).toBe(true);

    // Out-of-band upsertCustomWorldTable AFTER ch_03 on `party_after` (adds column + row + inlineRender)
    const afterInlineRender = {
      fullTemplate: '【阵营】{{name}} ({{faction}}) ATK={{atk}}',
      compactDeltaTemplate: '阵营变动：{{delta}}',
      omitZeroOrEmpty: true,
    };
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'party_after',
        name: '小队战力表（章后改表）',
        category: 'attribute_sheet',
        mode: 'multi_row',
        columns: [
          { key: 'name', label: '姓名', type: 'text', defaultValue: '' },
          { key: 'atk', label: '攻击', type: 'number', min: 0, defaultValue: 10 },
          { key: 'faction', label: '阵营', type: 'text', defaultValue: '散修' },
        ],
        inlineRender: afterInlineRender,
      },
      [
        { rowKey: 'hero', values: { name: '主角', atk: 19, faction: '青云宗' } },
        { rowKey: 'temp_ch2', values: { name: '二章临时队友', atk: 6, faction: '散修' } },
        { rowKey: 'ally_after', values: { name: '章后队友', atk: 25, faction: '天机阁' } },
      ],
    );

    // Out-of-band upsertCustomWorldTable AFTER ch_03 on `inline_only_after` (ONLY inlineRender updated, no initialRows)
    const inlineOnlyRender = {
      fullTemplate: '【灵石】{{gold}}',
      compactDeltaTemplate: '灵石变动：{{delta}}',
      omitZeroOrEmpty: false,
    };
    upsertCustomWorldTable(projectId, {
      tableId: 'inline_only_after',
      name: '灵石面板（仅改渲染模板）',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [{ key: 'gold', label: '灵石', type: 'currency', min: 0, defaultValue: 100 }],
      inlineRender: inlineOnlyRender,
    });

    // Safe-delete intermediate chapter ch_02
    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_02' },
      chapterPolicy: 'preserve_gap_freeze',
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.applied).toBe(true);

    // `party_between`: out-of-band column `title`, row `ally_between`, and `inlineRender` MUST survive intact;
    // ch_02-only untouched row `npc_ch2` is cleanly removed!
    const betweenAfterDel = getCustomWorldTable(projectId, 'party_between')!;
    expect(betweenAfterDel.def.columns.map((c) => c.key)).toEqual(['name', 'atk', 'title']);
    expect(betweenAfterDel.def.inlineRender).toEqual(betweenInlineRender);
    expect(betweenAfterDel.rows).toEqual([
      { rowKey: 'hero', values: { name: '主角', atk: 18, title: '剑主' } },
      { rowKey: 'ally_between', values: { name: '章间队友', atk: 20, title: '护卫' } },
    ]);

    // `party_after`: out-of-band column `faction`, row `ally_after`, and `inlineRender` MUST survive intact;
    // ch_02-only untouched row `temp_ch2` is cleanly removed!
    const afterAfterDel = getCustomWorldTable(projectId, 'party_after')!;
    expect(afterAfterDel.def.columns.map((c) => c.key)).toEqual(['name', 'atk', 'faction']);
    expect(afterAfterDel.def.inlineRender).toEqual(afterInlineRender);
    expect(afterAfterDel.rows).toEqual([
      { rowKey: 'hero', values: { name: '主角', atk: 19, faction: '青云宗' } },
      { rowKey: 'ally_after', values: { name: '章后队友', atk: 25, faction: '天机阁' } },
    ]);

    // `inline_only_after`: inlineRender-only out-of-band edit MUST survive intact!
    const inlineOnlyAfterDel = getCustomWorldTable(projectId, 'inline_only_after')!;
    expect(inlineOnlyAfterDel.def.inlineRender).toEqual(inlineOnlyRender);
    expect(inlineOnlyAfterDel.rows).toEqual([{ rowKey: 'main', values: { gold: 260 } }]);

    // Trash restore must recover pre-delete state losslessly
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'party_between')!.rows).toEqual([
      { rowKey: 'hero', values: { name: '主角', atk: 18, title: '剑主' } },
      { rowKey: 'npc_ch2', values: { name: '二章过客', atk: 5, title: '路人' } },
      { rowKey: 'ally_between', values: { name: '章间队友', atk: 20, title: '护卫' } },
    ]);
    expect(getCustomWorldTable(projectId, 'party_after')!.rows).toEqual([
      { rowKey: 'hero', values: { name: '主角', atk: 19, faction: '青云宗' } },
      { rowKey: 'temp_ch2', values: { name: '二章临时队友', atk: 6, faction: '散修' } },
      { rowKey: 'ally_after', values: { name: '章后队友', atk: 25, faction: '天机阁' } },
    ]);
    expect(getCustomWorldTable(projectId, 'inline_only_after')!.def.inlineRender).toEqual(
      inlineOnlyRender,
    );
  });

  it('Mid-chapter Major 2: Tier 2 preserves live upgrade_schema columns on untouched rows, fills live defaults on restored deleted rows, recomputes computed_formula cleanly, and keeps subsequent mutateCustomWorldTable working', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(
      rootTempDir,
      'major2-tier2-schema-formula',
    );
    ensureOrisonGitIgnore(projectDir);
    const doc = loadProject(projectDir)!;
    doc.episode_outlines = [
      { id: 'ep_01', index: 0, title: '第一章', status: 'drafted' } as any,
      { id: 'ep_02', index: 1, title: '第二章', status: 'drafted' } as any,
      { id: 'ep_03', index: 2, title: '第三章', status: 'drafted' } as any,
    ];
    doc.novel = {
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_01'],
          sections: [
            { id: 'sec_01', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_02'],
          sections: [
            { id: 'sec_02', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 100 },
          ],
        },
        {
          id: 'ch_03',
          title: '第三章',
          sort_order: 2,
          status: 'final',
          word_count: 100,
          episodeRefs: ['ep_03'],
          sections: [
            { id: 'sec_03', sort_order: 0, content_file: 'chapters/ch_03.md', word_count: 100 },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(projectDir, doc);
    writeFileSync(path.join(projectDir, 'chapters', 'ch_01.md'), '# 第一章\n开端\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_02.md'), '# 第二章\n系统升维\n', 'utf8');
    writeFileSync(path.join(projectDir, 'chapters', 'ch_03.md'), '# 第三章\n后续战斗\n', 'utf8');
    await initRepo(projectDir);

    // Multi-row v1 table with r1, r2, and r_deleted (+ a legacy column removed in v2)
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'abyss_panel',
        name: '深渊抗性面板',
        category: 'attribute_sheet',
        mode: 'multi_row',
        columns: [
          { key: 'name', label: '角色', type: 'text', defaultValue: '' },
          { key: 'base_def', label: '基础防御', type: 'number', min: 0, defaultValue: 10 },
          { key: 'legacy_note', label: '旧版备注', type: 'text', defaultValue: '' },
        ],
      },
      [
        { rowKey: 'r1', values: { name: '主角', base_def: 8, legacy_note: 'v1' } },
        { rowKey: 'r2', values: { name: '同伴', base_def: 18, legacy_note: 'v1' } },
        { rowKey: 'r_deleted', values: { name: '旧守卫', base_def: 12, legacy_note: '已废弃' } },
      ],
    );

    // ch_01 (t=1): baseline values under v1
    expect(
      mutateCustomWorldTable({
        projectId,
        tableId: 'abyss_panel',
        storyTime: 1,
        chapterId: 'ch_01',
        episodeId: 'ep_01',
        source: 'chapter',
        ops: [
          { op: 'set', rowKey: 'r1', column: 'base_def', value: 10 },
          { op: 'set', rowKey: 'r2', column: 'base_def', value: 20 },
          { op: 'set', rowKey: 'r_deleted', column: 'base_def', value: 15 },
        ],
      }).ok,
    ).toBe(true);

    // ch_02 (t=2): upgrade_schema v1 -> v2 (adds `abyss_resonance` + formula `resist_rate`, removes `legacy_note`),
    // modifies r2.base_def (20 -> 30), and removes `r_deleted`
    const ch2Upgrade = mutateCustomWorldTable({
      projectId,
      tableId: 'abyss_panel',
      storyTime: 2,
      chapterId: 'ch_02',
      episodeId: 'ep_02',
      source: 'chapter',
      ops: [
        {
          op: 'upgrade_schema',
          nextSchemaVersion: 2,
          addColumns: [
            { key: 'abyss_resonance', label: '深渊共鸣', type: 'number', min: 0, defaultValue: 2 },
            {
              key: 'resist_rate',
              label: '抗性系数',
              type: 'computed_formula',
              formula: 'base_def + abyss_resonance * 5',
            },
          ],
          removeColumns: ['legacy_note'],
          backfillValues: { abyss_resonance: 4 },
        },
        { op: 'set', rowKey: 'r2', column: 'base_def', value: 30 },
        { op: 'remove_row', rowKey: 'r_deleted' },
      ],
    });
    expect(ch2Upgrade.ok).toBe(true);

    // ch_03 (t=3): modifies r1.abyss_resonance = 10 ONLY (untouched r2 & r_deleted!)
    // Because ch_03 references v2 column `abyss_resonance`, deleting ch_02 fails Tier 1 with UNKNOWN_COLUMN
    // and falls back to Tier 2 while keeping v2 `currentTableDef`.
    const ch3Mut = mutateCustomWorldTable({
      projectId,
      tableId: 'abyss_panel',
      storyTime: 3,
      chapterId: 'ch_03',
      episodeId: 'ep_03',
      source: 'chapter',
      op: { op: 'set', rowKey: 'r1', column: 'abyss_resonance', value: 10 },
    });
    expect(ch3Mut.ok).toBe(true);

    // Safe-delete intermediate chapter ch_02
    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_02' },
      chapterPolicy: 'preserve_gap_freeze',
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);
    expect(delRes.applied).toBe(true);

    const afterDel = getCustomWorldTable(projectId, 'abyss_panel')!;
    expect(afterDel.def.schemaVersion).toBe(2);
    expect(afterDel.def.columns.map((c) => c.key)).toEqual([
      'name',
      'base_def',
      'abyss_resonance',
      'resist_rate',
    ]);

    const byKey = new Map(afterDel.rows.map((r) => [r.rowKey, r.values]));
    // r1: ch_03 mutation preserved
    expect(byKey.get('r1')).toEqual({
      name: '主角',
      base_def: 10,
      abyss_resonance: 10,
      resist_rate: 60,
    });
    // r2: ch_02 base_def reverted 30->20, v2 `abyss_resonance` NOT stripped, obsolete `legacy_note` NOT resurrected,
    // and `resist_rate` accurately recomputed (20 + 4*5 = 40, NOT stale 50)!
    expect(byKey.get('r2')).toEqual({
      name: '同伴',
      base_def: 20,
      abyss_resonance: 4,
      resist_rate: 40,
    });
    // r_deleted: restored with live v2 default `abyss_resonance: 2`, obsolete `legacy_note` stripped,
    // and `resist_rate` accurately recomputed (15 + 2*5 = 25) without FORMULA_EVAL_ERROR!
    expect(byKey.get('r_deleted')).toEqual({
      name: '旧守卫',
      base_def: 15,
      abyss_resonance: 2,
      resist_rate: 25,
    });

    // Critical follow-up: subsequent mutateCustomWorldTable on ANY row MUST succeed with zero FORMULA_EVAL_ERROR!
    const followUp = mutateCustomWorldTable({
      projectId,
      tableId: 'abyss_panel',
      storyTime: 4,
      chapterId: 'ch_03',
      episodeId: 'ep_03',
      source: 'chapter',
      op: { op: 'set', rowKey: 'r2', column: 'abyss_resonance', value: 6 },
    });
    expect(followUp.ok).toBe(true);
    expect(followUp.violations).toEqual([]);
    const followUpR2 = followUp.rows.find((r) => r.rowKey === 'r2')!;
    expect(followUpR2.values).toEqual({
      name: '同伴',
      base_def: 20,
      abyss_resonance: 6,
      resist_rate: 50,
    });

    // Trash restore recovers pre-delete state cleanly
    const restored = await restoreTrashEntry({ projectPath: projectDir, opId: delRes.opId });
    expect(restored.ok).toBe(true);
    expect(getCustomWorldTable(projectId, 'abyss_panel')!.rows).toEqual([
      {
        rowKey: 'r1',
        values: { name: '主角', base_def: 10, abyss_resonance: 10, resist_rate: 60 },
      },
      { rowKey: 'r2', values: { name: '同伴', base_def: 30, abyss_resonance: 4, resist_rate: 50 } },
    ]);
  });
});

describe('Major 2 — withMainMineruBranchSwitch fail-closed gate (main/index.ts)', () => {
  const dummyActions = {
    getRoot: vi.fn(async (p: string) => p),
    normalizeBranchName: vi.fn((name: string) => name),
    currentBranch: vi.fn(async () => 'main'),
    listBranches: vi.fn(async () => ['main']),
    autoSaveDirtyWorktree: vi.fn(async () => ({ saved: false })),
    switchOrCreateBranch: vi.fn(async () => ({ headOid: 'a'.repeat(40), created: false })),
    assertNoActiveRun: vi.fn(),
    reconcile: vi.fn(async () => ({ state: 'completed' as const })),
  };

  async function loadFreshMainMineruBranchSwitch() {
    vi.resetModules();
    const fence = {
      stopWaiting: vi.fn(),
      drain: vi.fn(async () => {}),
      rebind: vi.fn(async (reinstall: () => Promise<void>) => {
        await reinstall();
      }),
      resume: vi.fn(),
    };
    const sealDocumentParseIntake = vi.fn(() => fence);
    vi.doMock('../main/research/documentParseService', () => ({
      withDocumentParseLocalQuiescence: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      getDocumentParseIndexResources: vi.fn(),
      sealDocumentParseIntake,
      withDocumentParseNativeOwnerOpening: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    }));
    const mainMod = await import('../main/index');
    return {
      withMainMineruBranchSwitch: mainMod.withMainMineruBranchSwitch,
      fence,
      sealDocumentParseIntake,
    };
  }

  afterEach(() => {
    vi.doUnmock('../main/research/documentParseService');
  });

  it('keeps parserLifecycleFence held fail-closed when branch switch returns unquiesced', async () => {
    const { withMainMineruBranchSwitch, fence } = await loadFreshMainMineruBranchSwitch();
    const wrapped = withMainMineruBranchSwitch(async () => ({
      ok: false,
      projectPath: 'C:/fake/proj',
      previousBranch: 'main',
      currentBranch: 'main',
      createdBranch: false,
      reconciled: false,
      error: {
        code: 'unquiesced',
        detail: 'restore-drain-failed; Project admission remains held: restore-owner-not-drained',
      },
    }));

    const res = await wrapped(
      { projectPath: 'C:/fake/proj', branchName: 'if/test' },
      { projectPath: 'C:/fake/proj', assertCurrent() {} },
      dummyActions,
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('unquiesced');
    expect(fence.rebind).not.toHaveBeenCalled();
    expect(fence.resume).not.toHaveBeenCalled();
    // Subsequent call MUST be blocked fail-closed because parserLifecycleFence was never cleared!
    expect(() =>
      wrapped(
        { projectPath: 'C:/fake/proj', branchName: 'if/test' },
        { projectPath: 'C:/fake/proj', assertCurrent() {} },
        dummyActions,
      ),
    ).toThrow('mineru-main-maintenance-held');
  });

  it('keeps parserLifecycleFence held fail-closed when branch switch is partial after HEAD moved (reconcile-failed)', async () => {
    const { withMainMineruBranchSwitch, fence } = await loadFreshMainMineruBranchSwitch();
    const wrapped = withMainMineruBranchSwitch(async () => ({
      ok: false,
      projectPath: 'C:/fake/proj',
      previousBranch: 'main',
      currentBranch: 'if/partial',
      createdBranch: true,
      headOid: 'b'.repeat(40),
      reconciled: false,
      error: {
        code: 'reconcile-failed',
        detail: '支线已切换，来源对账异常：observer boom',
      },
    }));

    const res = await wrapped(
      { projectPath: 'C:/fake/proj', branchName: 'if/partial' },
      { projectPath: 'C:/fake/proj', assertCurrent() {} },
      dummyActions,
    );
    expect(res.ok).toBe(false);
    expect(res.currentBranch).toBe('if/partial');
    expect(fence.rebind).not.toHaveBeenCalled();
    expect(fence.resume).not.toHaveBeenCalled();
    expect(() =>
      wrapped(
        { projectPath: 'C:/fake/proj', branchName: 'if/partial' },
        { projectPath: 'C:/fake/proj', assertCurrent() {} },
        dummyActions,
      ),
    ).toThrow('mineru-main-maintenance-held');
  });

  it('resumes and clears parserLifecycleFence on clean pre-checkout refusal and rebinds on success', async () => {
    const { withMainMineruBranchSwitch, fence } = await loadFreshMainMineruBranchSwitch();
    const wrappedRefused = withMainMineruBranchSwitch(async () => ({
      ok: false,
      projectPath: 'C:/fake/proj',
      previousBranch: 'main',
      currentBranch: 'main',
      createdBranch: false,
      reconciled: false,
      error: { code: 'branch-not-found', detail: '未找到剧情分支' },
    }));
    const refusedRes = await wrappedRefused(
      { projectPath: 'C:/fake/proj', branchName: 'if/missing' },
      { projectPath: 'C:/fake/proj', assertCurrent() {} },
      dummyActions,
    );
    expect(refusedRes.ok).toBe(false);
    expect(fence.resume).toHaveBeenCalledTimes(1);
    expect(fence.rebind).not.toHaveBeenCalled();

    // Fence was cleanly cleared, so a subsequent successful branch switch proceeds and rebinds!
    const wrappedOk = withMainMineruBranchSwitch(async () => ({
      ok: true,
      projectPath: 'C:/fake/proj',
      previousBranch: 'main',
      currentBranch: 'if/ok',
      createdBranch: true,
      headOid: 'c'.repeat(40),
      reconciled: true,
    }));
    const okRes = await wrappedOk(
      { projectPath: 'C:/fake/proj', branchName: 'if/ok' },
      { projectPath: 'C:/fake/proj', assertCurrent() {} },
      dummyActions,
    );
    expect(okRes.ok).toBe(true);
    expect(fence.rebind).toHaveBeenCalledTimes(1);
  });
});

describe('P1R1-#6 & #9 — project.sqlite reset on Git transition and safeDelete UI notifications', () => {
  let rootTempDir = '';

  beforeEach(() => {
    closeDb();
    resetSqliteVecState();
    fixture.ipcHandlers.clear();
    fixture.sentEvents = [];
    const nativeTmp = fs.realpathSync.native(tmpdir());
    rootTempDir = fs.realpathSync.native(
      mkdtempSync(path.join(nativeTmp, 'closure-p1r1-git-del-')),
    );
    fixture.home = path.join(rootTempDir, 'home');
    mkdirSync(fixture.home, { recursive: true });
    allowPath(rootTempDir);
    getDb();
  });

  afterEach(async () => {
    const { closeAllProjectDbs } = await import('../main/db/projectDatabase');
    closeAllProjectDbs();
    closeDb();
    if (rootTempDir) rmBestEffort(rootTempDir);
  });

  it('reconcileDerivedIndexesAfterGitTransition clears .closure/project.sqlite derived tables (P1R1-#6)', async () => {
    const { projectDir, projectId } = createRegisteredNovelProject(rootTempDir, 'p1r1-git-reset');
    const { openProjectSqliteDatabase } = await import('../main/db/projectDatabase');
    const { reconcileDerivedIndexesAfterGitTransition } = await import(
      '../main/ipc/gitRestoreCoordinator'
    );

    const projDb = openProjectSqliteDatabase(projectDir);
    const now = Date.now();
    projDb
      .prepare(
        `INSERT INTO project_graph_nodes (graph_generation, node_id, project_id, label, name, rating_scope, properties_json, updated_at_ms)
       VALUES (1, 'stale-node', ?, 'Chapter', 'ch_99', 'general', '{}', ?)`,
      )
      .run(projectId, now);
    projDb
      .prepare(
        'UPDATE project_meta SET active_generation = 5, graph_generation = 2 WHERE singleton = 1',
      )
      .run();

    await reconcileDerivedIndexesAfterGitTransition(projectDir, projectId, {
      runStage2BReindex: false,
    });

    const countRow = projDb.prepare('SELECT COUNT(*) AS cnt FROM project_graph_nodes').get() as {
      cnt: number;
    };
    const metaRow = projDb
      .prepare('SELECT active_generation, graph_generation FROM project_meta WHERE singleton = 1')
      .get() as {
      active_generation: number;
      graph_generation: number;
    };
    expect(countRow.cnt).toBe(0);
    expect(metaRow.active_generation).toBe(0);
    expect(metaRow.graph_generation).toBe(0);
  });

  it('executeSafeDelete, executeChapterRollback, and restoreTrashEntry emit outline:changed and chapter:changed notifications (P1R1-#9)', async () => {
    const { projectDir } = createRegisteredNovelProject(rootTempDir, 'p1r1-safe-del-notify');
    const ch1Path = path.join(projectDir, 'chapters', 'ch_01.md');
    const ch2Path = path.join(projectDir, 'chapters', 'ch_02.md');
    writeFileSync(ch1Path, '# 第一章\n正文一', 'utf8');
    writeFileSync(ch2Path, '# 第二章\n正文二', 'utf8');
    const doc = loadProject(projectDir)!;
    doc.novel = {
      ...(doc.novel ?? {}),
      chapters: [
        {
          id: 'ch_01',
          title: '第一章',
          sort_order: 0,
          status: 'final',
          word_count: 6,
          sections: [
            { id: 'ch_01_main', sort_order: 0, content_file: 'chapters/ch_01.md', word_count: 6 },
          ],
        } as any,
        {
          id: 'ch_02',
          title: '第二章',
          sort_order: 1,
          status: 'final',
          word_count: 6,
          sections: [
            { id: 'ch_02_main', sort_order: 0, content_file: 'chapters/ch_02.md', word_count: 6 },
          ],
        } as any,
      ],
    };
    saveProject(projectDir, doc);

    // 1. executeChapterRollback -> outline:changed + chapter:changed(ch_02)
    fixture.sentEvents = [];
    const rollbackRes = await executeChapterRollback({
      projectPath: projectDir,
      policy: 'rollback_latest_keep_episode',
    });
    expect(rollbackRes.ok).toBe(true);
    const rbPayloads = fixture.sentEvents.map((e) => e.payload);
    expect(rbPayloads).toContainEqual(
      expect.objectContaining({ type: 'outline:changed', projectPath: projectDir }),
    );
    expect(rbPayloads).toContainEqual(
      expect.objectContaining({
        type: 'chapter:changed',
        projectPath: projectDir,
        chapterId: 'ch_02',
      }),
    );

    // 2. restoreTrashEntry -> outline:changed + chapter:changed(ch_02)
    fixture.sentEvents = [];
    const restoreRes = await restoreTrashEntry({
      projectPath: projectDir,
      opId: rollbackRes.opId!,
    });
    expect(restoreRes.ok).toBe(true);
    const resPayloads = fixture.sentEvents.map((e) => e.payload);
    expect(resPayloads).toContainEqual(
      expect.objectContaining({ type: 'outline:changed', projectPath: projectDir }),
    );
    expect(resPayloads).toContainEqual(
      expect.objectContaining({
        type: 'chapter:changed',
        projectPath: projectDir,
        chapterId: 'ch_02',
      }),
    );

    // 3. executeSafeDelete(chapter) -> outline:changed + chapter:changed(ch_01)
    fixture.sentEvents = [];
    const delRes = await executeSafeDelete({
      projectPath: projectDir,
      target: { kind: 'chapter', id: 'ch_01' },
      chapterPolicy: 'preserve_gap_freeze',
      forceHardConflicts: true,
    });
    expect(delRes.ok).toBe(true);
    const delPayloads = fixture.sentEvents.map((e) => e.payload);
    expect(delPayloads).toContainEqual(
      expect.objectContaining({ type: 'outline:changed', projectPath: projectDir }),
    );
    expect(delPayloads).toContainEqual(
      expect.objectContaining({
        type: 'chapter:changed',
        projectPath: projectDir,
        chapterId: 'ch_01',
      }),
    );
  });
});
