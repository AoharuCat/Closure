import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SdkNwmActiveGenerationSummary } from '@closure/shared-contracts';
import { getHostPathsPort, resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { getDb } from '@closure/storage-engine/db';
import { getProject, getProjectById } from '@closure/storage-engine/db/projectRepository';
import {
  publishedVectorIntegrationOwner,
  type VectorIntegrationOwner,
} from '../db/vectorIntegration';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import './hostCallbacks';
import { SdkNwmApplication } from './application';
import {
  SdkNwmApplicationError,
  SdkNwmConfiguration,
} from '@closure/storage-engine/graphRag/configuration';
import { SdkNwmGenerations } from './generation';
import {
  listSdkNwmGenerations,
  reconcileOrphanSdkNwmStateOnStartup,
} from '@closure/storage-engine/graphRag/generationRepository';
import { captureSdkNwmProjectBasis, SDK_NWM_EXTRACTION_RECIPE_ID } from './nativeAuthorityBasis';
import { EmbeddedSqliteGraphRuntime as SdkNwmRuntime } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import { sdkNwmGraphsDbPath } from '@closure/storage-engine/graphRag/runtimeResources';
let installed: SdkNwmApplication | undefined;

/** Main-only accessor for native indexing/retrieval consumers. The returned
 * service does not confer an operation, model budget or source qualification. */
export function getSdkNwmApplication(): SdkNwmApplication {
  if (!installed) throw new SdkNwmApplicationError('runtime-not-started');
  return installed;
}

/**
 * The built-in embedded SQLite graph engine defaults to `enabled: true`.
 * Only an explicit v2 `{ schemaVersion: 2, enabled: false }` sidecar disables it;
 * absent files (`ENOENT`) and legacy v1 files are treated as enabled.
 */
export function isUnstartedSdkNwmDisabled(): boolean {
  if (installed) return false;
  const hostPaths = getHostPathsPort();
  if (!hostPaths) return true;
  try {
    const raw = fs.readFileSync(
      path.join(hostPaths.getUserDataDir(), 'sdk-nwm', 'settings.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as { schemaVersion?: unknown }).schemaVersion === 2 &&
      (parsed as { enabled?: unknown }).enabled === false
    );
  } catch {
    return false;
  }
}

function summarizeActiveGeneration(projectId: string): SdkNwmActiveGenerationSummary | null {
  if (isShowcaseSandboxTarget({ projectId })) return null;
  const activeRecords = listSdkNwmGenerations(getDb(), projectId).filter(
    (rec) => rec.state === 'active',
  );
  if (activeRecords.length === 0) return null;
  const latest = activeRecords[0]!;
  const { chunks, entities, relations } = latest.payload.projection;
  const dedupEntityKeys = new Set(entities.map((e) => `${e.kind.trim()}\u0000${e.name.trim()}`));
  const mentionPairs = new Set<string>();
  for (const e of entities) {
    const eKey = `${e.kind.trim()}\u0000${e.name.trim()}`;
    for (const cid of e.chunkIds) {
      mentionPairs.add(`${cid}\u0000${eKey}`);
    }
  }
  return {
    generationId: latest.id,
    scopeKey: latest.payload.scopeKey,
    viewKey: latest.payload.viewKey,
    counts: {
      chunks: chunks.length,
      entities: entities.length,
      relations: relations.length,
    },
    nodeCount: chunks.length + dedupEntityKeys.size,
    edgeCount: mentionPairs.size + relations.length,
  };
}

export function createProductionSdkNwmApplication(): SdkNwmApplication {
  if (installed) throw new Error('sdk-nwm/application-already-installed');
  try {
    const reconciled = reconcileOrphanSdkNwmStateOnStartup(getDb());
    if (reconciled.clearedLeases > 0 || reconciled.failedPendingGenerations > 0) {
      getLogger().info(
        reconciled,
        'SDK/NWM startup reconciled orphan read leases and pending generations',
      );
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'SDK/NWM startup reconciliation skipped',
    );
  }
  const userDataPath = resolveHostPathsPort().getUserDataDir();
  installed = new SdkNwmApplication({
    configuration: new SdkNwmConfiguration(path.join(userDataPath, 'sdk-nwm', 'settings.json')),
    graphsDbPath: sdkNwmGraphsDbPath(userDataPath),
    publishedEmbeddingOwner: publishedVectorIntegrationOwner,
    assertProject(projectId) {
      assertNotShowcaseSandboxWrite({ projectId });
      const record = getProjectById(projectId);
      if (!record || record.deletedAt || !record.path) {
        throw new SdkNwmApplicationError('project-not-found');
      }
      assertNotShowcaseSandboxWrite({ projectId, projectDir: record.path });
    },
    createRuntime: (options) => new SdkNwmRuntime(options),
    createGenerations: (options) => new SdkNwmGenerations({ ...options, db: getDb() }),
    readActiveGeneration: summarizeActiveGeneration,
    onProjectReady: (projectId) => {
      try {
        if (isShowcaseSandboxTarget({ projectId })) return;
        const record = getProjectById(projectId);
        if (!record?.path || record.deletedAt || record.identityBackfillPending) return;
        if (isShowcaseSandboxTarget({ projectId, projectDir: record.path })) return;
        scheduleSdkNwmColdStartIfAbsent({
          projectPath: record.path,
          projectId,
          reason: 'project-open:ready',
          application: installed,
        });
      } catch {
        // Non-blocking best-effort cold-start check.
      }
    },
    onStatusError: () => getLogger().warn('SDK/NWM status notification failed'),
  });
  return installed;
}

export interface SdkNwmBackgroundRefreshDiagnostic {
  projectPath: string;
  state: 'running' | 'succeeded' | 'failed';
  reason: string;
  errorCode?: string;
  errorMessage?: string;
  updatedAt: string;
}

export type SdkNwmBuildTrigger = (req: {
  projectId: string;
  projectPath: string;
  actionId: string;
  selection: { version: 1; hBoundary: 'whole-book-author-plan'; pov: 'author' };
  signal?: AbortSignal;
}) => Promise<unknown>;

interface PendingPostWriteSpec {
  resolvedPath: string;
  reason: string;
  signal?: AbortSignal;
  application: SdkNwmApplication;
  triggerBuild?: SdkNwmBuildTrigger;
  publishedEmbeddingOwner?: () => VectorIntegrationOwner | undefined;
}

interface ArmedDebounceEntry {
  timer: ReturnType<typeof setTimeout>;
  spec: PendingPostWriteSpec;
  detachSignal?: () => void;
}

const DEFAULT_POST_WRITE_REFRESH_DEBOUNCE_MS = 1_500;
const DEFAULT_DRAFT_POST_WRITE_REFRESH_DEBOUNCE_MS = 4_500;
const COLD_START_COOLDOWN_MS = 60_000;

let postWriteRefreshDebounceMsOverride: number | null = null;
const postWriteRefreshTimers = new Map<string, ArmedDebounceEntry>();
const postWriteRefreshInFlight = new Map<string, Promise<void>>();
const postWriteRefreshPending = new Set<string>();
const postWriteRefreshPendingSpecs = new Map<string, PendingPostWriteSpec>();
const postWriteRefreshControllers = new Map<string, AbortController>();
const backgroundRefreshDiagnostics = new Map<string, SdkNwmBackgroundRefreshDiagnostic>();
const coldStartLastAttempt = new Map<string, { atMs: number; recipeId: string }>();

export function isLocalFreeEmbeddingOwner(owner?: VectorIntegrationOwner): boolean {
  const resolved = owner ?? publishedVectorIntegrationOwner();
  const descriptor = resolved?.provider?.descriptor;
  if (!descriptor || typeof descriptor !== 'object') return false;
  const mode = (descriptor as { mode?: unknown }).mode;
  if (mode === 'local') return true;
  if (mode === undefined) {
    // Production `describeEmbeddingRecipe()` omits `mode` (typed as `mode?: 'local'`),
    // while `RemoteEmbeddingDescriptor` always sets `mode: 'remote'` plus endpoint fields.
    const rec = descriptor as Record<string, unknown>;
    return !('endpointIdentity' in rec) && !('protocol' in rec) && !('modelRef' in rec);
  }
  return false;
}

function resolveCurrentLocalFreeEmbeddingOwner(
  getOwner?: () => VectorIntegrationOwner | undefined,
): VectorIntegrationOwner | undefined {
  let owner: VectorIntegrationOwner | undefined;
  try {
    owner = (getOwner ?? publishedVectorIntegrationOwner)();
  } catch {
    return undefined;
  }
  if (!owner || !isLocalFreeEmbeddingOwner(owner)) return undefined;
  try {
    owner.assertCurrent();
  } catch {
    return undefined;
  }
  return owner;
}

function isSdkNwmGenerationCurrentForProject(
  projectId: string,
  projectPath: string,
  embeddingOwner: VectorIntegrationOwner,
): boolean {
  if (isShowcaseSandboxTarget({ projectId, projectDir: projectPath })) return true;
  let activeRecords: ReturnType<typeof listSdkNwmGenerations>;
  try {
    activeRecords = listSdkNwmGenerations(getDb(), projectId).filter(
      (rec) => rec.state === 'active' && rec.effect === 'built',
    );
  } catch {
    return false;
  }
  if (activeRecords.length === 0) return false;
  const currentEmbeddingRecipe = embeddingOwner.provider.descriptor.recipeId;
  let expectedBranchId: string | undefined;
  try {
    expectedBranchId = captureSdkNwmProjectBasis({
      projectId,
      projectPath,
      embeddingRecipeId: currentEmbeddingRecipe,
    }).branchId;
  } catch {
    expectedBranchId = undefined;
  }
  return activeRecords.some(
    (rec) =>
      rec.payload.recipes.embedding === currentEmbeddingRecipe &&
      rec.payload.recipes.extraction === SDK_NWM_EXTRACTION_RECIPE_ID &&
      (expectedBranchId === undefined || rec.payload.branchId === expectedBranchId),
  );
}

function extractSdkNwmRefreshErrorCode(err: unknown): string {
  if (err instanceof SdkNwmApplicationError) return err.code;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith('sdk-nwm/')) return msg.slice('sdk-nwm/'.length) || 'refresh-failed';
  if (/^[a-z0-9][a-z0-9_:-]{1,63}$/i.test(msg.trim())) return msg.trim();
  return 'refresh-failed';
}

function clearArmedDebounceEntry(key: string): void {
  const armed = postWriteRefreshTimers.get(key);
  if (!armed) return;
  clearTimeout(armed.timer);
  armed.detachSignal?.();
  postWriteRefreshTimers.delete(key);
}

/**
 * Cancel any pending debounced or queued SDK-NWM post-write refresh for a project
 * (invoked on `project:unwatch`, lifecycle teardown, and project close/switch).
 */
export function cancelSdkNwmPendingPostWriteRefresh(projectPath: string): void {
  const key = projectWriteKey(path.resolve(projectPath));
  clearArmedDebounceEntry(key);
  postWriteRefreshPending.delete(key);
  postWriteRefreshPendingSpecs.delete(key);
  const controller = postWriteRefreshControllers.get(key);
  if (controller) {
    postWriteRefreshControllers.delete(key);
    try {
      if (!controller.signal.aborted) {
        controller.abort(new Error('sdk-nwm/project-unwatched'));
      }
    } catch {
      // Best-effort abort cleanup.
    }
  }
}

/**
 * Cancel all pending debounced/queued SDK-NWM post-write refresh timers across projects
 * (invoked on `project:unwatch` and app quit to prevent timer/handle leaks).
 */
export function cancelAllSdkNwmPendingPostWriteRefreshes(): void {
  for (const key of [...postWriteRefreshTimers.keys()]) {
    clearArmedDebounceEntry(key);
  }
  postWriteRefreshPending.clear();
  postWriteRefreshPendingSpecs.clear();
  for (const [key, controller] of [...postWriteRefreshControllers.entries()]) {
    postWriteRefreshControllers.delete(key);
    try {
      if (!controller.signal.aborted) {
        controller.abort(new Error('sdk-nwm/all-refreshes-cancelled'));
      }
    } catch {
      // Best-effort abort cleanup.
    }
  }
}

export function hasPendingSdkNwmPostWriteRefresh(projectPath: string): boolean {
  const key = projectWriteKey(path.resolve(projectPath));
  return postWriteRefreshTimers.has(key) || postWriteRefreshPending.has(key);
}

export function getSdkNwmBackgroundRefreshDiagnostic(
  projectPath: string,
): SdkNwmBackgroundRefreshDiagnostic | undefined {
  const key = projectWriteKey(path.resolve(projectPath));
  const diag = backgroundRefreshDiagnostics.get(key);
  return diag ? { ...diag } : undefined;
}

export function _setSdkNwmPostWriteDebounceMsForTests(ms: number | null): void {
  postWriteRefreshDebounceMsOverride = ms;
}

export function _resetSdkNwmBackgroundRefreshStateForTests(): void {
  cancelAllSdkNwmPendingPostWriteRefreshes();
  postWriteRefreshInFlight.clear();
  backgroundRefreshDiagnostics.clear();
  coldStartLastAttempt.clear();
  postWriteRefreshDebounceMsOverride = null;
}

function projectHasChapterProse(projectPath: string, projectId?: string): boolean {
  try {
    const chaptersDir = path.join(projectPath, 'chapters');
    if (fs.existsSync(chaptersDir)) {
      const entries = fs.readdirSync(chaptersDir);
      for (const name of entries) {
        if (name.startsWith('.') || !name.toLowerCase().endsWith('.md')) continue;
        try {
          const stat = fs.lstatSync(path.join(chaptersDir, name));
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) return true;
        } catch {
          continue;
        }
      }
    }
  } catch {
    // Fall through to DB check.
  }
  if (projectId) {
    try {
      const row = getDb()
        .prepare(
          "SELECT 1 AS has_ch FROM closure_entry WHERE project_id = ? AND source_kind = 'chapter' LIMIT 1",
        )
        .get(projectId) as { has_ch?: number } | undefined;
      if (row?.has_ch === 1) return true;
    } catch {
      // Ignore DB unavailability in isolated test harnesses.
    }
  }
  return false;
}

