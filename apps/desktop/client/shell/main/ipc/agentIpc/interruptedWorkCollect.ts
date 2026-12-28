import { stat } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
import {
  getBgTaskRegistry,
  updateSessionStatus,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  listInterruptedWorkInputSchema,
  type InterruptedWorkItem,
  type ListInterruptedWorkResult,
} from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { admitRegisteredProjectIdentity } from '../../bootstrap/identityMigrationStartup';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import {
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveSenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { workspaceMigrationNeedsRecovery } from '@closure/storage-engine/fs/identityMigrationProof';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import { getLogger } from '@closure/shell-core/logger';
import type { DomainActionRegistrar } from '../../security/domainAction';
import * as projectIpc from '../projectIpc';
import {
  isListableSession,
  isSessionUserStopped,
  projectActiveRuns,
  streamAbortControllers,
} from './runLeaseRegistry';

const logger = getLogger();
const { getSenderWatchedProjectDir } = projectIpc;

export type CollectedInterruptedEntry = {
  item: InterruptedWorkItem;
  runId?: string;
};

const projectForegroundRecoveryChains = new Map<string, Promise<void>>();
export const queuedForegroundRecoveryKeys = new Set<string>();

export function foregroundRecoveryItemKey(
  projectPath: string,
  kind: InterruptedWorkItem['kind'],
  id: string,
): string {
  return `${projectWriteKey(projectPath)}\0${kind}\0${id}`;
}

export function hasProjectForegroundRecoveryChain(projectPath: string): boolean {
  return projectForegroundRecoveryChains.has(projectWriteKey(projectPath));
}

export function normalizeComparableProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  const slashNormalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:/i.test(slashNormalized)) return slashNormalized.toLowerCase();
  return normalizeProjectKey(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
}

export function isSameInterruptedProjectPath(
  candidate: string | undefined | null,
  targetResolvedPath: string,
): boolean {
  if (!candidate || !candidate.trim()) return false;
  return (
    normalizeComparableProjectPath(candidate) === normalizeComparableProjectPath(targetResolvedPath)
  );
}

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

export function enqueueForegroundRecovery(
  projectPath: string,
  recoveryItemKey: string,
  task: () => Promise<unknown>,
): void {
  const key = projectWriteKey(projectPath);
  queuedForegroundRecoveryKeys.add(recoveryItemKey);
  const prev = projectForegroundRecoveryChains.get(key) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const result = await task();
      if (
        result &&
        typeof result === 'object' &&
        (result as { status?: unknown }).status === 'error'
      ) {
        const errors = Array.isArray((result as { errors?: unknown }).errors)
          ? (result as { errors: unknown[] }).errors.map(String)
          : [];
        logger.error(
          { projectPath, recoveryItemKey, errors },
          'recover-interrupted-work: foreground continuation returned error status',
        );
      }
    })
    .catch((err) => {
      logger.error(
        { projectPath, err: err instanceof Error ? err.message : String(err) },
        'recover-interrupted-work: foreground continuation failed',
      );
    })
    .finally(() => {
      queuedForegroundRecoveryKeys.delete(recoveryItemKey);
      if (projectForegroundRecoveryChains.get(key) === next) {
        projectForegroundRecoveryChains.delete(key);
      }
    });
  projectForegroundRecoveryChains.set(key, next);
}

