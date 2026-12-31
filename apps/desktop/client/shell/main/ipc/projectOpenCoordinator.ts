import { BrowserWindow } from 'electron';
import path from 'node:path';
import {
  PROJECT_HYDRATION_PROGRESS_CHANNEL,
  type ProjectHydrationProgressEvent,
  type ProjectHydrationProgressPhase,
} from '@closure/shared-contracts';
import {
  isProjectLockHeld,
  projectWriteKey,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { reconcileProjectSourcesAsync } from '../fs/sourceObserver';
import { cancelPendingAssetCardsRetries, reindexAssetCards } from '../db/assetCardsIndexer';
import { reindexAllSettingMd } from '../db/settingMdIndexer';
import { rebuildChapterChunks } from '../db/chapterChunkIndexer';
import { backfillProjectMaterials } from '../db/materialIndexer';
import {
  cancelProjectVectorWork,
  runWithoutVectorColdStartWait,
  vectorIntegrationAvailable,
} from '../db/vectorIntegration';
import { isEmbeddingSweepInflight } from '@closure/storage-engine/db/embeddingSweepGate';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  getProject,
} from '@closure/storage-engine/db/projectRepository';
import { migrateLegacyResearchV1ToInquiry } from '@closure/storage-engine/db/researchV1ToInquiryMigration';
import { consolidateProjectDerivedDbsToWorkspaceSqlite } from '@closure/storage-engine/db/workspaceSqliteConsolidation';
import { migrateProjectToCanonShards } from '@closure/storage-engine/sync/projectShardMigration';
import { DeepInquirySqliteStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import * as sdkNwmProduction from '../graphRag/applicationProduction';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';

export const HYDRATION_PROGRESS_THROTTLE_MS = 200;
const DEFAULT_STAGE2B_DELAY_MS = 250;
const CRITICAL_HYDRATION_WINDOW_MS = 3_000;

export interface ProjectOpenSession {
  readonly key: string;
  readonly projectPath: string;
  readonly resolvedPath: string;
  readonly projectId: string;
  readonly epoch: number;
  readonly startedAt: number;
  readonly controller: AbortController;
  phase: ProjectHydrationProgressPhase;
  completedAt: number | null;
  stage2Timer: ReturnType<typeof setTimeout> | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  lastBroadcastAt: number;
  lastBroadcastPhase: ProjectHydrationProgressPhase | null;
  pendingProgress: ProjectHydrationProgressEvent | null;
  stage2Promise: Promise<void> | null;
}

export interface BeginProjectOpenOptions {
  stage2DelayMs?: number;
}

let globalOpenEpoch = 0;
const sessions = new Map<string, ProjectOpenSession>();
const progressListeners = new Set<(evt: ProjectHydrationProgressEvent) => void>();

function isAbortLikeError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || /abort|cancelled|canceled/i.test(err.message))
  );
}

function clearSessionTimers(session: ProjectOpenSession): void {
  if (session.stage2Timer !== null) clearTimeout(session.stage2Timer);
  if (session.throttleTimer !== null) clearTimeout(session.throttleTimer);
  session.stage2Timer = session.throttleTimer = session.pendingProgress = null;
}

function broadcastHydrationEvent(evt: ProjectHydrationProgressEvent): void {
  for (const listener of progressListeners) {
    try {
      listener(evt);
    } catch {
      /* listener errors never interrupt hydration */
    }
  }
  try {
    if (typeof BrowserWindow?.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(PROJECT_HYDRATION_PROGRESS_CHANNEL, evt);
        }
      }
    }
  } catch {
    /* headless test environments ignore broadcast */
  }
}

