import { BrowserWindow } from 'electron';
import {
  cancelBgTasksForProject,
  closeProjectSessionDb,
  getBgTaskRegistry,
  updateSessionStatus,
} from '@closure/desktop-agent';
import { admitRegisteredProjectIdentity } from '../../bootstrap/identityMigrationStartup';
import { workspaceMigrationNeedsRecovery } from '@closure/storage-engine/fs/identityMigrationProof';
import { WORKBENCH_DISCUSSION_QUESTION_PREFIX } from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import * as projectIpc from '../projectIpc';
import {
  acquireBgRun,
  getAgentRuntime,
  projectActiveRuns,
  registerStreamAbortController,
  releaseBgRun,
  streamAbortControllers,
  unregisterStreamAbortController,
} from './runLeaseRegistry';

const logger = getLogger();
const { getSenderWatchedProjectDir } = projectIpc;

function isUninitialisedSqliteError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('database connection is not open') ||
    msg.includes('not initialized') ||
    msg.includes('uninitialized') ||
    msg.includes('uninitialised') ||
    msg.includes('not open') ||
    msg.includes('without sqlite') ||
    msg.includes('has no db') ||
    msg.includes('unowned global/machine db') ||
    msg.includes('must not open machine db') ||
    msg.includes('sqlite_cantopen') ||
    msg.includes('unable to open database file')
  );
}

export interface ReconcilablePendingQuestion {
  questionId?: string;
  nativeRecovery?: unknown;
  readContextQuestion?: unknown;
  discussionPlan?: unknown;
}

