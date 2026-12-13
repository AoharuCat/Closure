import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, lstat, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  hasMacosSystemJunkSegment,
  type ProjectLifecycleResult,
  type RegisteredProject,
} from '@closure/shared-contracts';
import { readAtlasDocument, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { allowPath, assertSafePath, getProjectsRoot, isSafePath, revokePath } from './pathGuard';
import { withProjectLock } from '../fs/projectWriteLock';
import { unwatchProjectForPath } from '../fs/projectWatcher';
import { stopAssetCardsWatcherForPath } from '../db/assetCardsWatcher';
import { stopSettingMdWatcherForPath } from '../db/settingMdWatcher';
import { stopChapterChunkWatcherForPath } from '../db/chapterChunkWatcher';
import { stopProjectMaterialWatcherForPath } from '../db/materialWatcher';
import { getLogger } from '../logger';
import * as projectRepository from '../db/projectRepository';
import {
  archiveProject,
  ensureProject,
  getProject,
  purgeProject,
  renameProject as renameProjectRegistration,
  type ProjectRecord,
} from '../db/projectRepository';
import { loadVerifiedProjectDocument } from './projectIdentity';
import { notifyProjectQuarantined } from './toolNotify';
import { admitRegisteredProjectIdentity } from '../bootstrap/identityMigrationStartup';
import {
  cancelBgTasksForProject,
  closeProjectSessionDb,
  getBgTaskRegistry,
} from '@closure/desktop-agent';
import { closeDeepInquiryStoreForProject } from '../runtime/deepInquiry/sqliteStore';
import { closeDialogueHostsForProject } from '../runtime/piDurable/dialogueHostRegistry';
import { pendingClosurePiStorageOpen } from '../runtime/piDurable/storage';

const INVALID_PROJECT_NAME = /[<>:"/\\|?*]/;
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
export const COPY_EXCLUDED_PATHS: readonly string[] = [
  '.git',
  '.orison/sessions',
  '.orison/artifacts',
  '.orison/history',
  '.orison/runtime',
  '.orison/native',
  '.orison/inquiry',
  '.orison/trash',
  '.orison/quarantine',
  '.orison/lint',
  '.orison/snapshots',
  '.orison/browser-research',
  '.orison/research-media',
  '.orison/project.sqlite',
  '.orison/project.sqlite-wal',
  '.orison/project.sqlite-shm',
  '.orison/run-budget-plans.json',
  '.closure/sessions',
  '.closure/artifacts',
  '.closure/history',
  '.closure/runtime',
  '.closure/native',
  '.closure/inquiry',
  '.closure/trash',
  '.closure/quarantine',
  '.closure/lint',
  '.closure/chapter-swipes',
  '.closure/snapshots',
  '.closure/browser-research',
  '.closure/research-media',
  '.closure/project.sqlite',
  '.closure/project.sqlite-wal',
  '.closure/project.sqlite-shm',
  '.closure/hindsight.sqlite',
  '.closure/hindsight.sqlite-wal',
  '.closure/hindsight.sqlite-shm',
  '.closure/run-budget-plans.json',
  '.closure/tavern-binding.json',
  '.closure-identity-migration.json',
];

type TrashItem = (projectPath: string) => Promise<void>;

export type ProjectLifecycleTeardownMode = 'delete' | 'rename';
type ProjectLifecycleTeardownHook = (
  projectPath: string,
  mode: ProjectLifecycleTeardownMode,
) => Promise<void> | void;

function getLifecycleTeardownHooks(): Set<ProjectLifecycleTeardownHook> {
  const g = globalThis as Record<symbol, Set<ProjectLifecycleTeardownHook> | undefined>;
  return (g[Symbol.for('closure.projectLifecycleTeardownHooks')] ??= new Set());
}

export function registerProjectLifecycleTeardownHook(
  hook: ProjectLifecycleTeardownHook,
): () => void {
  const hooks = getLifecycleTeardownHooks();
  hooks.add(hook);
  return () => {
    hooks.delete(hook);
  };
}

/** Windows NTFS kernel handle release retry schedule (6 attempts, 910ms max delay). */
const HANDLE_RELEASE_RETRY_DELAYS_MS = [60, 100, 160, 240, 350] as const;
const HANDLE_DRAIN_BUDGET_MS = 1_500;
const BG_TASK_SETTLE_BUDGET_MS = 2_000;
const BG_TASK_INSIDE_LOCK_BUDGET_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedWait(promise: Promise<unknown> | void, budgetMs: number): Promise<void> {
  if (!promise) return;
  await Promise.race([
    Promise.resolve(promise).then(
      () => undefined,
      () => undefined,
    ),
    sleep(budgetMs),
  ]);
}

async function waitForBgTasksSettled(projectPath: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let runningCount = 0;
    try {
      runningCount = getBgTaskRegistry()
        .listByProject(projectPath)
        .filter((record) => record.status === 'running').length;
    } catch {
      return;
    }
    if (runningCount === 0 || Date.now() >= deadline) return;
    await sleep(50);
  }
}

async function closeDurableGatewayForProject(projectPath: string): Promise<void> {
  try {
    const { closeDurableStoreForProject } = await import('../runtime/durableGatewayFacade');
    closeDurableStoreForProject(projectPath);
  } catch {
    // Durable gateway may not be installed in isolated unit tests.
  }
}

export async function runLifecycleTeardownHooks(
  projectPath: string,
  mode: ProjectLifecycleTeardownMode,
): Promise<void> {
  for (const hook of [...getLifecycleTeardownHooks()]) {
    try {
      await withBoundedWait(hook(projectPath, mode), BG_TASK_SETTLE_BUDGET_MS);
    } catch (error) {
      getLogger().warn(
        { projectPath, mode, err: error },
        'project lifecycle teardown hook failed - continuing',
      );
    }
  }
}

/**
 * Releases all per-project OS handles (5 `fs.watch` directory watchers + in-flight
 * indexers + per-project SQLite databases: unified `.closure/project.sqlite`,
 * DeepInquiry `inquiry.sqlite`, PiDurable `pi-durable.sqlite`, and agent `sessions/index.db`).
 */
export async function releaseProjectHandles(
  projectPathInput: string,
  mode: ProjectLifecycleTeardownMode,
  options?: { insideLock?: boolean; registryId?: string },
): Promise<void> {
  const projectPath = path.resolve(projectPathInput);

  // 1. Stop all 5 recursive directory watchers immediately so Windows releases
  //    CreateFile(FILE_LIST_DIRECTORY) handles and no new debounced work starts.
  unwatchProjectForPath(projectPath);
  const watcherDrains = Promise.allSettled([
    stopAssetCardsWatcherForPath(projectPath),
    stopSettingMdWatcherForPath(projectPath),
    stopChapterChunkWatcherForPath(projectPath),
    stopProjectMaterialWatcherForPath(projectPath),
  ]);
  await withBoundedWait(watcherDrains, HANDLE_DRAIN_BUDGET_MS);

  // 2. On delete, abort and settle any background subagent runs targeting this project.
  if (mode === 'delete') {
    try {
      const cancelled = cancelBgTasksForProject(projectPath);
      if (cancelled > 0) {
        await waitForBgTasksSettled(
          projectPath,
          options?.insideLock ? BG_TASK_INSIDE_LOCK_BUDGET_MS : BG_TASK_SETTLE_BUDGET_MS,
        );
      }
    } catch {
      // ignore if bg task registry is unavailable
    }
  }

  // 3. Wait for any in-flight pi-durable SQLite opens before closing hosts.
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const dbPath = path.join(projectPath, wsDir, 'runtime', 'pi-durable.sqlite');
    await withBoundedWait(pendingClosurePiStorageOpen(dbPath), HANDLE_DRAIN_BUDGET_MS);
  }

  // 4. Cancel & drain DerivedIndexBus, then close all per-project SQLite connections (WAL/SHM handles lock directories on Windows).
  try {
    const { cancelAndDrainProject } = await import('../db/derivedIndexBus');
    await withBoundedWait(cancelAndDrainProject(projectPath), HANDLE_DRAIN_BUDGET_MS);
  } catch (error) {
    getLogger().warn({ projectPath, err: error }, 'failed to drain derived index bus for project');
  }
  try {
    const inquiryDrainBudget = options?.insideLock
      ? BG_TASK_INSIDE_LOCK_BUDGET_MS
      : HANDLE_DRAIN_BUDGET_MS;
    const [{ stopAndDrainAllInquiryRunsForProject }, { stopAndDrainAllReadingSessionsForProject }] =
      await Promise.all([
        import('../runtime/deepInquiry/inquiryGraphV20'),
        import('../runtime/deepInquiry/readingEngine'),
      ]);
    await withBoundedWait(
      Promise.allSettled([
        stopAndDrainAllInquiryRunsForProject(projectPath, inquiryDrainBudget),
        stopAndDrainAllReadingSessionsForProject(projectPath, inquiryDrainBudget),
      ]),
      inquiryDrainBudget,
    );
  } catch (error) {
    getLogger().warn(
      { projectPath, err: error },
      'failed to drain deep inquiry/reading work for project',
    );
  }
  try {
    const { closeProjectSqliteDatabase } = await import('../db/projectDatabase');
    closeProjectSqliteDatabase(projectPath);
  } catch (error) {
    getLogger().warn({ projectPath, err: error }, 'failed to close project sqlite database');
  }
  try {
    closeDeepInquiryStoreForProject(projectPath);
  } catch (error) {
    getLogger().warn({ projectPath, err: error }, 'failed to close deep inquiry store');
  }
  await withBoundedWait(closeDialogueHostsForProject(projectPath), BG_TASK_SETTLE_BUDGET_MS);
  try {
    const browserDrainBudget = options?.insideLock
      ? BG_TASK_INSIDE_LOCK_BUDGET_MS
      : BG_TASK_SETTLE_BUDGET_MS;
    const { stopProjectBrowserResearchSessions } = await import('../research/browser/runtime');
    await withBoundedWait(stopProjectBrowserResearchSessions(projectPath), browserDrainBudget);
  } catch (error) {
    getLogger().warn(
      { projectPath, err: error },
      'failed to stop browser research sessions for project',
    );
  }
  try {
    closeProjectSessionDb(projectPath);
  } catch (error) {
    getLogger().warn({ projectPath, err: error }, 'failed to close project session db');
  }
  if (mode === 'delete' || mode === 'rename') {
    await closeDurableGatewayForProject(projectPath);
  }
}