/**
 * Cold-start / stale-catch-up non-blocking background SDK-NWM build scheduler when a project
 * already has chapter prose and its SDK-NWM index is absent or outdated (source/model/branch).
 * Strictly gated on local free embedding mode, non-00000 sandbox, re-entry, and 60s per-recipe cooldown.
 */
export function scheduleSdkNwmColdStartIfAbsent(input: {
  projectPath: string;
  projectId?: string;
  reason: string;
  signal?: AbortSignal;
  debounceMs?: number;
  application?: SdkNwmApplication;
  publishedEmbeddingOwner?: () => VectorIntegrationOwner | undefined;
  triggerBuild?: SdkNwmBuildTrigger;
  hasActiveGeneration?: (projectId: string) => boolean;
}): boolean {
  if (input.signal?.aborted) return false;
  const resolvedPath = path.resolve(input.projectPath);
  if (isShowcaseSandboxTarget({ projectId: input.projectId, projectDir: resolvedPath }))
    return false;
  const currentApp = input.application ?? installed;
  if (!currentApp) return false;
  let status: ReturnType<SdkNwmApplication['read']>;
  try {
    status = currentApp.read();
  } catch {
    return false;
  }
  if (status.enabled !== true || status.closing) return false;

  const localOwner = resolveCurrentLocalFreeEmbeddingOwner(input.publishedEmbeddingOwner);
  if (!localOwner) return false;

  const key = projectWriteKey(resolvedPath);
  if (postWriteRefreshInFlight.has(key) || postWriteRefreshTimers.has(key)) return false;

  const currentRecipeId = localOwner.provider.descriptor.recipeId;
  const now = Date.now();
  const lastAttempt = coldStartLastAttempt.get(key);
  if (
    lastAttempt !== undefined &&
    lastAttempt.recipeId === currentRecipeId &&
    now - lastAttempt.atMs < COLD_START_COOLDOWN_MS
  ) {
    return false;
  }

  let projectId = input.projectId;
  if (!projectId) {
    try {
      const project = getProject(resolvedPath);
      if (!project?.projectId || project.deletedAt || project.identityBackfillPending) return false;
      projectId = project.projectId;
    } catch {
      return false;
    }
  }
  if (isShowcaseSandboxTarget({ projectId, projectDir: resolvedPath })) return false;

  if (!projectHasChapterProse(resolvedPath, projectId)) return false;

  try {
    const alreadyCurrent = input.hasActiveGeneration
      ? input.hasActiveGeneration(projectId)
      : isSdkNwmGenerationCurrentForProject(projectId, resolvedPath, localOwner);
    if (alreadyCurrent) return false;
  } catch {
    // If generation lookup fails in a minimal harness, rely on caller's absent signal.
  }

  coldStartLastAttempt.set(key, { atMs: now, recipeId: currentRecipeId });
  scheduleBestEffortSdkNwmPostWriteRefresh({
    projectPath: resolvedPath,
    reason: input.reason,
    signal: input.signal,
    debounceMs: input.debounceMs ?? 0,
    application: currentApp,
    ...(input.publishedEmbeddingOwner
      ? { publishedEmbeddingOwner: input.publishedEmbeddingOwner }
      : {}),
    ...(input.triggerBuild ? { triggerBuild: input.triggerBuild } : {}),
  });
  return true;
}