function isDurablePendingQuestion(
  sessionId: string,
  question: ReconcilablePendingQuestion,
): boolean {
  if (
    question.nativeRecovery !== undefined ||
    question.readContextQuestion !== undefined ||
    question.discussionPlan !== undefined
  ) {
    return true;
  }
  if (typeof question.questionId === 'string') {
    if (question.questionId.startsWith(WORKBENCH_DISCUSSION_QUESTION_PREFIX)) return true;
    if (
      sessionId.startsWith('manual-chapter-') &&
      question.questionId.startsWith('chapter-content:')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Clears orphaned non-durable `pendingQuestions` left behind by a dead process when
 * reconciling a stale running session to `interrupted` (or re-loading an already
 * interrupted session with no live in-memory question waiter).
 */
export function clearOrphanedPendingQuestions(
  runtime: {
    getSession(
      id: string,
      projectPath?: string,
    ): { pendingQuestions?: ReconcilablePendingQuestion[] } | undefined;
    abortPendingQuestions?: (id: string) => void;
    questionChannel?: { hasPending?: (id: string) => boolean };
  },
  session: { id: string; pendingQuestions?: ReconcilablePendingQuestion[] },
  options?: { persistOnClear?: boolean },
): boolean {
  if (runtime.questionChannel?.hasPending?.(session.id) === true) return false;
  const cached = runtime.getSession(session.id);
  const stripDead = (list: ReconcilablePendingQuestion[] | undefined) => {
    if (!Array.isArray(list) || list.length === 0) return { next: list, removed: false };
    const kept = list.filter((q) => isDurablePendingQuestion(session.id, q));
    if (kept.length === list.length) return { next: list, removed: false };
    return { next: kept.length > 0 ? kept : undefined, removed: true };
  };
  const viewRes = stripDead(session.pendingQuestions);
  if (viewRes.removed) session.pendingQuestions = viewRes.next;
  let cachedRemoved = false;
  if (cached && cached !== session) {
    const cachedRes = stripDead(cached.pendingQuestions);
    if (cachedRes.removed) {
      cached.pendingQuestions = cachedRes.next;
      cachedRemoved = true;
    }
  }
  const removed = viewRes.removed || cachedRemoved;
  if (removed) {
    if (typeof runtime.abortPendingQuestions === 'function') {
      try {
        runtime.abortPendingQuestions(session.id);
      } catch {
        // Best-effort sweep of stale channel state.
      }
    }
    if (options?.persistOnClear) updateSessionStatus(session.id, 'interrupted');
  }
  return removed;
}

export async function reconcileStaleProjectRuns(): Promise<void> {
  try {
    const { listProjects } = await import('@closure/storage-engine/db/projectRepository');
    const projects = listProjects().filter((p) => p.path && !p.deletedAt);
    const openProjectKeys = new Set<string>();
    try {
      for (const win of typeof BrowserWindow?.getAllWindows === 'function'
        ? BrowserWindow.getAllWindows()
        : []) {
        const sid = win?.webContents?.id;
        const watched =
          typeof sid === 'number' && typeof getSenderWatchedProjectDir === 'function'
            ? getSenderWatchedProjectDir(sid)
            : undefined;
        if (watched) openProjectKeys.add(projectWriteKey(watched));
      }
    } catch {
      /* ignore in mocked window environments */
    }
    const runtime = getAgentRuntime();
    for (const project of projects) {
      const pKey = projectWriteKey(project.path!);
      if (projectActiveRuns.get(pKey)?.restoreOwner) continue;
      if (workspaceMigrationNeedsRecovery(project.path!, 'project'))
        await admitRegisteredProjectIdentity(project.path!);
      try {
        getBgTaskRegistry().reconcileInterrupted(project.path!);
      } catch (bgErr) {
        logger.warn(
          {
            err: bgErr instanceof Error ? bgErr.message : String(bgErr),
            projectPath: project.path,
          },
          'projectRunGate: bg-tasks reconciliation failed (non-fatal)',
        );
      }
      let hasActiveStream = false;
      const isSandboxProject = isShowcaseSandboxTarget({ projectPath: project.path! });
      try {
        for (const s of runtime.listSessions(project.path!).sessions) {
          if (s.status !== 'running' && s.status !== 'interrupted') continue;
          if (streamAbortControllers.has(s.id)) {
            if (s.status === 'running') hasActiveStream = true;
            continue;
          }
          if (s.status === 'interrupted' && isSandboxProject) continue;
          const live = runtime.getSession(s.id, project.path!);
          if (live && live.status === 'running') {
            if (!isSandboxProject) clearOrphanedPendingQuestions(runtime, live);
            updateSessionStatus(s.id, 'interrupted');
            logger.info(
              { sessionId: s.id, projectPath: project.path },
              'projectRunGate: stale running session reconciled to interrupted',
            );
          } else if (
            live &&
            live.status === 'interrupted' &&
            !isSandboxProject &&
            Array.isArray(live.pendingQuestions) &&
            live.pendingQuestions.length > 0
          ) {
            clearOrphanedPendingQuestions(runtime, live, { persistOnClear: true });
          }
        }
      } finally {
        const runEntry = projectActiveRuns.get(pKey);
        const keepOpen =
          openProjectKeys.has(pKey) ||
          hasActiveStream ||
          Boolean(runEntry?.lease) ||
          (runEntry?.bgSessions.size ?? 0) > 0;
        if (!keepOpen && typeof closeProjectSessionDb === 'function') {
          try {
            closeProjectSessionDb(project.path!);
          } catch {
            /* best effort */
          }
        }
      }
    }
    try {
      const { reconcileOrphanCraftDistills } = await import('../craftIpc');
      reconcileOrphanCraftDistills();
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'craft distill: startup ledger reconciliation failed (non-fatal)',
        );
      }
    }
    try {
      const { reconcileOrphanDeconJobs } = await import('../deconIpc');
      reconcileOrphanDeconJobs();
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'decon: stale-job startup reconciliation failed (non-fatal)',
        );
      }
    }
    for (const [key, entry] of [...projectActiveRuns]) {
      if (entry.restoreOwner) continue;
      if (entry.lease && !streamAbortControllers.has(entry.lease.sessionId)) {
        entry.lease = null;
        entry.refCount = 0;
      }
      for (const sid of [...entry.bgSessions.keys()]) {
        if (!streamAbortControllers.has(sid)) entry.bgSessions.delete(sid);
      }
      if (!entry.lease && entry.bgSessions.size === 0) projectActiveRuns.delete(key);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn({ err: msg }, 'projectRunGate: stale-run reconciliation failed (non-fatal)');
  }
}