function isRetryableWindowsLockError(error: unknown): boolean {
  const code =
    typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string'
      ? (error as NodeJS.ErrnoException).code!.toUpperCase()
      : '';
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY')
    return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return (
    /\b(EBUSY|EPERM|EACCES|ENOTEMPTY)\b/i.test(message) ||
    /failed to move item to trash/i.test(message) ||
    /resource busy or locked|operation not permitted|permission denied|directory not empty|sharing violation|being used by another process|被占用/i.test(
      message,
    )
  );
}

async function runWithWindowsHandleRetry<T>(
  projectPath: string,
  teardown: () => Promise<void>,
  operation: () => Promise<T> | T,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt >= HANDLE_RELEASE_RETRY_DELAYS_MS.length ||
        !isRetryableWindowsLockError(error) ||
        !(await isDirectory(projectPath))
      ) {
        throw error;
      }
      await teardown();
      await sleep(HANDLE_RELEASE_RETRY_DELAYS_MS[attempt]!);
      await teardown();
    }
  }
}

/**
 * Rewrites `maps/atlas.json` inside a duplicated project so its workspace and
 * receipt `projectId` values match the newly registered `record.projectId`.
 * Corrupt / non-JSON files are logged and skipped so non-atlas project copies
 * are not blocked; valid atlas documents must rewrite atomically or fail loud.
 */
