import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shell } from 'electron';
import { WORKSPACE_DIRECTORY_NAME, type SafeDeleteProjectInput } from '@closure/shared-contracts';
import { analyzeProjectDeleteImpact } from '@closure/shared-contracts/server';
import type { AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { driftLedgerPath, removeChapterFromDriftLedger } from '@closure/desktop-agent';
import {
  assertWritableSafePath,
  assertWithinProject,
  getProjectsRoot,
  getReadableStaticRoots,
  getRevealableRoots,
  getWritableProjectRoots,
  isSafePath,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getDb } from '@closure/storage-engine/db';
import {
  existsAsync,
  lstatOrNullAsync,
  removeIfExistsAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import {
  deleteSwipesForChapter,
  getExistingChapterSwipesRelativePath,
} from '@closure/storage-engine/fs/chapterSwipesStore';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import { loadProject } from '../../sync';
import {
  collectChapterLintArtifactRelPaths,
  collectRenumberFrontmatterRelPaths,
  snapshotChapterDerivedSqliteRows,
} from '../safeDeleteRestoreHelpers';
import { cleanChapterDerivedStateInProjectSqlite } from '../safeDeleteSqliteCleanup';
import { snapshotChapterAmendmentWorldRows } from '../safeDeleteTrashMetaHelpers';
import { collectSafeDeleteAdultScopeAsync, type SafeDeleteAdultScope } from './adultScopeGuard';
import { collectDeleteAnalysisSignalsAsync } from './analysisSignals';
import {
  backupFileIntoTrashAsync,
  removeBackedUpRelFilesAsync,
  rollbackAtlasStoryChangesOnDiskAsync,
  updateChapterFrontmatterOrderIfPresentAsync,
} from './atlasAndFrontmatterOps';
import { sanitizeDocForAllAgesDeleteScan } from './docAdultPartition';
import { cleanChapterDerivedStateInSqlite } from './sqliteDerivedCleanup';
import {
  readAtlasWorkspaceFromDiskAsync,
  readStudioStateRawAsync,
  resolveProjectIdentity,
  type ExecuteSafeDeleteInput,
  type ExecuteSafeDeleteResult,
  type ExtendedChapterDeletePolicy,
  type TrashBackedUpFile,
  type TrashBackedUpSqliteTableRows,
  type TrashProjectDirPort,
} from './typesAndSchemas';

async function resolveElectronTrashItemPort(): Promise<TrashProjectDirPort | null> {
  // Strictly wrap only module probing, never shell.trashItem(dir) execution (M-P0-01).
  if (typeof shell?.trashItem === 'function') {
    return (dir: string) => shell.trashItem(dir);
  }
  try {
    const electronMod = await import('electron');
    if (typeof electronMod?.shell?.trashItem === 'function') {
      return (dir: string) => electronMod.shell.trashItem(dir);
    }
  } catch {
    // Non-Electron test runner without mocked shell.trashItem.
  }
  return null;
}

/** Guard for explicitly confirmed (`permanentDeleteConfirmed: true`) permanent project deletion. */
export async function assertSafePermanentProjectDeleteDirAsync(
  dir: string,
  expectedProjectPath: string,
  projectId?: string,
): Promise<string> {
  const resolvedDir = path.resolve(dir);
  const expectedResolved = path.resolve(expectedProjectPath);
  if (normalizeProjectKey(resolvedDir) !== normalizeProjectKey(expectedResolved)) {
    throw new Error(`Refused permanent deletion of unexpected path: ${resolvedDir}`);
  }
  assertWritableSafePath(resolvedDir);
  assertNotShowcaseSandboxWrite({ projectPath: resolvedDir, projectId });

  const lst = await lstatOrNullAsync(resolvedDir);
  if (!lst) {
    throw new Error(`Refused permanent deletion of inaccessible path: ${resolvedDir}`);
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Refused permanent deletion of non-directory or symlink path: ${resolvedDir}`);
  }

  const normTarget = normalizeProjectKey(resolvedDir);
  const normFsRoot = normalizeProjectKey(path.parse(resolvedDir).root);
  const projectsRoot = path.resolve(getProjectsRoot());
  const homeDir = path.resolve(os.homedir());
  if (
    normTarget === normFsRoot ||
    isSafePath(resolvedDir, projectsRoot) ||
    isSafePath(resolvedDir, homeDir)
  ) {
    throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
  }

  const writableKeys = new Set(getWritableProjectRoots().map((root) => normalizeProjectKey(root)));
  for (const staticRoot of getReadableStaticRoots()) {
    const normStatic = normalizeProjectKey(staticRoot);
    if (normStatic === normTarget && !writableKeys.has(normTarget)) {
      throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
    }
  }

  const allRoots = new Set([
    ...getWritableProjectRoots(),
    ...getReadableStaticRoots(),
    ...getRevealableRoots(),
  ]);
  for (const root of allRoots) {
    const normRoot = normalizeProjectKey(root);
    if (normRoot === normTarget) continue;
    if (isSafePath(resolvedDir, root)) {
      throw new Error(`Refused permanent deletion of protected root path: ${resolvedDir}`);
    }
  }

  return resolvedDir;
}

export async function executeProjectDelete(input: {
  projectPath: string;
  opId: string;
  allowAdult: boolean;
  target: ExecuteSafeDeleteInput['target'];
  confirmUnlockLocked?: boolean;
  forceHardConflicts?: boolean;
  dryRun?: boolean;
  permanentDeleteConfirmed?: boolean;
  trashProjectDir?: TrashProjectDirPort;
}): Promise<ExecuteSafeDeleteResult> {
  const { projectPath, opId, allowAdult } = input;
  const doc = (loadProject(projectPath) as Record<string, any> | null) ?? {};
  const { projectId } = resolveProjectIdentity(projectPath, doc);
  const { workspace: atlas } = await readAtlasWorkspaceFromDiskAsync(projectPath, projectId);
  const adultScope = !allowAdult
    ? await collectSafeDeleteAdultScopeAsync(
        projectPath,
        projectId,
        doc,
        (await readStudioStateRawAsync(projectPath)).state,
      )
    : undefined;
  const scanDoc = adultScope ? sanitizeDocForAllAgesDeleteScan(doc, adultScope) : doc;
  const signals = await collectDeleteAnalysisSignalsAsync(
    projectPath,
    projectId,
    scanDoc,
    input.target,
    {
      confirmUnlockLocked: input.confirmUnlockLocked,
      adultScope,
    },
  );
  const report = analyzeProjectDeleteImpact(
    scanDoc as SafeDeleteProjectInput,
    atlas,
    input.target,
    signals,
  );
  if (input.dryRun) {
    return {
      ok: true,
      applied: false,
      dryRun: true,
      opId,
      report,
      removedRefs: [],
      updatedRefs: [],
      externalCleanupHints: [],
      sqliteCleanedRows: 0,
    };
  }
  if (!input.forceHardConflicts && report.blockedReason) {
    return {
      ok: false,
      applied: false,
      dryRun: false,
      opId,
      report,
      removedRefs: [],
      updatedRefs: [],
      externalCleanupHints: [],
      sqliteCleanedRows: 0,
      error: report.blockedReason,
    };
  }

  // M-P0-01 root fix: never silently fall back to physical rm -rf when trash fails.
  let deleteDirPort: TrashProjectDirPort;
  if (typeof input.trashProjectDir === 'function') {
    deleteDirPort = input.trashProjectDir;
  } else if (input.permanentDeleteConfirmed === true) {
    deleteDirPort = async (dir: string) => {
      const resolvedDir = await assertSafePermanentProjectDeleteDirAsync(
        dir,
        projectPath,
        projectId,
      );
      await fsPromises.rm(resolvedDir, { recursive: true, force: true });
    };
  } else {
    const electronTrashPort = await resolveElectronTrashItemPort();
    if (!electronTrashPort) {
      throw new Error(
        'safe-delete:trash-unavailable: 系统回收站不可用且未注入 trashProjectDir 端口，已中止删除以保护作品数据；如确需永久删除须显式二次确认 (permanentDeleteConfirmed: true)',
      );
    }
    deleteDirPort = electronTrashPort;
  }

  let deletePortFailure: unknown;
  const observedDeletePort: TrashProjectDirPort = async (dir: string) => {
    try {
      await deleteDirPort(dir);
    } catch (err) {
      deletePortFailure = err;
      throw err;
    }
  };

  const { deleteProject } = await import('../projectLifecycle');
  const lifecycleRes = await deleteProject(projectPath, observedDeletePort);
  if (!lifecycleRes.ok && deletePortFailure !== undefined) {
    const reason =
      deletePortFailure instanceof Error ? deletePortFailure.message : String(deletePortFailure);
    emitRuntimeIncident({
      projectPath,
      subsystem: 'safe-delete',
      category: 'storage',
      tier: 'B',
      recoverable: false,
      errorCode: 'safe-delete:trash-failed',
      title: '移入系统回收站失败',
      summary: `安全删除已中止以保护作品数据：${reason}`,
      errorMessage: reason,
    });
    throw new Error(
      `safe-delete:trash-failed: 移入系统回收站失败，已中止删除以保护作品数据：${reason}`,
      { cause: deletePortFailure },
    );
  }
  return {
    ok: lifecycleRes.ok,
    applied: lifecycleRes.ok,
    dryRun: false,
    opId,
    report,
    removedRefs: lifecycleRes.ok ? [`project.${input.target.id}`] : [],
    updatedRefs: [],
    externalCleanupHints: [],
    sqliteCleanedRows: 0,
    ...(lifecycleRes.ok ? {} : { error: lifecycleRes.error }),
  };
}

export interface ChapterDeleteBackupContext {
  chapterSectionRels: string[];
  chapterEpIds: string[];
  chapterLintRels: string[];
}

export async function backupChapterForDeleteAsync(input: {
  projectPath: string;
  projectId: string;
  doc: Record<string, any>;
  nextDoc: Record<string, any>;
  chapterId: string;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  adultScope?: SafeDeleteAdultScope;
  trashOpDir: string;
  backedUpFiles: TrashBackedUpFile[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
}): Promise<ChapterDeleteBackupContext> {
  const originalChapter = (input.doc.novel?.chapters ?? []).find(
    (c: any) => c.id === input.chapterId,
  );
  const chapterSectionRels: string[] =
    Array.isArray(originalChapter?.sections) && originalChapter.sections.length > 0
      ? originalChapter.sections.map((s: any) =>
          String(s.content_file ?? s.contentFile ?? `chapters/${input.chapterId}.md`),
        )
      : [`chapters/${input.chapterId}.md`];
  const chapterEpIds: string[] =
    Array.isArray(originalChapter?.episodeRefs) && originalChapter.episodeRefs.length > 0
      ? originalChapter.episodeRefs
      : [];
  for (const rel of chapterSectionRels) {
    await backupFileIntoTrashAsync(input.projectPath, input.trashOpDir, rel, input.backedUpFiles);
  }
  const chapterLintRels = collectChapterLintArtifactRelPaths(input.projectPath, input.chapterId);
  for (const rel of chapterLintRels) {
    await backupFileIntoTrashAsync(input.projectPath, input.trashOpDir, rel, input.backedUpFiles);
  }
  const driftRel = `${WORKSPACE_DIRECTORY_NAME}/lint/drift-ledger.json`;
  if (await existsAsync(driftLedgerPath(input.projectPath))) {
    await backupFileIntoTrashAsync(
      input.projectPath,
      input.trashOpDir,
      driftRel,
      input.backedUpFiles,
    );
  }
  const swipesRel = getExistingChapterSwipesRelativePath(input.projectPath, input.chapterId);
  if (swipesRel) {
    await backupFileIntoTrashAsync(
      input.projectPath,
      input.trashOpDir,
      swipesRel,
      input.backedUpFiles,
    );
  }
  if (
    (input.chapterPolicy === 'renumber_shift' ||
      input.chapterPolicy === 'intermediate_remove_shift_numbering') &&
    Array.isArray(input.nextDoc.novel?.chapters)
  ) {
    const renumberChapters = input.adultScope
      ? input.nextDoc.novel.chapters.filter(
          (ch: any) => !input.adultScope!.adultChapterIds.has(String(ch?.id)),
        )
      : input.nextDoc.novel.chapters;
    for (const rel of collectRenumberFrontmatterRelPaths(input.projectPath, renumberChapters)) {
      await backupFileIntoTrashAsync(input.projectPath, input.trashOpDir, rel, input.backedUpFiles);
    }
  }
  if (input.projectId) {
    snapshotChapterDerivedSqliteRows(
      getDb(),
      input.projectId,
      input.chapterId,
      chapterEpIds,
      input.backedUpSqliteRows,
    );
    snapshotChapterAmendmentWorldRows(
      getDb(),
      input.projectId,
      input.chapterId,
      chapterEpIds,
      input.backedUpSqliteRows,
    );
  }
  return { chapterSectionRels, chapterEpIds, chapterLintRels };
}

export async function executeChapterDeleteMutationsAsync(input: {
  projectPath: string;
  projectId: string;
  opId: string;
  chapterId: string;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  nextDoc: Record<string, any>;
  atlas: AtlasWorkspace | null;
  adultScope?: SafeDeleteAdultScope;
  trashOpDir: string;
  backedUpFiles: TrashBackedUpFile[];
  backupCtx: ChapterDeleteBackupContext;
  removedRefs: string[];
  updatedRefs: string[];
}): Promise<number> {
  for (const rel of input.backupCtx.chapterSectionRels) {
    const absFile = path.join(input.projectPath, rel);
    assertWithinProject(input.projectPath, absFile);
    await removeIfExistsAsync(absFile);
  }
  await removeBackedUpRelFilesAsync(input.projectPath, input.backupCtx.chapterLintRels);
  try {
    if (await existsAsync(driftLedgerPath(input.projectPath))) {
      registerSelfWrite(driftLedgerPath(input.projectPath));
    }
    removeChapterFromDriftLedger(input.projectPath, input.chapterId);
    deleteSwipesForChapter(input.projectPath, input.chapterId);
  } catch {
    /* Best-effort drift-ledger & swipes cleanup */
  }
  const chSql = cleanChapterDerivedStateInSqlite({
    projectId: input.projectId,
    chapterId: input.chapterId,
    episodeIds: input.backupCtx.chapterEpIds,
    backedUpSqliteRows: [],
  });
  const sqliteCleanedRows =
    chSql.removedChunkAndSummaryEntries +
    chSql.removedChapterSummaries +
    chSql.removedWorldPatches +
    chSql.removedWorldSlices +
    chSql.removedWorldGenerations +
    chSql.rolledBackCustomDeltas +
    chSql.removedMentions +
    chSql.removedFeedbackRows +
    cleanChapterDerivedStateInProjectSqlite(
      input.projectPath,
      input.chapterId,
      input.backupCtx.chapterSectionRels,
    );

  if (
    (input.chapterPolicy === 'renumber_shift' ||
      input.chapterPolicy === 'intermediate_remove_shift_numbering') &&
    Array.isArray(input.nextDoc.novel?.chapters)
  ) {
    for (const ch of input.nextDoc.novel.chapters) {
      if (input.adultScope && input.adultScope.adultChapterIds.has(String(ch?.id))) continue;
      await updateChapterFrontmatterOrderIfPresentAsync(
        input.projectPath,
        ch,
        input.trashOpDir,
        input.backedUpFiles,
      );
    }
  }

  if (input.projectId && input.atlas) {
    const chapterRollbackTargets = new Set<string>([
      input.chapterId,
      ...input.backupCtx.chapterEpIds,
    ]);
    await rollbackAtlasStoryChangesOnDiskAsync({
      projectPath: input.projectPath,
      projectId: input.projectId,
      opId: input.opId,
      targetIds: chapterRollbackTargets,
      chapterId: input.chapterId,
      removedRefs: input.removedRefs,
      updatedRefs: input.updatedRefs,
    });
  }
  return sqliteCleanedRows;
}
