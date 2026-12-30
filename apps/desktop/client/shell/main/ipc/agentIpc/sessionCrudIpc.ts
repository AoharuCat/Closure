import { resolve as resolvePath } from 'node:path';
import {
  getBgTaskRegistry,
  updateSessionStatus,
  withProjectPersistenceAdmission,
  type CreateSessionInput,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import { resumeBgTaskInputSchema, type ResumeBgTaskResult } from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { assertWritableSafePath, normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  resolveSenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { admitRegisteredProjectIdentity } from '../../bootstrap/identityMigrationStartup';
import { workspaceMigrationNeedsRecovery } from '@closure/storage-engine/fs/identityMigrationProof';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import {
  nativeDialoguePorts,
  readSessionPresentationHistory,
  reconcileOrphanedChapterCheckpointsForProject,
} from '../../runtime/piDurable/dialogueHostRegistry';
import type { ChainModelHistory } from '@closure/shared-contracts';
import type { DomainActionRegistrar } from '../../security/domainAction';
import { bootstrapWorkbenchModeOnCreateSession } from '../agentWorkbenchModeBootstrap';
import { enrichNativeSessionPresentation } from '../nativeSessionPresentation';
import { assertAgentSenderBound } from './degradationFace';
import { clearOrphanedPendingQuestions, type ReconcilablePendingQuestion } from './bgRunReconciler';
import { isListableSession, projectActiveRuns, streamAbortControllers } from './runLeaseRegistry';

const logger = getLogger();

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

export function registerSessionCrudIpc(reg: DomainActionRegistrar, runtime: WorkflowRuntime): void {
  reg.action<[CreateSessionInput]>({
    channel: 'agent:create-session',
    auth: 'frame-only',
    resolveProjectTarget: (input) => ({ projectPath: input?.projectPath }),
    handler: async (ctx, input) => {
      assertNotShowcaseSandboxWrite({ projectPath: input?.projectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, input?.projectPath, 'agent:create-session');
      if (typeof input?.projectPath === 'string' && input.projectPath.trim()) {
        assertWritableSafePath(input.projectPath);
      }
      const { coerceCreateSessionInputTrackScope } = await import('../dualTrackShellHelpers');
      const coerced = coerceCreateSessionInputTrackScope(input);
      const session = runtime.createSession(coerced);
      if (!session.trackScope) session.trackScope = coerced.trackScope;
      if (coerced.boundChapterId && !session.boundChapterId)
        session.boundChapterId = coerced.boundChapterId;
      return bootstrapWorkbenchModeOnCreateSession({
        coerced,
        session,
        runtime,
        setNativeWorkbenchMode: nativeDialoguePorts.setNativeWorkbenchMode,
        logger,
      });
    },
  });

  const reconcileStaleSessionRunningStatus = async <
    T extends {
      id: string;
      status?: string;
      projectPath?: string;
      pendingQuestions?: ReconcilablePendingQuestion[];
    },
  >(
    session: T,
    expectedProjectPath?: string,
  ): Promise<T> => {
    const isStaleInterruptedWithPending =
      session.status === 'interrupted' &&
      Array.isArray(session.pendingQuestions) &&
      session.pendingQuestions.length > 0;
    if (
      (session.status !== 'running' && !isStaleInterruptedWithPending) ||
      streamAbortControllers.has(session.id)
    )
      return session;
    const rawTargetPath = expectedProjectPath ?? session.projectPath;
    const resolvedTargetPath =
      typeof rawTargetPath === 'string' && rawTargetPath.trim()
        ? resolvePath(rawTargetPath.trim())
        : undefined;
    if (resolvedTargetPath) {
      if (projectActiveRuns.get(projectWriteKey(resolvedTargetPath))?.restoreOwner) return session;
      try {
        const { isNativeChapterChainLiveInProcess } = await import(
          '../../runtime/piDurable/dialogueHost'
        );
        if (isNativeChapterChainLiveInProcess(resolvedTargetPath, session.id)) return session;
      } catch {
        // Non-fatal if dialogueHost module is unavailable in minimal unit mocks
      }
    }
    const isSandbox = resolvedTargetPath
      ? isShowcaseSandboxTarget({ projectPath: resolvedTargetPath })
      : false;
    if (isStaleInterruptedWithPending) {
      if (!isSandbox) clearOrphanedPendingQuestions(runtime, session, { persistOnClear: true });
      return session;
    }
    if (!isSandbox) {
      clearOrphanedPendingQuestions(runtime, session);
      updateSessionStatus(session.id, 'interrupted');
      const cached = runtime.getSession(session.id);
      if (cached && cached.status === 'running') cached.status = 'interrupted';
    }
    session.status = 'interrupted';
    return session;
  };

  reg.action<[string, string?]>({
    channel: 'agent:get-session',
    auth: 'frame-only',
    handler: async (ctx, id, projectPath) => {
      assertAgentSenderBound(ctx.event, projectPath, 'agent:get-session');
      const cached = runtime.getSession(id);
      const selectedPath = projectPath === undefined ? undefined : resolvePath(projectPath);
      if (
        cached &&
        selectedPath !== undefined &&
        normalizeProjectKey(cached.projectPath) !== normalizeProjectKey(selectedPath)
      )
        return null;
      const session = cached ?? runtime.getSession(id, selectedPath);
      if (!session) return null;
      assertAgentSenderBound(ctx.event, session.projectPath, 'agent:get-session');
      await reconcileStaleSessionRunningStatus(session, selectedPath);
      const view = { ...session, projectPath: resolvePath(session.projectPath) };
      const enriched = await enrichNativeSessionPresentation(view, readSessionPresentationHistory);
      session.pendingQuestions = enriched.pendingQuestions;
      const isNonPrimaryOrStub =
        session.sessionRole === 'child' ||
        session.sessionRole === 'fork' ||
        session.agentName === 'chapter-chain-dogfood' ||
        session.agentName === 'chapter-reextract';
      if (!isNonPrimaryOrStub) {
        await reconcileOrphanedChapterCheckpointsForProject(view.projectPath, view.id).catch(
          () => undefined,
        );
      }
      const review = isNonPrimaryOrStub
        ? { review: null, unavailable: null }
        : readCurrentChapterReview({ projectPath: view.projectPath, sessionId: view.id });
      let hydratedChainModelHistory: ChainModelHistory[] | undefined = enriched.chainModelHistory;
      if (!isNonPrimaryOrStub) {
        try {
          const mod = await import('../../runtime/piDurable/interruptedChapterChains');
          const progress =
            typeof mod.readLatestChapterCheckpointProgressDetached === 'function'
              ? mod.readLatestChapterCheckpointProgressDetached({
                  projectPath: view.projectPath,
                  sessionId: view.id,
                })
              : null;
          if (progress) {
            const existingList = Array.isArray(enriched.chainModelHistory)
              ? enriched.chainModelHistory
              : [];
            const progressFields = {
              completedNodes: progress.completedNodes,
              completedNodeCount: progress.completedNodeCount,
              ...(progress.totalNodeCount !== undefined
                ? { totalNodeCount: progress.totalNodeCount }
                : {}),
              ...(progress.failedNodeId !== undefined
                ? { failedNodeId: progress.failedNodeId }
                : {}),
              resumable: progress.resumable,
              partialDraftSaved: progress.partialDraftSaved,
            };
            const matchIdx = existingList.findIndex((item) => item.runId === progress.runId);
            if (matchIdx >= 0) {
              const matched = existingList[matchIdx]!;
              hydratedChainModelHistory = existingList.map((item, idx) =>
                idx === matchIdx
                  ? {
                      ...matched,
                      ...(progress.updatedAt !== undefined && matched.updatedAt === undefined
                        ? { updatedAt: progress.updatedAt }
                        : {}),
                      ...progressFields,
                    }
                  : item,
              );
            } else {
              const synthesized: ChainModelHistory = {
                projectPath: view.projectPath,
                sessionId: view.id,
                runId: progress.runId,
                status: progress.status,
                ...(progress.updatedAt !== undefined ? { updatedAt: progress.updatedAt } : {}),
                modelSelections: [],
                modelFallbacks: [],
                ...progressFields,
              };
              hydratedChainModelHistory = [...existingList, synthesized];
            }
          }
        } catch {
          // Best-effort detached progress hydration
        }
      }
      return {
        ...enriched,
        ...(hydratedChainModelHistory !== undefined
          ? { chainModelHistory: hydratedChainModelHistory }
          : {}),
        currentChapterReview: review.review,
        currentChapterReviewUnavailable: review.unavailable,
      };
    },
  });

  reg.action<
    [string, string | undefined, 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto']
  >({
    channel: 'agent:set-session-mode',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
    }),
    handler: async (ctx, sessionId, projectPath, mode) => {
      const session = runtime.getSession(sessionId, projectPath);
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? session?.projectPath,
        event: ctx.event,
      });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:set-session-mode');
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:set-session-mode');
      if (
        !session ||
        session.status === 'running' ||
        (mode !== 'discussion' && mode !== 'execution')
      )
        return { ok: false };
      if (
        mode === 'execution' &&
        (session.permissionMode === 'readonly' || session.capabilityMode === 'readonly')
      )
        return { ok: false };
      if (nativeDialoguePorts.setNativeWorkbenchMode) {
        try {
          const authority = await nativeDialoguePorts.setNativeWorkbenchMode({
            projectPath: session.projectPath,
            sessionId,
            state: mode,
          });
          return {
            ok: runtime.setSessionPermissionMode(sessionId, authority.state),
            mode: authority.state,
          };
        } catch (err) {
          if (isShowcaseSandboxReadonlyError(err)) throw err;
          return { ok: false };
        }
      }
      return { ok: runtime.setSessionPermissionMode(sessionId, mode) };
    },
  });

  reg.action<[string, string | undefined, 'normal' | 'discuss' | 'plan']>({
    channel: 'agent:set-session-behavior-mode',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
    }),
    handler: async (ctx, sessionId, projectPath, behaviorMode) => {
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
        event: ctx.event,
      });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:set-session-behavior-mode');
      if (behaviorMode !== 'normal' && behaviorMode !== 'discuss' && behaviorMode !== 'plan')
        return { ok: false };
      const session = runtime.getSession(sessionId, projectPath);
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:set-session-behavior-mode');
      if (!session) return { ok: false };
      return { ok: runtime.setSessionBehaviorMode(sessionId, behaviorMode) };
    },
  });

  reg.action<[string, string | undefined, boolean]>({
    channel: 'agent:set-session-creation-mode',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId, projectPath) => {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return undefined;
      if (
        projectPath !== undefined &&
        (typeof projectPath !== 'string' || projectPath.trim() === '')
      )
        return undefined;
      return {
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
      };
    },
    handler: async (ctx, sessionId, projectPath, creationMode) => {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') {
        assertNotShowcaseSandboxWrite({ event: ctx.event });
        return { ok: false };
      }
      if (
        projectPath !== undefined &&
        (typeof projectPath !== 'string' || projectPath.trim() === '')
      ) {
        assertNotShowcaseSandboxWrite({ event: ctx.event });
        return { ok: false };
      }
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
        event: ctx.event,
      });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:set-session-creation-mode');
      if (typeof creationMode !== 'boolean') return { ok: false };
      const session = runtime.getSession(sessionId, projectPath);
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:set-session-creation-mode');
      if (!session) return { ok: false };
      return { ok: runtime.setSessionCreationMode(sessionId, creationMode) };
    },
  });

  reg.action<
    [
      string,
      string | undefined,
      string,
      { balancedAskCategories?: string[]; trustAdjudication?: boolean }?,
    ]
  >({
    channel: 'agent:set-session-participation-gear',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
    }),
    handler: async (ctx, sessionId, projectPath, gear, options) => {
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? runtime.getSession(sessionId, projectPath)?.projectPath,
        event: ctx.event,
      });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:set-session-participation-gear');
      const VALID_GEARS = ['smart', 'steer', 'balanced', 'hands_off'];
      const VALID_CATEGORIES = ['protagonist_safety', 'information_gap', 'direction_turn'];
      if (typeof gear !== 'string' || !VALID_GEARS.includes(gear)) return { ok: false };
      if (
        options?.balancedAskCategories !== undefined &&
        (!Array.isArray(options.balancedAskCategories) ||
          options.balancedAskCategories.length < 1 ||
          !options.balancedAskCategories.every(
            (c) => typeof c === 'string' && VALID_CATEGORIES.includes(c),
          ))
      )
        return { ok: false };
      if (
        options?.trustAdjudication !== undefined &&
        typeof options.trustAdjudication !== 'boolean'
      )
        return { ok: false };
      const session = runtime.getSession(sessionId, projectPath);
      assertAgentSenderBound(
        ctx.event,
        session?.projectPath,
        'agent:set-session-participation-gear',
      );
      if (!session) return { ok: false };
      return {
        ok: runtime.setSessionParticipationGear(
          sessionId,
          gear as 'smart' | 'steer' | 'balanced' | 'hands_off',
          options as
            | {
                balancedAskCategories?: (
                  | 'protagonist_safety'
                  | 'information_gap'
                  | 'direction_turn'
                )[];
                trustAdjudication?: boolean;
              }
            | undefined,
        ),
      };
    },
  });

  reg.action<[string?, { includeAllRoles?: boolean }?]>({
    channel: 'agent:list-sessions',
    auth: 'frame-only',
    handler: async (ctx, projectPath, opts) => {
      assertAgentSenderBound(ctx.event, projectPath, 'agent:list-sessions');
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim()
          ? projectPath
          : resolveSenderActiveProjectScope(ctx.event)?.watchedDir;
      if (
        effectiveProjectPath &&
        !isShowcaseSandboxTarget({ projectPath: effectiveProjectPath }) &&
        workspaceMigrationNeedsRecovery(effectiveProjectPath, 'project')
      ) {
        await admitRegisteredProjectIdentity(effectiveProjectPath);
      }
      const { sessions } = runtime.listSessions(effectiveProjectPath);
      for (const s of sessions) await reconcileStaleSessionRunningStatus(s, effectiveProjectPath);
      return { sessions: opts?.includeAllRoles ? sessions : sessions.filter(isListableSession) };
    },
  });

  reg.action<[string?]>({
    channel: 'agent:bg-tasks',
    auth: 'frame-only',
    handler: async (ctx, projectPath) => {
      assertAgentSenderBound(ctx.event, projectPath, 'agent:bg-tasks');
      if (projectPath) {
        try {
          getBgTaskRegistry()?.hydrateProject?.(projectPath);
        } catch (err) {
          if (!isUninitialisedSqliteError(err)) {
            logger.warn(
              { err: err instanceof Error ? err.message : String(err), projectPath },
              'list-interrupted-work: bg-tasks hydrate/reconcile failed (non-fatal)',
            );
          }
        }
      }
      return {
        tasks: projectPath ? (getBgTaskRegistry()?.listByProject?.(projectPath) ?? []) : [],
      };
    },
  });

  reg.action<[unknown], ResumeBgTaskResult>({
    channel: AGENT_RESUMABILITY_CHANNELS.resumeBgTask,
    auth: 'frame-only',
    resolveProjectTarget: (raw) => {
      const rec =
        raw && typeof raw === 'object'
          ? (raw as { projectPath?: unknown; taskId?: unknown })
          : undefined;
      const projectPath =
        typeof rec?.projectPath === 'string' && rec.projectPath.trim()
          ? rec.projectPath
          : typeof rec?.taskId === 'string'
            ? getBgTaskRegistry()?.get?.(rec.taskId)?.projectPath
            : undefined;
      return { projectPath };
    },
    handler: async (ctx, raw) => {
      const parsed = resumeBgTaskInputSchema.parse(raw);
      const taskProjectPath = getBgTaskRegistry().get(parsed.taskId)?.projectPath;
      const resolvedProjectPath = parsed.projectPath
        ? resolvePath(parsed.projectPath)
        : taskProjectPath;
      assertNotShowcaseSandboxBilling({ projectPath: resolvedProjectPath, event: ctx.event });
      assertAgentSenderBound(
        ctx.event,
        resolvedProjectPath,
        AGENT_RESUMABILITY_CHANNELS.resumeBgTask,
      );
      assertAgentSenderBound(ctx.event, taskProjectPath, AGENT_RESUMABILITY_CHANNELS.resumeBgTask);
      if (resolvedProjectPath) assertWritableSafePath(resolvedProjectPath);
      const exec = () =>
        runtime.resumeBgTask(parsed.taskId, {
          ...(resolvedProjectPath ? { projectPath: resolvedProjectPath } : {}),
          initiatedBy: parsed.initiatedBy ?? 'author',
          ...(parsed.additionalPrompt !== undefined
            ? { additionalPrompt: parsed.additionalPrompt }
            : {}),
        });
      return resolvedProjectPath
        ? withProjectPersistenceAdmission(resolvedProjectPath, exec)
        : exec();
    },
  });
}