function rewriteDuplicatedAtlasProjectId(targetPath: string, newProjectId: string): void {
  const atlasPath = path.join(targetPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return;

  let raw: string;
  try {
    raw = readFileSync(atlasPath, 'utf-8');
  } catch (error) {
    getLogger().warn(
      { targetPath, atlasPath, err: error },
      'duplicateProject skipped unreadable maps/atlas.json',
    );
    return;
  }

  const parsed = readAtlasDocument(raw);
  if (parsed.status !== 'ok') {
    getLogger().warn(
      { targetPath, atlasPath, status: parsed.status },
      'duplicateProject skipped invalid or unsupported maps/atlas.json',
    );
    return;
  }

  const workspace = parsed.workspace;
  workspace.projectId = newProjectId;
  for (const stored of Object.values(workspace.receipts)) {
    if (
      stored &&
      typeof stored === 'object' &&
      stored.receipt &&
      typeof stored.receipt === 'object'
    ) {
      stored.receipt.projectId = newProjectId;
    }
  }
  const serialized = serializeAtlasDocument(workspace);
  atomicWriteFileSync(atlasPath, serialized, 'utf-8');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Rewrites `assets/studio/workbench.json` inside a duplicated project so its
 * dual work identity (`novelId` = `meta.id`, `registryId` = `record.projectId`)
 * and all embedded media / prepared-context references match the new copy.
 * Corrupt / non-JSON files are logged and skipped so non-studio copies are not blocked.
 */
function rewriteDuplicatedStudioIdentity(
  targetPath: string,
  newNovelId: string,
  newRegistryId: string,
): void {
  const studioPath = path.join(targetPath, 'assets', 'studio', 'workbench.json');
  if (!existsSync(studioPath)) return;

  let raw: string;
  try {
    raw = readFileSync(studioPath, 'utf-8');
  } catch (error) {
    getLogger().warn(
      { targetPath, studioPath, err: error },
      'duplicateProject skipped unreadable assets/studio/workbench.json',
    );
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    getLogger().warn(
      { targetPath, studioPath, err: error },
      'duplicateProject skipped invalid JSON in assets/studio/workbench.json',
    );
    return;
  }

  if (!isPlainRecord(parsed) || parsed.format !== 1 || !Array.isArray(parsed.media)) {
    getLogger().warn(
      { targetPath, studioPath },
      'duplicateProject skipped unsupported assets/studio/workbench.json',
    );
    return;
  }

  const previousNovelId = typeof parsed.novelId === 'string' ? parsed.novelId : undefined;
  parsed.novelId = newNovelId;
  parsed.registryId = newRegistryId;

  for (const item of parsed.media) {
    if (!isPlainRecord(item)) continue;
    item.novelId = newNovelId;
    item.registryId = newRegistryId;
    if (isPlainRecord(item.provenance) && isPlainRecord(item.provenance.context)) {
      item.provenance.context.novelId = newNovelId;
    }
  }

  if (isPlainRecord(parsed.context)) {
    parsed.context.novelId = newNovelId;
  }
  for (const mapKey of ['tabContexts', 'versionContexts'] as const) {
    const ctxMap = parsed[mapKey];
    if (!isPlainRecord(ctxMap)) continue;
    for (const ctx of Object.values(ctxMap)) {
      if (isPlainRecord(ctx)) {
        ctx.novelId = newNovelId;
      }
    }
  }

  if (previousNovelId && Array.isArray(parsed.uses)) {
    for (const use of parsed.uses) {
      if (
        isPlainRecord(use) &&
        isPlainRecord(use.target) &&
        use.target.kind === 'project-cover' &&
        use.target.subjectId === previousNovelId
      ) {
        use.target.subjectId = newNovelId;
      }
    }
  }

  atomicWriteFileSync(studioPath, JSON.stringify(parsed), 'utf-8');
}

/**
 * Rewrites `assets/images/visual-style-packs.json` inside a duplicated project so
 * project-scoped style packs bind to `newProjectId` instead of triggering
 * `VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN` on subsequent saves.
 */
function rewriteDuplicatedStylePacksIdentity(targetPath: string, newProjectId: string): void {
  const stylePacksPath = path.join(targetPath, 'assets', 'images', 'visual-style-packs.json');
  if (!existsSync(stylePacksPath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(stylePacksPath, 'utf-8'));
  } catch (error) {
    getLogger().warn(
      { targetPath, stylePacksPath, err: error },
      'duplicateProject skipped unreadable or invalid JSON in assets/images/visual-style-packs.json',
    );
    return;
  }
  if (!Array.isArray(parsed)) {
    getLogger().warn(
      { targetPath, stylePacksPath },
      'duplicateProject skipped unsupported assets/images/visual-style-packs.json',
    );
    return;
  }
  let mutated = false;
  for (const item of parsed) {
    if (!isPlainRecord(item)) continue;
    const hasProjectId = typeof item.projectId === 'string' && item.projectId.trim().length > 0;
    if ((item.scope === 'project' || hasProjectId) && item.projectId !== newProjectId) {
      item.projectId = newProjectId;
      mutated = true;
    }
  }
  if (mutated) atomicWriteFileSync(stylePacksPath, JSON.stringify(parsed, null, 2), 'utf-8');
}

export async function duplicateProject(
  sourcePathInput: string,
  nameInput: string,
): Promise<ProjectLifecycleResult> {
  const sourcePath = path.resolve(sourcePathInput);
  const name = normalizeProjectName(nameInput);
  if (!name) return { ok: false, error: 'invalid-name' };

  try {
    assertSafePath(sourcePath);
  } catch (error) {
    logLifecycleFailure('duplicate', sourcePath, 'path-guard', error);
    return { ok: false, error: 'operation-failed' };
  }

  if (!(await isDirectory(sourcePath))) return { ok: false, error: 'not-found' };
  let sourceRegistration: ProjectRecord | undefined;
  try {
    sourceRegistration = getProject(sourcePath);
  } catch (error) {
    logLifecycleFailure('duplicate', sourcePath, 'read-source-registration', error);
    return { ok: false, error: 'operation-failed' };
  }
  if (!sourceRegistration || sourceRegistration.deletedAt) return { ok: false, error: 'not-found' };
  const registration = sourceRegistration;

  const targetPath = path.join(path.dirname(sourcePath), name);
  let targetRegistration: ProjectRecord | undefined;
  try {
    targetRegistration = getProject(targetPath);
  } catch (error) {
    logLifecycleFailure('duplicate', sourcePath, 'read-target-registration', error, { targetPath });
    return { ok: false, error: 'operation-failed' };
  }
  if (path.resolve(targetPath) === sourcePath || existsSync(targetPath) || targetRegistration) {
    return { ok: false, error: 'name-exists' };
  }

  let registered = false;
  try {
    if (!existsSync(path.join(sourcePath, LEGACY_WORKSPACE_DIRECTORY_NAME))) {
      const preverified = await withProjectLock(sourcePath, () =>
        loadVerifiedProjectDocument(sourcePath, registration),
      );
      if (preverified.quarantined) notifyProjectQuarantined(sourcePath, preverified.quarantined);
      if (!preverified.document) {
        return { ok: false, error: 'not-found' };
      }
    }
    await admitRegisteredProjectIdentity(sourcePath);
    return await withProjectLock(sourcePath, async () => {
      const { createEmptyProjectDocument, loadProject, migrateLegacyProjectJson, saveProject } =
        await import('../sync');
      const sourceVerified = await loadVerifiedProjectDocument(sourcePath, registration);
      // quarantine-notify：生命周期操作前的加载判腐隔离也推通知（renderer 按工程去重）。
      if (sourceVerified.quarantined)
        notifyProjectQuarantined(sourcePath, sourceVerified.quarantined);
      if (!sourceVerified.document) {
        return { ok: false, error: 'not-found' };
      }

      await cp(sourcePath, targetPath, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: (source) => shouldCopyPath(sourcePath, source),
      });
      allowPath(targetPath);

      const document =
        migrateLegacyProjectJson(targetPath) ??
        loadProject(targetPath) ??
        createEmptyProjectDocument(name, registration.type);
      const next = structuredClone(document);
      const now = new Date().toISOString();
      const coverImage = remapProjectFile(document.meta.cover_image, sourcePath, targetPath);

      next.meta.id = randomUUID();
      next.meta.name = name;
      next.meta.created_at = now;
      next.meta.updated_at = now;
      next.meta.version = 0;
      if (coverImage) next.meta.cover_image = coverImage;
      else delete next.meta.cover_image;

      const record = ensureProject({
        name,
        type: next.meta.type,
        localFingerprint: targetPath,
        path: targetPath,
        coverImage,
        logline: next.meta.logline,
        genre: next.meta.genre,
        writingStyle: next.meta.writing_style,
      });
      registered = true;
      next.meta.project_id = record.projectId;
      saveProject(targetPath, next);
      rewriteDuplicatedAtlasProjectId(targetPath, record.projectId);
      rewriteDuplicatedStudioIdentity(targetPath, next.meta.id, record.projectId);
      rewriteDuplicatedStylePacksIdentity(targetPath, record.projectId);

      return { ok: true, project: toRegisteredProject(record) };
    });
  } catch (error) {
    if (!registered && (error as { code?: unknown } | undefined)?.code === 'foreign-identity') {
      return { ok: false, error: 'not-found' };
    }
    if (registered) {
      try {
        purgeProject(targetPath);
      } catch {
        try {
          archiveProject(targetPath);
        } catch {
          /* 最终仍会清理磁盘副本 */
        }
      }
    }
    await rm(targetPath, { recursive: true, force: true }).catch(() => undefined);
    revokePath(targetPath);
    logLifecycleFailure('duplicate', sourcePath, 'copy-or-register', error, { targetPath });
    return { ok: false, error: 'operation-failed' };
  }
}

export async function renameProject(
  projectPathInput: string,
  nameInput: string,
): Promise<ProjectLifecycleResult> {
  const projectPath = path.resolve(projectPathInput);
  const name = normalizeProjectName(nameInput);
  if (!name) return { ok: false, error: 'invalid-name' };

  try {
    assertSafePath(projectPath);
  } catch (error) {
    logLifecycleFailure('rename', projectPath, 'path-guard', error);
    return { ok: false, error: 'operation-failed' };
  }
  if (!(await isDirectory(projectPath))) return { ok: false, error: 'not-found' };
  let existing: ProjectRecord | undefined;
  try {
    existing = getProject(projectPath);
  } catch (error) {
    logLifecycleFailure('rename', projectPath, 'read-registration', error);
    return { ok: false, error: 'operation-failed' };
  }
  if (!existing || existing.deletedAt) return { ok: false, error: 'not-found' };
  const registration = existing;

  try {
    await runLifecycleTeardownHooks(projectPath, 'rename');
    await releaseProjectHandles(projectPath, 'rename', { registryId: registration.projectId });
    return await withProjectLock(projectPath, async () => {
      const { saveProject } = await import('../sync');
      const verified = await loadVerifiedProjectDocument(projectPath, registration);
      if (verified.quarantined) notifyProjectQuarantined(projectPath, verified.quarantined);
      if (!verified.document) {
        return { ok: false, error: 'not-found' };
      }
      const document = verified.document;
      const next = structuredClone(document);
      next.meta.name = name;
      next.meta.project_id = registration.projectId;
      next.meta.updated_at = new Date().toISOString();
      next.meta.version = (next.meta.version ?? 0) + 1;

      const teardownInsideLock = () =>
        releaseProjectHandles(projectPath, 'rename', {
          insideLock: true,
          registryId: registration.projectId,
        });
      await teardownInsideLock();
      await runWithWindowsHandleRetry(projectPath, teardownInsideLock, () => {
        saveProject(projectPath, next);
      });
      const record = renameProjectRegistration(projectPath, name);
      if (!record) {
        await runWithWindowsHandleRetry(projectPath, teardownInsideLock, () => {
          saveProject(projectPath, document);
        });
        throw new Error('Project registration not found');
      }
      return { ok: true, project: toRegisteredProject(record) };
    });
  } catch (error) {
    logLifecycleFailure('rename', projectPath, 'write-metadata', error);
    return { ok: false, error: 'operation-failed' };
  }
}

export async function deleteProject(
  projectPathInput: string,
  trashItem: TrashItem,
): Promise<ProjectLifecycleResult> {
  const projectPath = path.resolve(projectPathInput);
  try {
    assertSafePath(projectPath);
  } catch (error) {
    logLifecycleFailure('delete', projectPath, 'path-guard', error);
    return { ok: false, error: 'operation-failed' };
  }

  if (isProtectedProjectPath(projectPath)) {
    return { ok: false, error: 'protected-path' };
  }
  let existing: ProjectRecord | undefined;
  try {
    existing = getProject(projectPath);
  } catch (error) {
    logLifecycleFailure('delete', projectPath, 'read-registration', error);
    return { ok: false, error: 'operation-failed' };
  }
  if (!existing || existing.deletedAt) return { ok: false, error: 'not-found' };
  const registration = existing;

  try {
    await runLifecycleTeardownHooks(projectPath, 'delete');
    await releaseProjectHandles(projectPath, 'delete', { registryId: registration.projectId });
    return await withProjectLock(projectPath, async () => {
      if (await isDirectory(projectPath)) {
        const verified = await loadVerifiedProjectDocument(projectPath, registration);
        if (verified.quarantined) notifyProjectQuarantined(projectPath, verified.quarantined);
        if (!verified.document) {
          return { ok: false, error: 'not-found' };
        }
        const teardownInsideLock = () =>
          releaseProjectHandles(projectPath, 'delete', {
            insideLock: true,
            registryId: registration.projectId,
          });
        await teardownInsideLock();
        await runWithWindowsHandleRetry(projectPath, teardownInsideLock, () =>
          trashItem(projectPath),
        );
      }
      revokePath(projectPath);
      if (!archiveProject(projectPath)) throw new Error('Project registration archive failed');
      try {
        const { cancelProjectVectorWork } = await import('../db/vectorIntegration');
        cancelProjectVectorWork(registration.projectId, 'project-delete');
      } catch {
        // Vector integration may be unloaded in isolated lifecycle unit tests.
      }
      try {
        if (
          'purgeProjectDerivedRows' in projectRepository &&
          typeof projectRepository.purgeProjectDerivedRows === 'function'
        ) {
          projectRepository.purgeProjectDerivedRows(registration.projectId);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('purgeProjectDerivedRows')) {
          throw err;
        }
      }
      return { ok: true };
    });
  } catch (error) {
    logLifecycleFailure('delete', projectPath, 'trash-or-archive', error);
    return { ok: false, error: 'operation-failed' };
  }
}

function normalizeProjectName(value: string): string | null {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 120) return null;
  if (name === '.' || name === '..' || name.endsWith('.') || INVALID_PROJECT_NAME.test(name))
    return null;
  if ([...name].some((character) => character.charCodeAt(0) < 32)) return null;
  if (WINDOWS_DEVICE_NAME.test(name)) return null;
  return name;
}