function launchPostWriteRefreshLoop(key: string, initialSpec: PendingPostWriteSpec): void {
  let currentSpec = initialSpec;
  const runLoop = (async () => {
    do {
      const queuedSpec = postWriteRefreshPendingSpecs.get(key);
      if (queuedSpec) {
        currentSpec = queuedSpec;
        postWriteRefreshPendingSpecs.delete(key);
      }
      postWriteRefreshPending.delete(key);

      const {
        resolvedPath,
        reason,
        signal: callerSignal,
        application: currentApp,
        triggerBuild,
        publishedEmbeddingOwner,
      } = currentSpec;
      if (callerSignal?.aborted) break;
      let status: ReturnType<SdkNwmApplication['read']>;
      try {
        status = currentApp.read();
      } catch {
        break;
      }
      if (status.enabled !== true || status.closing) break;
      if (!resolveCurrentLocalFreeEmbeddingOwner(publishedEmbeddingOwner)) break;

      const iterationController = new AbortController();
      postWriteRefreshControllers.set(key, iterationController);
      const effectiveSignal = callerSignal
        ? AbortSignal.any([callerSignal, iterationController.signal])
        : iterationController.signal;

      backgroundRefreshDiagnostics.set(key, {
        projectPath: resolvedPath,
        state: 'running',
        reason,
        updatedAt: new Date().toISOString(),
      });
      try {
        const project = getProject(resolvedPath);
        if (!project?.projectId || project.deletedAt || project.identityBackfillPending) {
          backgroundRefreshDiagnostics.set(key, {
            projectPath: resolvedPath,
            state: 'failed',
            reason,
            errorCode: 'project-not-ready',
            updatedAt: new Date().toISOString(),
          });
          continue;
        }
        if (isShowcaseSandboxTarget({ projectId: project.projectId, projectDir: resolvedPath }))
          continue;
        await currentApp.ensureProjectReady(project.projectId);
        if (effectiveSignal.aborted) break;
        if (!resolveCurrentLocalFreeEmbeddingOwner(publishedEmbeddingOwner)) break;
        const projStatus = currentApp
          .read()
          .projects.find((p) => p.projectId === project.projectId);
        if (projStatus?.phase !== 'ready') {
          const errorCode = projStatus?.errorCode ?? 'project-not-ready';
          backgroundRefreshDiagnostics.set(key, {
            projectPath: resolvedPath,
            state: 'failed',
            reason,
            errorCode,
            updatedAt: new Date().toISOString(),
          });
          getLogger().warn(
            {
              projectPath: resolvedPath,
              reason,
              errorCode,
              phase: projStatus?.phase ?? 'unregistered',
            },
            'best-effort SDK NWM background refresh skipped: project not ready',
          );
          continue;
        }
        if (effectiveSignal.aborted) break;
        const trigger = triggerBuild ?? (await import('./nativeAuthority')).buildSdkNwmIndex;
        await trigger({
          projectId: project.projectId,
          projectPath: resolvedPath,
          actionId: `auto-post-write:${randomUUID()}`,
          selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
          signal: effectiveSignal,
        });
        backgroundRefreshDiagnostics.set(key, {
          projectPath: resolvedPath,
          state: 'succeeded',
          reason,
          updatedAt: new Date().toISOString(),
        });
      } catch (err) {
        if (effectiveSignal.aborted) break;
        const errorMessage = err instanceof Error ? err.message : String(err);
        const errorCode = extractSdkNwmRefreshErrorCode(err);
        backgroundRefreshDiagnostics.set(key, {
          projectPath: resolvedPath,
          state: 'failed',
          reason,
          errorCode,
          errorMessage,
          updatedAt: new Date().toISOString(),
        });
        getLogger().warn(
          { err: errorMessage, errorCode, projectPath: resolvedPath, reason },
          'best-effort SDK NWM background refresh failed',
        );
      } finally {
        if (postWriteRefreshControllers.get(key) === iterationController) {
          postWriteRefreshControllers.delete(key);
        }
      }
    } while (postWriteRefreshPending.has(key));
  })();

  postWriteRefreshInFlight.set(key, runLoop);
  const clearInFlight = () => {
    if (postWriteRefreshInFlight.get(key) === runLoop) postWriteRefreshInFlight.delete(key);
  };
  void runLoop.then(clearInFlight, clearInFlight);
}

