import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { withProjectPersistenceAdmission, type WorkflowRuntime } from '@closure/desktop-agent';
import {
  chapterCheckpointProfileSchema,
  resumeTurnInputSchema,
  workbenchChildRoundTargetSchema,
  workbenchRecallSendRejectionSchema,
  type ChapterCheckpointProfile,
  type PiNativeRecoveredAuthorQuestion,
  type PostWriteModePreference,
  type ResumeTurnInput,
  type WorkbenchChildRoundTarget,
} from '@closure/shared-contracts';
import { captureAuthorizedNativeProject } from '../../core/nativeProjectAuthority';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxBilling } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { withRetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { getLogger } from '@closure/shell-core/logger';
import { runWithGuardedChatObservers } from '@closure/shell-core/model/runPhaseContext';
import { extractSafeCliErrorInfo } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import { enrichChainErrorSentinelEvent } from '@closure/pi-runtime-host/runtime/piDurable/chainErrorSentinelMetadata';
import { isTerminalUnrecoverableChapterErrorSnapshot } from '../../runtime/piDurable/dialogueHost/ports/chapterCheckpointErrorPolicy';
import { runAgentStreamTurnWithCocreationHooks } from '../../runtime/cocreationRuntimeHooks';
import { tryAutoRetainAuthorFeedbackForTurn } from '@closure/storage-engine/runtime/hindsight/authorFeedbackAutoRetain';
import { prepareOrdinaryAuthorRunPlan } from '../../runtime/piDurable/dialogueHostRegistry';
import type { DomainActionRegistrar } from '../../security/domainAction';
import * as projectIpc from '../projectIpc';
import { resolveSessionAttachmentsForMessage } from '../toolHandlers/sessionRecallHandlers';
import { workbenchRecallService } from '../workbenchRecallService';
import { assertAgentSenderBound, logBridgeNotice, sendStreamEventIfAlive } from './degradationFace';
import {
  acquireProjectRun,
  clearSessionUserStopped,
  registerStreamAbortController,
  unregisterStreamAbortController,
} from './runLeaseRegistry';
import { createBackgroundRerankIdentity } from './generateTextAdapter';

const logger = getLogger();
const { getSenderWatchedProjectDir } = projectIpc;

export interface StreamMessageInput {
  sessionId: string;
  content: string;
  attachments?: unknown[];
  childRoundActionId?: string;
  childRoundTarget?: WorkbenchChildRoundTarget;
  resumeTurn?: ResumeTurnInput;
  postWriteMode?: PostWriteModePreference;
  checkpointProfileOverride?: ChapterCheckpointProfile;
}

export type StreamMessageFn = (
  event: unknown,
  input: StreamMessageInput,
  recovery?: PiNativeRecoveredAuthorQuestion,
) => Promise<unknown>;

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError';
}