const bgChildAbortControllers = new Map<string, AbortController>();
const bgChildProjectPaths = new Map<string, string>();

/** Tracks bg child session lifecycle from the runtime event pump. */
export function noteBgChildRuntimeEvent(
  sessionId: string,
  event: { type: string; data: unknown },
  session?: { sessionRole?: string; projectPath?: string },
): void {
  try {
    if (event.type === 'bg-update') {
      const data = event.data as { childSessionId?: string } | undefined;
      const childSessionId = data?.childSessionId;
      if (childSessionId) {
        const controller = bgChildAbortControllers.get(childSessionId);
        if (controller) {
          bgChildAbortControllers.delete(childSessionId);
          unregisterStreamAbortController(childSessionId, controller);
        }
        const projectPath = session?.projectPath ?? bgChildProjectPaths.get(childSessionId);
        if (projectPath) releaseBgRun(projectPath, childSessionId);
        bgChildProjectPaths.delete(childSessionId);
      }
      return;
    }
    if (event.type !== 'child') return;
    if (session?.sessionRole !== 'child') return;
    if (bgChildAbortControllers.has(sessionId)) return;
    const gate = acquireBgRun(session?.projectPath, sessionId);
    if (!gate.ok) {
      logger.warn(
        {
          childSessionId: sessionId,
          projectPath: session?.projectPath,
          runningCount: gate.runningCount,
          cap: gate.cap,
        },
        'bgRunGate: bg lane capacity full at runtime-event registration (agent-side cap should have rejected earlier)',
      );
      return;
    }
    const controller = new AbortController();
    bgChildAbortControllers.set(sessionId, controller);
    if (session?.projectPath) bgChildProjectPaths.set(sessionId, session.projectPath);
    registerStreamAbortController(sessionId, controller);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('project-restore-in-progress')) {
      try {
        if (session?.projectPath && typeof cancelBgTasksForProject === 'function')
          cancelBgTasksForProject(session.projectPath);
      } catch {
        /* best-effort */
      }
      try {
        const reg = typeof getBgTaskRegistry === 'function' ? getBgTaskRegistry() : undefined;
        const d = event.data as { bgTaskId?: string; taskId?: string } | undefined;
        const tid = d?.bgTaskId ?? d?.taskId;
        if (tid) reg?.cancel(tid);
        else if (session?.projectPath) {
          for (const r of reg?.listByProject(session.projectPath) ?? [])
            if (r.childSessionId === sessionId) reg?.cancel(r.taskId);
        }
        getAgentRuntime().abortRun(sessionId);
      } catch {
        /* best-effort */
      }
    }
    logger.warn({ err: msg, sessionId }, 'bgRunGate: runtime-event bookkeeping failed (non-fatal)');
  }
}

export function _resetBgChildBookkeepingForTest(): void {
  for (const [childSessionId, controller] of [...bgChildAbortControllers]) {
    unregisterStreamAbortController(childSessionId, controller);
  }
  bgChildAbortControllers.clear();
  bgChildProjectPaths.clear();
  for (const [key, entry] of [...projectActiveRuns]) {
    entry.bgSessions.clear();
    if (!entry.lease) projectActiveRuns.delete(key);
  }
}

export function _unregisterBgChildControllerForTest(childSessionId: string): void {
  const controller = bgChildAbortControllers.get(childSessionId);
  if (!controller) return;
  bgChildAbortControllers.delete(childSessionId);
  unregisterStreamAbortController(childSessionId, controller);
}