export function scheduleBestEffortSdkNwmPostWriteRefresh(input: {
  projectPath: string;
  reason: string;
  priority?: 'draft' | 'finalized';
  signal?: AbortSignal;
  debounceMs?: number;
  application?: SdkNwmApplication;
  publishedEmbeddingOwner?: () => VectorIntegrationOwner | undefined;
  triggerBuild?: SdkNwmBuildTrigger;
}): void {
  if (input.signal?.aborted) return;
  const resolvedPath = path.resolve(input.projectPath);
  if (isShowcaseSandboxTarget({ projectDir: resolvedPath })) return;
  const currentApp = input.application ?? installed;
  if (!currentApp) return;
  let status: ReturnType<SdkNwmApplication['read']>;
  try {
    status = currentApp.read();
  } catch {
    return;
  }
  if (status.enabled !== true || status.closing) return;
  if (!resolveCurrentLocalFreeEmbeddingOwner(input.publishedEmbeddingOwner)) return;

  const key = projectWriteKey(resolvedPath);
  const spec: PendingPostWriteSpec = {
    resolvedPath,
    reason: input.reason,
    signal: input.signal,
    application: currentApp,
    ...(input.triggerBuild ? { triggerBuild: input.triggerBuild } : {}),
    ...(input.publishedEmbeddingOwner
      ? { publishedEmbeddingOwner: input.publishedEmbeddingOwner }
      : {}),
  };

  if (postWriteRefreshInFlight.has(key)) {
    clearArmedDebounceEntry(key);
    postWriteRefreshPending.add(key);
    postWriteRefreshPendingSpecs.set(key, spec);
    return;
  }

  const defaultWindowMs =
    input.priority === 'draft'
      ? DEFAULT_DRAFT_POST_WRITE_REFRESH_DEBOUNCE_MS
      : DEFAULT_POST_WRITE_REFRESH_DEBOUNCE_MS;
  const effectiveDebounceMs = Math.max(
    0,
    input.debounceMs ?? postWriteRefreshDebounceMsOverride ?? defaultWindowMs,
  );

  clearArmedDebounceEntry(key);

  if (effectiveDebounceMs === 0) {
    launchPostWriteRefreshLoop(key, spec);
    return;
  }

  const timer = setTimeout(() => {
    const armed = postWriteRefreshTimers.get(key);
    if (!armed || armed.timer !== timer) return;
    armed.detachSignal?.();
    postWriteRefreshTimers.delete(key);
    if (armed.spec.signal?.aborted) return;
    if (postWriteRefreshInFlight.has(key)) {
      postWriteRefreshPending.add(key);
      postWriteRefreshPendingSpecs.set(key, armed.spec);
      return;
    }
    launchPostWriteRefreshLoop(key, armed.spec);
  }, effectiveDebounceMs);
  (timer as { unref?: () => void }).unref?.();

  let detachSignal: (() => void) | undefined;
  if (input.signal) {
    const onAbort = () => {
      const armed = postWriteRefreshTimers.get(key);
      if (armed && armed.timer === timer) {
        clearArmedDebounceEntry(key);
      }
    };
    input.signal.addEventListener('abort', onAbort, { once: true });
    detachSignal = () => input.signal?.removeEventListener('abort', onAbort);
  }

  postWriteRefreshTimers.set(key, { timer, spec, detachSignal });
}