export function createStreamMessageHandler(
  runtime: WorkflowRuntime,
  getWin: () => BrowserWindow | null,
): StreamMessageFn {
  return async (
    _event: unknown,
    input: StreamMessageInput,
    recovery?: PiNativeRecoveredAuthorQuestion,
  ) => {
    if (input.childRoundTarget === undefined && input.childRoundActionId !== undefined) {
      throw new Error('workbench-child-round-action-target-required');
    }
    if (input.childRoundTarget !== undefined) {
      if (
        typeof input.childRoundActionId !== 'string' ||
        !input.childRoundActionId ||
        input.childRoundActionId.length > 256
      ) {
        throw new Error('workbench-child-round-stable-action-required');
      }
      const target = workbenchChildRoundTargetSchema.parse(input.childRoundTarget);
      if (
        target.leaderSessionId !== input.sessionId ||
        recovery !== undefined ||
        input.resumeTurn !== undefined
      ) {
        throw new Error('workbench-child-round-author-target-mismatch');
      }
      input = { ...input, childRoundTarget: target };
    }
    const parsedResumeTurn =
      input.resumeTurn !== undefined ? resumeTurnInputSchema.parse(input.resumeTurn) : undefined;
    let parsedPostWriteMode: PostWriteModePreference | undefined;
    if (input.postWriteMode !== undefined) {
      if (input.postWriteMode !== 'full_5axis' && input.postWriteMode !== 'compact_budgeted') {
        throw new Error('stream-message-invalid:postWriteMode');
      }
      parsedPostWriteMode = input.postWriteMode;
    }
    let parsedCheckpointProfileOverride: ChapterCheckpointProfile | undefined;
    if (input.checkpointProfileOverride !== undefined) {
      const parsedProfile = chapterCheckpointProfileSchema.safeParse(
        input.checkpointProfileOverride,
      );
      if (!parsedProfile.success) {
        throw new Error('stream-message-invalid:checkpointProfileOverride');
      }
      parsedCheckpointProfileOverride = parsedProfile.data;
    }
    const abortController = new AbortController();

    let session = runtime.getSession(input.sessionId);
    if (
      !session &&
      typeof getSenderWatchedProjectDir === 'function' &&
      _event &&
      typeof _event === 'object'
    ) {
      try {
        const senderId = (_event as { sender?: { id?: unknown } }).sender?.id;
        if (typeof senderId === 'number') {
          const watchedDir = getSenderWatchedProjectDir(senderId);
          if (watchedDir) session = runtime.getSession(input.sessionId, watchedDir);
        }
      } catch {
        // Best-effort cold session lookup.
      }
    }
    const projectPath = session?.projectPath;
    assertNotShowcaseSandboxBilling({
      projectPath,
      event: _event as { sender?: { id?: number } } | null | undefined,
    });
    assertAgentSenderBound(_event, projectPath, 'agent:stream-message');

    let effectiveRecovery = recovery;
    let effectiveContent = input.content;
    let effectiveResumeTurn = parsedResumeTurn;
    if (
      effectiveRecovery === undefined &&
      parsedResumeTurn?.mode === 'continue' &&
      session?.messages?.length
    ) {
      const lastMsg = session.messages.at(-1);
      if (
        lastMsg?.role === 'user' &&
        lastMsg.nativeRecovery?.reference !== undefined &&
        (input.content.trim() === '' || input.content === lastMsg.content)
      ) {
        effectiveRecovery = structuredClone(lastMsg.nativeRecovery.reference);
        effectiveContent = lastMsg.content;
        effectiveResumeTurn = undefined;
      }
    }

    let gateRelease: (() => void) | null = null;
    if (session) {
      const gate = acquireProjectRun(projectPath, input.sessionId);
      if (!gate.ok) {
        logger.info(
          { projectPath, sessionId: input.sessionId, heldBy: gate.held.sessionId },
          'agent stream rejected: another run active in this project',
        );
        return {
          status: 'rejected',
          code: 'project_run_active',
          heldBySessionId: gate.held.sessionId,
          projectPath: gate.held.projectPath,
        };
      }
      gateRelease = gate.release;
    }

    clearSessionUserStopped(input.sessionId);
    registerStreamAbortController(input.sessionId, abortController);
    try {
      let terminalEventSent = false;
      let abortedTerminalEventSent = false;
      const sendEvent = (event: { type: string; data: unknown }) => {
        if (event.type === 'done' || event.type === 'error') terminalEventSent = true;
        if (event.type === 'done' && (event.data as { status?: unknown })?.status === 'aborted')
          abortedTerminalEventSent = true;
        try {
          if (event.type === 'bridge-notice') logBridgeNotice(input.sessionId, event.data);
          const outgoing = enrichChainErrorSentinelEvent(
            event,
            () => runtime.getChainSnapshot?.(input.sessionId),
            isTerminalUnrecoverableChapterErrorSnapshot,
          );
          sendStreamEventIfAlive(getWin, { ...outgoing, sessionId: input.sessionId, projectPath });
        } catch {
          /* Window may have been closed */
        }
      };

      const execute = async () => {
        try {
          const recallAttachments = input.attachments?.some(
            (value) =>
              value !== null && typeof value === 'object' && Object.hasOwn(value, 'recallEvidence'),
          );
          let attachments = input.attachments;
          if (recallAttachments) {
            try {
              if (
                !session ||
                !projectPath ||
                effectiveRecovery !== undefined ||
                input.childRoundTarget !== undefined
              )
                throw new Error('recall-attachment-session-invalid');
              const authorization = captureAuthorizedNativeProject(
                _event as IpcMainInvokeEvent,
                projectPath,
              );
              attachments = await workbenchRecallService.attachments(
                projectPath,
                input.sessionId,
                input.attachments,
                abortController.signal,
                () => {
                  authorization.assertCurrent();
                  abortController.signal.throwIfAborted();
                  const current = runtime.getSession(input.sessionId);
                  if (
                    !current ||
                    current !== session ||
                    normalizeProjectKey(current.projectPath) !== normalizeProjectKey(projectPath)
                  )
                    throw new Error('recall-attachment-session-changed');
                },
              );
            } catch (error) {
              const reason =
                error instanceof Error && /^[a-z][a-z0-9:.-]{0,179}$/.test(error.message)
                  ? error.message
                  : 'recall-evidence-validation-failed';
              return workbenchRecallSendRejectionSchema.parse({
                status: 'rejected',
                code: 'recall_evidence_rejected',
                admission: 'not-started',
                reason,
                projectPath: projectPath ?? '',
              });
            }
          }
          if (
            Array.isArray(attachments) &&
            attachments.some(
              (value) =>
                value !== null &&
                typeof value === 'object' &&
                (value as { type?: unknown }).type === 'session',
            )
          ) {
            attachments = resolveSessionAttachmentsForMessage(projectPath, attachments, {
              currentSessionId: input.sessionId,
            });
          }
          const ordinaryRunPlan =
            projectPath !== undefined ? prepareOrdinaryAuthorRunPlan(projectPath) : undefined;
          const backgroundRerankIdentity = createBackgroundRerankIdentity({
            projectPath,
            requestId: `stream:${input.sessionId}`,
            logicalQueryId: `stream:${input.sessionId}`,
            signal: abortController.signal,
          });
          await runWithGuardedChatObservers(
            {
              targetId: input.sessionId,
              signal: abortController.signal,
              isTerminated: () => terminalEventSent,
              sendEvent,
            },
            () =>
              withRetrievalQuerySession(
                () =>
                  runAgentStreamTurnWithCocreationHooks(
                    {
                      sessionId: input.sessionId,
                      projectPath,
                      turnId: `stream:${input.sessionId}:${Date.now()}`,
                      content: effectiveContent,
                    },
                    (steeredContent) =>
                      runtime.streamMessage({
                        sessionId: input.sessionId,
                        content: steeredContent,
                        attachments: attachments as Parameters<
                          typeof runtime.streamMessage
                        >[0]['attachments'],
                        ...(input.childRoundTarget
                          ? {
                              childRoundTarget: input.childRoundTarget,
                              childRoundActionId: input.childRoundActionId,
                            }
                          : {}),
                        abortSignal: abortController.signal,
                        sendEvent,
                        ...(ordinaryRunPlan !== undefined ? { runPlan: ordinaryRunPlan } : {}),
                        ...(effectiveRecovery === undefined
                          ? {}
                          : { recoveredAuthorQuestion: effectiveRecovery }),
                        ...(effectiveResumeTurn === undefined
                          ? {}
                          : { resumeTurn: effectiveResumeTurn }),
                        ...(parsedPostWriteMode === undefined
                          ? {}
                          : { postWriteMode: parsedPostWriteMode }),
                        ...(parsedCheckpointProfileOverride === undefined
                          ? {}
                          : { checkpointProfileOverride: parsedCheckpointProfileOverride }),
                      }),
                  ),
                backgroundRerankIdentity,
              ),
          );
          const opinionReceiptPill = tryAutoRetainAuthorFeedbackForTurn({
            projectPath,
            userMessage: effectiveContent,
            sessionId: input.sessionId,
            permissionMode: session?.permissionMode,
            isResumeTurn: effectiveResumeTurn !== undefined,
            senderEvent: _event as { sender?: { id?: number } } | null | undefined,
            emitEvent: sendEvent,
          });
          if (!terminalEventSent) sendEvent({ type: 'done', data: { status: 'completed' } });
          return opinionReceiptPill
            ? { status: 'completed', opinionReceiptPill }
            : { status: 'completed' };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (isAbortError(err) && (abortController.signal.aborted || abortedTerminalEventSent)) {
            if (!terminalEventSent) sendEvent({ type: 'done', data: { status: 'aborted' } });
            return { status: 'aborted', message };
          }
          if (message.startsWith('run already active for session')) {
            logger.info(
              { sessionId: input.sessionId },
              'agent stream rejected: session already has an active run (overlapping invoke)',
            );
            return {
              status: 'rejected',
              code: 'session_run_active',
              heldBySessionId: input.sessionId,
              projectPath,
            };
          }
          const safeDiag = extractSafeCliErrorInfo(err);
          logger.error(
            {
              ...(err instanceof Error ? { err } : {}),
              sessionId: input.sessionId,
              errorCode: safeDiag.errorCode,
              failureKind: safeDiag.failureKind,
              providerKind: safeDiag.providerKind,
              stage: safeDiag.stage,
              ...(safeDiag.cleanupErrorCode ? { cleanupErrorCode: safeDiag.cleanupErrorCode } : {}),
            },
            'agent stream error',
          );
          sendEvent({ type: 'error', data: { message } });
          return { status: 'error', message };
        }
      };
      return await (projectPath
        ? withProjectPersistenceAdmission(projectPath, execute)
        : execute());
    } finally {
      gateRelease?.();
      unregisterStreamAbortController(input.sessionId, abortController);
    }
  };
}

export function registerStreamMessageIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
  streamMessage: StreamMessageFn,
): void {
  reg.action<[StreamMessageInput]>({
    channel: 'agent:stream-message',
    auth: 'frame-only',
    resolveProjectTarget: (input) => ({
      projectPath:
        input && typeof input === 'object' && typeof input.sessionId === 'string'
          ? runtime.getSession(input.sessionId)?.projectPath
          : undefined,
    }),
    handler: (ctx, input) => streamMessage(ctx.event, input),
  });
}