function emitSessionProgress(
  session: ProjectOpenSession,
  phase: ProjectHydrationProgressPhase,
  current?: number,
  total?: number,
  forceImmediate = false,
): void {
  if (session.controller.signal.aborted || sessions.get(session.key) !== session) return;
  session.phase = phase;
  const evt: ProjectHydrationProgressEvent = {
    projectPath: session.projectPath,
    epoch: session.epoch,
    phase,
    ...(current !== undefined ? { current } : {}),
    ...(total !== undefined ? { total } : {}),
  };

  const now = Date.now();
  const phaseChanged = session.lastBroadcastPhase !== phase;
  const isTerminalOrBoundary = phase === 'shell' || phase === 'chapters' || phase === 'ready';
  const elapsed = now - session.lastBroadcastAt;

  if (
    forceImmediate ||
    phaseChanged ||
    isTerminalOrBoundary ||
    elapsed >= HYDRATION_PROGRESS_THROTTLE_MS
  ) {
    if (session.throttleTimer !== null) {
      clearTimeout(session.throttleTimer);
      session.throttleTimer = null;
    }
    session.pendingProgress = null;
    session.lastBroadcastAt = now;
    session.lastBroadcastPhase = phase;
    broadcastHydrationEvent(evt);
    return;
  }

  session.pendingProgress = evt;
  if (session.throttleTimer === null) {
    const remaining = Math.max(1, HYDRATION_PROGRESS_THROTTLE_MS - elapsed);
    const timer = setTimeout(() => {
      session.throttleTimer = null;
      if (session.controller.signal.aborted || sessions.get(session.key) !== session) return;
      const pending = session.pendingProgress;
      session.pendingProgress = null;
      if (pending) {
        session.lastBroadcastAt = Date.now();
        session.lastBroadcastPhase = pending.phase;
        broadcastHydrationEvent(pending);
      }
    }, remaining);
    (timer as { unref?: () => void }).unref?.();
    session.throttleTimer = timer;
  }
}