export async function collectInterruptedEntriesForProject(
  runtime: WorkflowRuntime,
  rawProjectPath: string,
  opts?: { includeAdultRestricted?: boolean },
): Promise<CollectedInterruptedEntry[]> {
  if (!rawProjectPath || !rawProjectPath.trim()) return [];
  const resolvedPath = resolvePath(rawProjectPath.trim());
  if (projectActiveRuns.get(projectWriteKey(resolvedPath))?.restoreOwner) return [];
  const isSandbox = isShowcaseSandboxTarget({ projectPath: resolvedPath });
  if (!isSandbox && workspaceMigrationNeedsRecovery(resolvedPath, 'project')) {
    await admitRegisteredProjectIdentity(resolvedPath);
  }

  try {
    const registry = getBgTaskRegistry();
    const activeEntry = projectActiveRuns.get(projectWriteKey(resolvedPath));
    const hasLiveBgInProject = [...(activeEntry?.bgSessions.keys() ?? [])].some((sid) =>
      streamAbortControllers.has(sid),
    );
    if (!isSandbox && !hasLiveBgInProject && typeof registry.reconcileInterrupted === 'function') {
      registry.reconcileInterrupted(resolvedPath);
    } else {
      registry.hydrateProject?.(resolvedPath);
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
      'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
    );
  }

  let allProjectSessions: ReturnType<WorkflowRuntime['listSessions']>['sessions'] = [];
  try {
    allProjectSessions = runtime.listSessions(resolvedPath).sessions;
    for (const s of allProjectSessions) {
      if (s.projectPath !== undefined && !isSameInterruptedProjectPath(s.projectPath, resolvedPath))
        continue;
      if (s.status === 'running' && !streamAbortControllers.has(s.id)) {
        const live = runtime.getSession(s.id, resolvedPath);
        if (
          live &&
          live.status === 'running' &&
          (live.projectPath === undefined ||
            isSameInterruptedProjectPath(live.projectPath, resolvedPath))
        ) {
          if (isSessionUserStopped(s.id)) {
            if (!isSandbox) updateSessionStatus(s.id, 'aborted');
            s.status = 'aborted';
          } else {
            if (!isSandbox) updateSessionStatus(s.id, 'interrupted');
            s.status = 'interrupted';
          }
        }
      } else if (isSessionUserStopped(s.id) && s.status === 'interrupted') {
        if (!isSandbox) updateSessionStatus(s.id, 'aborted');
        s.status = 'aborted';
      }
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
      'list-interrupted-work: session listing/reconcile failed (non-fatal)',
    );
  }

  const abortedSessionIds = new Set<string>();
  for (const s of allProjectSessions) {
    if (s.status === 'aborted' || isSessionUserStopped(s.id)) {
      abortedSessionIds.add(s.id);
    }
  }

  const collected: CollectedInterruptedEntry[] = [];

  try {
    const bgRecords = getBgTaskRegistry()?.listByProject?.(resolvedPath) ?? [];
    for (const r of bgRecords) {
      if (r.status !== 'interrupted' && r.status !== 'failed') continue;
      if (!isSameInterruptedProjectPath(r.projectPath, resolvedPath)) continue;
      if (
        isSessionUserStopped(r.childSessionId) ||
        isSessionUserStopped(r.parentSessionId) ||
        abortedSessionIds.has(r.childSessionId) ||
        abortedSessionIds.has(r.parentSessionId)
      ) {
        continue;
      }
      const detail = r.status === 'failed' ? r.error || r.promptDigest : r.promptDigest || r.error;
      collected.push({
        item: {
          kind: 'bg-task',
          id: r.taskId,
          projectPath: resolvedPath,
          sessionId: r.parentSessionId,
          title: `后台子代理 · ${r.role}`,
          ...(detail ? { detail } : {}),
          status: r.status,
          updatedAt: r.updatedAt,
          ...(r.autoResumeCount !== undefined ? { autoResumeCount: r.autoResumeCount } : {}),
          resumable: true,
        },
      });
    }
  } catch (err) {
    if (!isUninitialisedSqliteError(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
        'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
      );
    }
  }

  const chapterChainSessionIds = new Set<string>();
  try {
    const [{ listInterruptedChapterChainEntriesDetached }, { isNativeChapterChainLiveInProcess }] =
      await Promise.all([
        import('../../runtime/piDurable/interruptedChapterChains'),
        import('../../runtime/piDurable/dialogueHost'),
      ]);
    const chainEntries = listInterruptedChapterChainEntriesDetached({
      projectPath: resolvedPath,
      isSessionRunning: (sid) =>
        streamAbortControllers.has(sid) || isNativeChapterChainLiveInProcess(resolvedPath, sid),
    });
    const chapterStatusById = new Map<string, { status?: string; contentFile?: string }>();
    try {
      const loaded = readProjectDocumentRecordSync(resolvedPath, {
        assertPath: (filePath) => assertWithinProject(resolvedPath, filePath),
      }) as {
        novel?: {
          chapters?: Array<{
            id?: unknown;
            status?: unknown;
            sections?: Array<{ content_file?: unknown; contentFile?: unknown }>;
          }>;
        };
      } | null;
      for (const ch of loaded?.novel?.chapters ?? []) {
        if (typeof ch.id !== 'string' || !ch.id) continue;
        const firstSection = Array.isArray(ch.sections) ? ch.sections[0] : undefined;
        const rawContentFile = firstSection?.content_file ?? firstSection?.contentFile;
        chapterStatusById.set(ch.id, {
          status: typeof ch.status === 'string' ? ch.status : undefined,
          contentFile:
            typeof rawContentFile === 'string' && rawContentFile.trim().length > 0
              ? rawContentFile
              : undefined,
        });
      }
    } catch {
      /* best-effort stale-chapter check */
    }
    const isChapterAlreadyCompleted = async (
      chapterId: string | undefined,
      updatedAt: number,
    ): Promise<boolean> => {
      if (!chapterId) return false;
      const meta = chapterStatusById.get(chapterId);
      if (!meta) return false;
      if (meta.status === 'final' || meta.status === 'completed') return true;
      if (meta.contentFile) {
        try {
          const targetFile = resolvePath(resolvedPath, meta.contentFile);
          assertWithinProject(resolvedPath, targetFile);
          const info = await stat(targetFile);
          if (info.size > 0 && info.mtimeMs > updatedAt) return true;
        } catch {
          /* ignore missing/unreadable chapter file */
        }
      }
      return false;
    };
    const sortedChainEntries = [...chainEntries].sort(
      (a, b) => b.item.updatedAt - a.item.updatedAt,
    );
    const seenChapterTargets = new Set<string>();
    for (const ce of sortedChainEntries) {
      if (!isSameInterruptedProjectPath(ce.item.projectPath, resolvedPath)) continue;
      if (
        ce.item.sessionId &&
        (abortedSessionIds.has(ce.item.sessionId) || isSessionUserStopped(ce.item.sessionId))
      ) {
        continue;
      }
      if (ce.item.sessionId) chapterChainSessionIds.add(ce.item.sessionId);
      if (ce.item.resumable !== true) continue;
      if (await isChapterAlreadyCompleted(ce.item.chapterId, ce.item.updatedAt)) continue;
      const chapterDedupKey = ce.item.chapterId
        ? `ch:${ce.item.chapterId}`
        : ce.item.episodeId
          ? `ep:${ce.item.episodeId}`
          : undefined;
      if (chapterDedupKey) {
        if (seenChapterTargets.has(chapterDedupKey)) continue;
        seenChapterTargets.add(chapterDedupKey);
      }
      if (
        queuedForegroundRecoveryKeys.has(
          foregroundRecoveryItemKey(resolvedPath, 'chapter-chain', ce.item.id),
        )
      )
        continue;
      collected.push({ runId: ce.runId, item: { ...ce.item, projectPath: resolvedPath } });
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
      'list-interrupted-work: chapter-chain scan failed (non-fatal)',
    );
  }

  for (const s of allProjectSessions) {
    if (!isListableSession(s) || s.status !== 'interrupted') continue;
    if (abortedSessionIds.has(s.id) || isSessionUserStopped(s.id)) continue;
    if (s.projectPath !== undefined && !isSameInterruptedProjectPath(s.projectPath, resolvedPath))
      continue;
    if (streamAbortControllers.has(s.id) || chapterChainSessionIds.has(s.id)) continue;
    if (
      queuedForegroundRecoveryKeys.has(
        foregroundRecoveryItemKey(resolvedPath, 'dialogue-turn', s.id),
      )
    )
      continue;
    const rawUpdated = (s as { updatedAt?: unknown }).updatedAt;
    const updatedAt =
      typeof rawUpdated === 'number' && Number.isFinite(rawUpdated)
        ? rawUpdated
        : typeof rawUpdated === 'string'
          ? Date.parse(rawUpdated) || 0
          : 0;
    collected.push({
      item: {
        kind: 'dialogue-turn',
        id: s.id,
        projectPath: resolvedPath,
        sessionId: s.id,
        title: s.title || '未命名对话',
        detail: '对话回合异常中断，可从断点继续回复',
        status: 'interrupted',
        updatedAt,
        resumable: true,
      },
    });
  }

  if (!isSandbox) {
    try {
      const { listInterruptedDeconJobs } = await import('../deconIpc');
      for (const deconItem of listInterruptedDeconJobs(resolvedPath, opts)) {
        if (!isSameInterruptedProjectPath(deconItem.projectPath, resolvedPath)) continue;
        collected.push({ item: { ...deconItem, projectPath: resolvedPath } });
      }
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
          'decon: stale-job startup reconciliation failed (non-fatal)',
        );
      }
    }
    try {
      const { listInterruptedCraftDistills } = await import('../craftIpc');
      for (const distillItem of listInterruptedCraftDistills(resolvedPath, opts)) {
        if (!isSameInterruptedProjectPath(distillItem.projectPath, resolvedPath)) continue;
        collected.push({ item: { ...distillItem, projectPath: resolvedPath } });
      }
    } catch (err) {
      if (!isUninitialisedSqliteError(err)) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
          'craft distill: startup ledger reconciliation failed (non-fatal)',
        );
      }
    }
  }

  try {
    const { listInterruptedDeepWorkForProject } = await import(
      '../../runtime/deepInquiry/resumabilityBridge'
    );
    for (const deepItem of listInterruptedDeepWorkForProject(resolvedPath)) {
      if (!isSameInterruptedProjectPath(deepItem.projectPath, resolvedPath)) continue;
      collected.push({ item: { ...deepItem, projectPath: resolvedPath } });
    }
  } catch (err) {
    if (!isUninitialisedSqliteError(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: resolvedPath },
        'deep inquiry: startup reconciliation failed (non-fatal)',
      );
    }
  }

  return collected.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
}