async function shouldCopyPath(projectPath: string, source: string): Promise<boolean> {
  const relativeRaw = path.relative(projectPath, source).split(path.sep).join('/');
  if (hasMacosSystemJunkSegment(relativeRaw)) return false;
  const relative = relativeRaw.toLowerCase();
  if (relative.split('/')[0].startsWith('.closure-migration-')) return false;
  if (
    relative.startsWith('.closure/project.sqlite') ||
    relative.startsWith('.orison/project.sqlite')
  ) {
    return false;
  }
  if (
    COPY_EXCLUDED_PATHS.some(
      (excluded) => relative === excluded || relative.startsWith(`${excluded}/`),
    )
  ) {
    return false;
  }
  try {
    return !(await lstat(source)).isSymbolicLink();
  } catch {
    return false;
  }
}

function remapProjectFile(
  value: string | undefined,
  sourcePath: string,
  targetPath: string,
): string | undefined {
  if (!value || !path.isAbsolute(value) || !isSafePath(sourcePath, value)) return value;
  return path.join(targetPath, path.relative(sourcePath, value));
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function isProtectedProjectPath(projectPath: string): boolean {
  const resolved = path.resolve(projectPath);
  const projectsRoot = path.resolve(getProjectsRoot());
  const homeDir = path.resolve(os.homedir());
  return (
    resolved === path.parse(resolved).root ||
    isSafePath(resolved, projectsRoot) ||
    isSafePath(resolved, homeDir)
  );
}

function toRegisteredProject(record: ProjectRecord): RegisteredProject {
  return {
    projectId: record.projectId,
    name: record.name,
    type: record.type,
    path: record.path ?? record.localFingerprint,
    coverImage: record.coverImage,
    lastOpenedAt: record.lastOpenedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function logLifecycleFailure(
  action: 'duplicate' | 'rename' | 'delete',
  projectPath: string,
  phase: string,
  error: unknown,
  details: Record<string, unknown> = {},
): void {
  getLogger().warn(
    { action, projectPath, phase, ...details, err: error },
    'project lifecycle failed',
  );
}