async function runStage2Background(session: ProjectOpenSession): Promise<void> {
  const { signal } = session.controller;
  const isCurrent = () => !signal.aborted && sessions.get(session.key) === session;
  if (!isCurrent()) return;

  const logger = getLogger();
  const warnErr = (err: unknown, message: string) =>
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectDir: session.projectPath },
      message,
    );
  const runStep = async (work: () => Promise<unknown>, failMessage: string): Promise<boolean> => {
    try {
      await work();
    } catch (err) {
      if (!isCurrent() || isAbortLikeError(err, signal)) return false;
      warnErr(err, failMessage);
    }
    return isCurrent();
  };
  try {
    let resolvedProjectId = session.projectId;
    if (!resolvedProjectId) {
      try {
        resolvedProjectId = getProject(session.resolvedPath)?.projectId || '';
      } catch (err) {
        if (!isCurrent() || isAbortLikeError(err, signal)) return;
        warnErr(err, 'open-project async resolve projectId failed - continuing');
        resolvedProjectId = '';
      }
    }
    if (!isCurrent()) return;
    if (resolvedProjectId === SHOWCASE_SANDBOX_PROJECT_ID) {
      session.completedAt = Date.now();
      emitSessionProgress(session, 'ready', undefined, undefined, true);
      return;
    }

    // Stage 2B.0 & 2B.1: Convert-once canon shards & workspace.sqlite consolidation (never on `00000` sandbox).
    if (
      !isShowcaseSandboxTarget({ projectId: resolvedProjectId, projectDir: session.resolvedPath })
    ) {
      const lockFn = <T>(dir: string, fn: () => Promise<T> | T) =>
        isProjectLockHeld(dir) ? Promise.resolve(fn()) : withProjectLock(dir, fn);
      const shardOk = await runStep(
        () =>
          migrateProjectToCanonShards(session.resolvedPath, {
            projectId: resolvedProjectId || undefined,
            runWithProjectLock: lockFn,
          }),
        'canon-shard convert-once migration failed - continuing',
      );
      if (!shardOk) return;
      const wsOk = await runStep(
        () =>
          consolidateProjectDerivedDbsToWorkspaceSqlite(session.resolvedPath, {
            projectId: resolvedProjectId || undefined,
            runWithProjectLock: lockFn,
            retireLegacyAfterVerify: true,
          }),
        'workspace-sqlite consolidation failed - continuing',
      );
      if (!wsOk) return;
    }

    // Stage 2B.2: Yielding source reconciliation (merged single SQLite transaction).
    emitSessionProgress(session, 'sources', undefined, undefined, true);
    try {
      const summary = await reconcileProjectSourcesAsync(session.resolvedPath, { signal });
      if (!isCurrent()) return;
      if ('error' in summary) {
        logger.warn(
          { projectDir: session.projectPath, error: summary.error, message: summary.message },
          'open-project async source reconcile failed - continuing (next reopen converges)',
        );
      } else if (summary.failures.length > 0) {
        logger.warn(
          { projectDir: session.projectPath, failures: summary.failures },
          'open-project async source reconcile had per-source failures - continuing',
        );
      }
    } catch (err) {
      if (!isCurrent() || isAbortLikeError(err, signal)) return;
      warnErr(err, 'open-project async source reconcile threw unexpectedly - continuing');
    }

    if (!isCurrent()) return;

    // Stage 2B.2: Serialized, yielding derived-index backfill.
    const chapterProjectId =
      resolvedProjectId ||
      (() => {
        try {
          return getProject(session.resolvedPath)?.projectId ?? '';
        } catch {
          return '';
        }
      })();
    const runDerivedBackfill = async () => {
      emitSessionProgress(session, 'indexing', undefined, undefined, true);
      try {
        const { reindexed } = await reindexAssetCards(session.resolvedPath, { signal });
        if (!isCurrent()) return;
        if (reindexed > 0) {
          notifyUI({
            type: 'closure:indexed',
            kind: 'asset_cards',
            projectPath: session.projectPath,
            count: reindexed,
            status: 'success',
          });
        }
      } catch (err) {
        if (!isCurrent() || isAbortLikeError(err, signal)) return;
        warnErr(err, 'asset_cards open-project backfill failed — continuing');
        notifyUI({
          type: 'closure:indexed',
          kind: 'asset_cards',
          projectPath: session.projectPath,
          count: 0,
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      if (!isCurrent()) return;
      if (
        !(await runStep(
          () => reindexAllSettingMd(session.resolvedPath, { signal }),
          'setting_md open-project backfill failed - continuing',
        ))
      )
        return;
      if (
        chapterProjectId &&
        !(await runStep(
          () =>
            rebuildChapterChunks(chapterProjectId, session.resolvedPath, {
              signal,
              onProgress: (current, total) =>
                emitSessionProgress(session, 'indexing', current, total, false),
            }),
          'chapter chunk open-project backfill failed - continuing',
        ))
      )
        return;
      await runStep(
        () => backfillProjectMaterials(session.resolvedPath, { signal }),
        'material open-project backfill failed - continuing',
      );
    };
    const sweepInflight = isEmbeddingSweepInflight();
    await (sweepInflight || !vectorIntegrationAvailable()
      ? runWithoutVectorColdStartWait(runDerivedBackfill, { skipVectorEmbed: sweepInflight })
      : runDerivedBackfill());
    if (!isCurrent()) return;

    // (c.5) Non-blocking SDK-NWM cold-start / stale catch-up auto-build & convert-once V1 researchActivity archival (excludes 00000).
    if (
      chapterProjectId &&
      chapterProjectId !== SHOWCASE_SANDBOX_PROJECT_ID &&
      !isShowcaseSandboxTarget({ projectId: chapterProjectId, projectDir: session.resolvedPath })
    ) {
      if (
        !(await runStep(
          () =>
            migrateLegacyResearchV1ToInquiry(session.resolvedPath, {
              projectId: chapterProjectId,
              runWithProjectLock: (dir, fn) =>
                isProjectLockHeld(dir) ? Promise.resolve(fn()) : withProjectLock(dir, fn),
              initializeInquirySchema: (dir) => {
                new DeepInquirySqliteStore(dir, { reconcileOrphansOnOpen: false }).close();
              },
            }),
          'legacy research-v1 convert-once migration failed - continuing',
        ))
      )
        return;
      try {
        sdkNwmProduction.scheduleSdkNwmColdStartIfAbsent?.({
          projectPath: session.resolvedPath,
          projectId: chapterProjectId,
          reason: 'project-open:stage2b',
          signal,
          debounceMs: 0,
        });
      } catch {
        // Non-blocking best-effort SDK-NWM cold-start trigger.
      }
    }

    if (!isCurrent()) return;
    session.completedAt = Date.now();
    emitSessionProgress(session, 'ready', undefined, undefined, true);
  } catch (err) {
    if (!isCurrent() || isAbortLikeError(err, signal)) return;
    warnErr(err, 'open-project Stage 2B background runner aborted unexpectedly');
  } finally {
    if (isCurrent() && session.phase !== 'ready') {
      session.completedAt ??= Date.now();
      emitSessionProgress(session, 'ready', undefined, undefined, true);
    }
  }
}

function runBestEffort(fn: () => void): void {
  try {
    fn();
  } catch {
    /* best-effort cleanup */
  }
}

function abortAndRemoveSession(session: ProjectOpenSession, reason: string): void {
  clearSessionTimers(session);
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  runBestEffort(() => {
    if (!session.controller.signal.aborted) session.controller.abort(new Error(reason));
  });
  if (session.projectId) runBestEffort(() => cancelProjectVectorWork(session.projectId, reason));
  runBestEffort(() => sdkNwmProduction.cancelSdkNwmPendingPostWriteRefresh?.(session.resolvedPath));
  runBestEffort(() => {
    if (typeof cancelPendingAssetCardsRetries === 'function') {
      cancelPendingAssetCardsRetries(session.resolvedPath);
    }
  });
}

/**
 * Start a new two-stage project open session, aborting any previous project's
 * in-flight Stage 2B background work and ONNX embedding queue.
 */
export function beginProjectOpenSession(
  projectPath: string,
  projectId: string,
  options?: BeginProjectOpenOptions,
): ProjectOpenSession {
  const resolvedPath = path.resolve(projectPath);
  const key = projectWriteKey(resolvedPath);

  for (const [, existing] of [...sessions.entries()]) {
    abortAndRemoveSession(existing, existing.key === key ? 'project-reopened' : 'project-switched');
  }

  const epoch = ++globalOpenEpoch;
  const session: ProjectOpenSession = {
    key,
    projectPath,
    resolvedPath,
    projectId,
    epoch,
    startedAt: Date.now(),
    controller: new AbortController(),
    phase: 'shell',
    completedAt: null,
    stage2Timer: null,
    throttleTimer: null,
    lastBroadcastAt: 0,
    lastBroadcastPhase: null,
    pendingProgress: null,
    stage2Promise: null,
  };
  sessions.set(key, session);
  emitSessionProgress(session, 'shell', undefined, undefined, true);

  const delayMs = options?.stage2DelayMs ?? DEFAULT_STAGE2B_DELAY_MS;
  const timer = setTimeout(() => {
    session.stage2Timer = null;
    if (session.controller.signal.aborted || sessions.get(key) !== session) return;
    session.stage2Promise = runStage2Background(session).catch(() => {
      // Guard against any unexpected escape.
    });
  }, delayMs);
  (timer as { unref?: () => void }).unref?.();
  session.stage2Timer = timer;

  return session;
}

/**
 * Used by legacy `project:watch` callers: reuse an active open session if `project:open-shell`
 * already started one for this project, otherwise start a new background session.
 */
export function ensureProjectWatchSession(
  projectPath: string,
  projectId: string,
  options?: BeginProjectOpenOptions,
): ProjectOpenSession {
  const existing = sessions.get(projectWriteKey(path.resolve(projectPath)));
  return existing && !existing.controller.signal.aborted
    ? existing
    : beginProjectOpenSession(projectPath, projectId, options);
}

export function getCurrentProjectOpenSession(projectPath: string): ProjectOpenSession | undefined {
  return sessions.get(projectWriteKey(path.resolve(projectPath)));
}

export function getCurrentProjectOpenEpoch(projectPath: string): number | undefined {
  return getCurrentProjectOpenSession(projectPath)?.epoch;
}

export function markProjectChaptersReconciled(
  projectPath: string,
  epoch: number,
  chapterCount: number,
): void {
  const session = getCurrentProjectOpenSession(projectPath);
  if (!session || session.controller.signal.aborted || session.epoch !== epoch) return;
  if (session.phase === 'shell' || session.phase === 'chapters') {
    emitSessionProgress(session, 'chapters', chapterCount, chapterCount, true);
  }
}

export function getActiveProjectOpenSessionPaths(): string[] {
  return [...sessions.values()]
    .filter((session) => !session.controller.signal.aborted)
    .map((session) => session.resolvedPath);
}

export function cancelProjectOpenSession(projectPath: string, reason = 'project-closed'): void {
  const resolved = path.resolve(projectPath);
  runBestEffort(() => sdkNwmProduction.cancelSdkNwmPendingPostWriteRefresh?.(resolved));
  const key = projectWriteKey(resolved);
  const session = sessions.get(key);
  if (!session) {
    runBestEffort(() => {
      const resolvedId = getProject(resolved)?.projectId;
      if (resolvedId) cancelProjectVectorWork(resolvedId, reason);
    });
    return;
  }
  abortAndRemoveSession(session, reason);
}

export function cancelAllProjectOpenSessions(reason = 'all-projects-closed'): void {
  runBestEffort(() => sdkNwmProduction.cancelAllSdkNwmPendingPostWriteRefreshes?.());
  for (const session of [...sessions.values()]) abortAndRemoveSession(session, reason);
}

/**
 * Returns true when any project is currently inside Stage 1 / Stage 2A or within
 * the initial critical hydration window, allowing cold-start global sweeps to defer.
 */
export function isAnyProjectHydratingCriticalStage(): boolean {
  const now = Date.now();
  for (const session of sessions.values()) {
    if (session.controller.signal.aborted || session.phase === 'ready') continue;
    if (session.phase === 'shell' || session.phase === 'chapters') return true;
    if (now - session.startedAt < CRITICAL_HYDRATION_WINDOW_MS) return true;
  }
  return false;
}

export function subscribeHydrationProgressForTest(
  listener: (evt: ProjectHydrationProgressEvent) => void,
): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}