export async function resolveInterruptedTargetProjects(
  event: unknown,
  explicitProjectPath: string | undefined,
  wasExplicitlyBlank: boolean,
  channel: string,
): Promise<string[]> {
  if (wasExplicitlyBlank) return [];
  if (explicitProjectPath !== undefined) {
    const trimmed = explicitProjectPath.trim();
    if (!trimmed) return [];
    const resolved = resolvePath(trimmed);
    assertSafePath(resolved);
    assertSenderBoundToProject(event as { sender?: { id?: number } } | null | undefined, {
      projectDir: resolved,
      channel,
    });
    return [resolved];
  }
  const activeWatched = resolveSenderActiveProjectScope(
    event as { sender?: { id?: number } } | null | undefined,
  )?.watchedDir;
  if (activeWatched) return [resolvePath(activeWatched)];
  if (typeof getSenderWatchedProjectDir === 'function' && event && typeof event === 'object') {
    try {
      const senderId = (event as { sender?: { id?: unknown } }).sender?.id;
      if (typeof senderId === 'number') {
        const watchedDir = getSenderWatchedProjectDir(senderId);
        if (typeof watchedDir === 'string' && watchedDir.trim().length > 0)
          return [resolvePath(watchedDir.trim())];
      }
    } catch {
      /* ignore */
    }
  }
  return [];
}

export function registerListInterruptedWorkIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
): void {
  reg.action<[unknown?], ListInterruptedWorkResult>({
    channel: AGENT_RESUMABILITY_CHANNELS.listInterruptedWork,
    auth: 'frame-only',
    handler: async (ctx, raw) => {
      const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const explicitlyBlank =
        typeof rawObj.projectPath === 'string' && rawObj.projectPath.trim().length === 0;
      const sanitizedRaw = explicitlyBlank ? { ...rawObj, projectPath: undefined } : rawObj;
      const parsed = listInterruptedWorkInputSchema.parse(sanitizedRaw);
      const targetProjects = await resolveInterruptedTargetProjects(
        ctx.event,
        parsed.projectPath,
        explicitlyBlank,
        AGENT_RESUMABILITY_CHANNELS.listInterruptedWork,
      );
      const allEntries: CollectedInterruptedEntry[] = [];
      for (const projPath of targetProjects) {
        allEntries.push(...(await collectInterruptedEntriesForProject(runtime, projPath)));
      }
      allEntries.sort((a, b) => b.item.updatedAt - a.item.updatedAt);
      return { items: allEntries.map((e) => e.item) };
    },
  });
}