async function collectActiveWatchedProjectDirs(): Promise<string[]> {
  const dirs: string[] = [];
  try {
    const { getActiveProjectOpenSessionPaths } = await import('../ipc/projectOpenCoordinator');
    if (typeof getActiveProjectOpenSessionPaths === 'function') {
      dirs.push(...getActiveProjectOpenSessionPaths());
    }
  } catch {
    // Ignore in isolated harnesses.
  }
  try {
    const { BrowserWindow } = await import('electron');
    const { getSenderWatchedProjectDir } = await import('../ipc/projectIpc');
    if (
      typeof BrowserWindow?.getAllWindows === 'function' &&
      typeof getSenderWatchedProjectDir === 'function'
    ) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          const watched = getSenderWatchedProjectDir(win.webContents.id);
          if (watched) dirs.push(watched);
        }
      }
    }
  } catch {
    // Ignore in headless test environments without BrowserWindow.
  }
  return dirs;
}

/**
 * Invoked from `main/index.ts` when `embeddingSettings` transitions to `vectorAdmission: true`.
 * For every active non-`00000` watched project (under local free embedding mode only), runs
 * `ensureProjectReady` and triggers cold-start/stale SDK-NWM auto-build.
 */
export async function handleSdkNwmEmbeddingBecameAdmitted(input?: {
  application?: SdkNwmApplication;
  signal?: AbortSignal;
  projectDirs?: readonly string[];
  publishedEmbeddingOwner?: () => VectorIntegrationOwner | undefined;
  triggerBuild?: SdkNwmBuildTrigger;
  hasActiveGeneration?: (projectId: string) => boolean;
}): Promise<string[]> {
  if (input?.signal?.aborted) return [];
  const currentApp = input?.application ?? installed;
  if (!currentApp) return [];
  let status: ReturnType<SdkNwmApplication['read']>;
  try {
    status = currentApp.read();
  } catch {
    return [];
  }
  if (status.enabled !== true || status.closing) return [];
  if (!resolveCurrentLocalFreeEmbeddingOwner(input?.publishedEmbeddingOwner)) return [];

  const dirs = input?.projectDirs
    ? [...input.projectDirs]
    : await collectActiveWatchedProjectDirs();
  const dedupedDirs = new Map<string, string>();
  for (const dir of dirs) {
    if (!dir || typeof dir !== 'string') continue;
    const resolved = path.resolve(dir);
    const key = projectWriteKey(resolved);
    if (!dedupedDirs.has(key)) dedupedDirs.set(key, resolved);
  }

  const triggeredProjectIds: string[] = [];
  for (const [key, resolvedPath] of dedupedDirs.entries()) {
    if (input?.signal?.aborted) break;
    if (isShowcaseSandboxTarget({ projectDir: resolvedPath })) continue;
    let project: ReturnType<typeof getProject> | undefined;
    try {
      project = getProject(resolvedPath);
    } catch {
      continue;
    }
    if (!project?.projectId || project.deletedAt || project.identityBackfillPending) continue;
    if (isShowcaseSandboxTarget({ projectId: project.projectId, projectDir: resolvedPath }))
      continue;

    coldStartLastAttempt.delete(key);
    try {
      await currentApp.ensureProjectReady(project.projectId);
    } catch {
      continue;
    }
    if (input?.signal?.aborted) break;

    const scheduled = scheduleSdkNwmColdStartIfAbsent({
      projectPath: resolvedPath,
      projectId: project.projectId,
      reason: 'embedding-admitted:auto-build',
      application: currentApp,
      signal: input?.signal,
      debounceMs: 0,
      ...(input?.publishedEmbeddingOwner
        ? { publishedEmbeddingOwner: input.publishedEmbeddingOwner }
        : {}),
      ...(input?.triggerBuild ? { triggerBuild: input.triggerBuild } : {}),
      ...(input?.hasActiveGeneration ? { hasActiveGeneration: input.hasActiveGeneration } : {}),
    });
    if (scheduled || postWriteRefreshInFlight.has(key)) {
      triggeredProjectIds.push(project.projectId);
    }
  }
  return triggeredProjectIds;
}
