import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  stripProtocolPlaceholderTags,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import { overwriteMessagesFile } from '../../agent/persistence';
import {
  addMessage,
  getSession,
  isNativeEphemeralSession,
  updateStatus,
} from '../../agent/session';
import { logger } from '../../logger';
import { buildSkillCatalog, type SkillCatalog } from '../../skill/catalog';
import { stampBatchOnMessage } from '../../tool/batch-state';
import type { ChainStreamEvent, ChildStreamEvent, SessionMessage } from '../../types';
import { clearActiveSkill } from '../activeSkillState';
import { assignmentModelRef, resolveTaskModel } from '../taskModelRouting';
import { stricterMode } from '../toolPolicy';
import { preserveStructuredAdmissionError, readStructuredErrorCode } from './admissionError';
import type { ChildAndBgRuntime } from './childAndBgRuntime';
import { runDialogueLaneWithNudge } from './dialogueLaneTurnRunner';
import {
  accumulateTurnTelemetry,
  buildDialogueOperationCapture,
  type TurnTelemetryStep,
} from './dialogueStreamHelpers';
import { resolveDialogueTurnRetryAndUserMessage } from './dialogueTurnRetryResolver';
import {
  isAbortError,
  parseSkillInvocation,
  resolveChildAncestorGate,
  throwIfAborted,
} from './eventsAndGuards';
import { readProjectYamlOnce } from './leaderContextLoaders';
import { resetAwaitingAuthorWakeGate } from './leaderWakeupQueue';
import { createSkillPreloadMessages } from './messagesAndAttachments';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import { appendSessionStateNote } from './sessionStateNote';
import {
  clearInjectedRuntimeIncidentIds,
  getRuntimeIncidentAgentHooks,
  takeInjectedRuntimeIncidentIds,
} from './sessionStateProvidersAndRadar';
import {
  deriveDialogueSettingOptions,
  judgmentServable,
  resolveJudgeModelRefForGate,
  syncDialogueSettingPrefix,
} from './sessionStateSettingPrefixAndJudges';
import {
  VerifiedWorkbenchAuthorityAbsentError,
  type WorkflowRuntimeContext,
} from './types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';

export {
  accumulateTurnTelemetry,
  resolveDialogueProgressiveTools,
  shouldCaptureAuthorOperationForMessageKind,
  type TurnTelemetryStep,
} from './dialogueStreamHelpers';

export function createDialogueStreamRuntime(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  childAndBg: ChildAndBgRuntime,
) {
  const { runState, externalSkillRoots, nativeDialogue, questionChannel, runtime } = ctx;
  const { scheduleBgWakeFlush } = childAndBg;

  const methods: Pick<WorkflowRuntime, 'sendMessage' | 'streamMessage'> = {
    async sendMessage(input) {
      const session = getSession(input.sessionId);
      if (!session) throw new Error('session not found');
      const before = session.messages.length;
      await runtime.streamMessage({ ...input, sendEvent: () => undefined });
      return {
        messages: session.messages
          .slice(before)
          .filter((message) => message.role === 'assistant' || message.role === 'tool'),
      };
    },

    async streamMessage(input) {
      const session = getSession(input.sessionId);
      if (!session) throw new Error('session not found');
      if (input.messageKind === undefined) {
        resetAwaitingAuthorWakeGate({ sessionId: input.sessionId, reason: 'author_message' });
      }
      let turnWorkbenchAuthority: WorkbenchAuthority | undefined;
      if (nativeDialogue?.readNativeWorkbench) {
        try {
          turnWorkbenchAuthority = await runtime.refreshWorkbenchAuthority(session.id);
        } catch (error) {
          if (!(error instanceof VerifiedWorkbenchAuthorityAbsentError)) throw error;
          const mode = session.permissionMode;
          if (mode === undefined || stricterMode(mode, 'discussion') !== mode) {
            throw new Error('workbench-authority-absence-requires-discussion', { cause: error });
          }
        }
      }
      const ancestorGate = resolveChildAncestorGate({
        lane: 'session',
        sessionMode: session.permissionMode,
        parentSessionId: session.parentId,
        sessionParentId: session.parentId,
        lookup: getSession,
      });
      if (ancestorGate.blocked) throw new Error(`native-operation-intake:${ancestorGate.reason}`);
      const intakeMode = ancestorGate.effectiveMode ?? 'suggest';
      const operationCapture = buildDialogueOperationCapture({
        ctx,
        session,
        intakeMode,
        messageKind: input.messageKind,
        hasRunPlan: Boolean(input.runPlan),
      });
      const resolvedTurn = resolveDialogueTurnRetryAndUserMessage(session, input);
      const runAbortSignal = runState.beginRun(input.sessionId, input.abortSignal);
      const emitChildEvent = (event: ChildStreamEvent) =>
        input.sendEvent({ type: 'child', data: event });
      const emitChainEvent = (event: ChainStreamEvent) => input.sendEvent(event);

      const turnStepTelemetry = new Map<string, TurnTelemetryStep>();
      let activeTurnRequestId: string | undefined;
      const recordAssistantTelemetry = (msg: SessionMessage): void => {
        if (msg.role !== 'assistant' || (msg.usage === undefined && msg.timing === undefined))
          return;
        turnStepTelemetry.set(msg.id, {
          ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
          ...(msg.timing !== undefined ? { timing: msg.timing } : {}),
        });
      };
      const onLaneMessage = (msg: SessionMessage): void => {
        if (msg.role === 'assistant' && typeof msg.content === 'string') {
          msg.content = stripProtocolPlaceholderTags(msg.content);
        }
        const msgWithTurn = msg as SessionMessage & { turnRequestId?: string };
        if (
          msg.role === 'assistant' &&
          msgWithTurn.turnRequestId === undefined &&
          activeTurnRequestId !== undefined
        ) {
          msgWithTurn.turnRequestId = activeTurnRequestId;
        }
        stampBatchOnMessage(session.projectPath, input.sessionId, msg);
        addMessage(input.sessionId, msg);
        if (msg.role === 'assistant') {
          recordAssistantTelemetry(msg);
          input.sendEvent({
            type: 'assistant',
            data: {
              id: msg.id,
              content: msg.content,
              toolCalls: msg.toolCalls,
              ...(msg.nativeEntryId !== undefined ? { nativeEntryId: msg.nativeEntryId } : {}),
              ...(msgWithTurn.turnRequestId !== undefined
                ? { turnRequestId: msgWithTurn.turnRequestId }
                : {}),
              ...(msg.kind ? { kind: msg.kind } : {}),
              ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
              ...(msg.batchId !== undefined ? { batchId: msg.batchId } : {}),
              ...(msg.batchKind !== undefined ? { batchKind: msg.batchKind } : {}),
              ...(msg.usage !== undefined ? { usage: msg.usage } : {}),
              ...(msg.timing !== undefined ? { timing: msg.timing } : {}),
            },
          });
        } else if (msg.role === 'tool') {
          input.sendEvent({
            type: 'tool',
            data: {
              id: msg.id,
              results: msg.toolResults ?? [],
              ...(msg.batchId !== undefined ? { batchId: msg.batchId } : {}),
              ...(msg.batchKind !== undefined ? { batchKind: msg.batchKind } : {}),
            },
          });
        }
      };

      let turnCompletedNormally = false;
      try {
        updateStatus(input.sessionId, 'running');
        if (
          input.messageKind === 'bg_completed_event' ||
          input.messageKind === 'chain_completed_event'
        ) {
          input.sendEvent({ type: 'run-started', data: { kind: input.messageKind } });
        }

        const dialogueAssignment = resolveTaskModel('dialogue');
        const dialogueModelRef = assignmentModelRef(dialogueAssignment);
        const skillInvocation =
          resolvedTurn.isMidTurnRetryContinuation || resolvedTurn.hasSkillPreloadAfterLastUser
            ? null
            : parseSkillInvocation(resolvedTurn.baseInputContent);
        if (skillInvocation) {
          const skill = await runtime.loadSkill(input.sessionId, skillInvocation.skillName);
          if (!skill) throw new Error(`skill "${skillInvocation.skillName}" not found`);
          const preloaded = createSkillPreloadMessages(skill, skillInvocation.input);
          addMessage(input.sessionId, preloaded.assistantMsg);
          addMessage(input.sessionId, preloaded.toolMsg);
          input.sendEvent({
            type: 'assistant',
            data: {
              id: preloaded.assistantMsg.id,
              content: preloaded.assistantMsg.content,
              toolCalls: preloaded.assistantMsg.toolCalls,
            },
          });
          input.sendEvent({
            type: 'tool',
            data: { id: preloaded.toolMsg.id, results: preloaded.toolMsg.toolResults ?? [] },
          });
        }

        let leaderSkillCatalog: SkillCatalog;
        try {
          leaderSkillCatalog = await buildSkillCatalog(session.projectPath, externalSkillRoots);
        } catch (err) {
          logger.warn(
            {
              err: err instanceof Error ? err.message : String(err),
              projectPath: session.projectPath,
            },
            'skill catalog build failed → empty catalog downgrade (skill lists / proposal station omitted)',
          );
          leaderSkillCatalog = { skills: [], byName: new Map() };
        }
        const turnProjectYaml = await readProjectYamlOnce(session.projectPath);
        await syncDialogueSettingPrefix(session, turnProjectYaml, input.attachments);
        const judgeModelRef = resolveJudgeModelRefForGate();
        const allowMethodologyJudgment = judgmentServable(
          judgeModelRef,
          dialogueModelRef,
          nativeDialogue?.resolveExternalTurnMode,
        );
        let turnStaleChapters = input.staleChapters;
        if (turnStaleChapters === undefined && ctx.options.listStaleChapters) {
          try {
            turnStaleChapters = await ctx.options.listStaleChapters(session.projectPath);
          } catch (err) {
            logger.warn(
              {
                err: err instanceof Error ? err.message : String(err),
                projectPath: session.projectPath,
              },
              'listStaleChapters hook failed → omitting stale chapters notice this turn',
            );
          }
        }
        let turnLiveStudioDraftSummary = input.liveStudioDraftSummary;
        if (turnLiveStudioDraftSummary === undefined && ctx.options.getLiveStudioDraftSummary) {
          try {
            turnLiveStudioDraftSummary = await ctx.options.getLiveStudioDraftSummary(
              session.projectPath,
            );
          } catch (err) {
            logger.warn(
              {
                err: err instanceof Error ? err.message : String(err),
                projectPath: session.projectPath,
              },
              'getLiveStudioDraftSummary hook failed → omitting live studio draft notice this turn',
            );
          }
        }
        const turnPipelineStage = await appendSessionStateNote(
          session,
          leaderSkillCatalog,
          ctx.generateImpl,
          judgeModelRef,
          allowMethodologyJudgment,
          {
            signal: runAbortSignal,
            resolveExternalTurnMode: nativeDialogue?.resolveExternalTurnMode,
            runStateStore: runState,
            preloadedProjectYaml: turnProjectYaml,
            staleChapters: turnStaleChapters?.length ? turnStaleChapters : undefined,
            liveStudioDraftSummary: turnLiveStudioDraftSummary ?? undefined,
            workbenchAuthority: turnWorkbenchAuthority,
            getProjectWorkStateSummary: ctx.options.getProjectWorkStateSummary,
            onRunPhase: (phase) => input.sendEvent({ type: 'run_phase', data: phase }),
          },
        );
        const turnTargetOverrides =
          turnProjectYaml.kind === 'ok'
            ? deriveDialogueSettingOptions(session, turnProjectYaml.doc, input.attachments)
            : undefined;
        const preTurnMessageCount = resolvedTurn.isRetryOfFailedTurn
          ? resolvedTurn.activeTargetUserIndex + 1
          : session.messages.length;
        const preTurnNudgeAnchorId = resolvedTurn.isRetryOfFailedTurn
          ? resolvedTurn.activeTargetUserMsg?.id
          : session.messages.at(-1)?.id;
        const isNativeDurableActive =
          nativeDialogue !== undefined &&
          (await nativeDialogue.isProjectNativeActive(session.projectPath));

        await runDialogueLaneWithNudge({
          ctx,
          bridge,
          session,
          input,
          leaderSkillCatalog,
          turnProjectYaml,
          turnPipelineStage,
          turnTargetOverrides,
          turnWorkbenchAuthority,
          turnLiveStudioDraftSummary,
          dialogueAssignment,
          isNativeDurableActive,
          effectiveBaseUserContent: resolvedTurn.effectiveBaseUserContent,
          effectiveUserImages: resolvedTurn.effectiveUserImages,
          effectiveTurnStartIndex: resolvedTurn.effectiveTurnStartIndex,
          turnAnchorMessageId: resolvedTurn.turnAnchorMessageId,
          userMsg: resolvedTurn.userMsg,
          preTurnMessageCount,
          preTurnNudgeAnchorId,
          operationCapture,
          runAbortSignal,
          onActiveTurnRequestId: (id) => {
            activeTurnRequestId = id;
          },
          onLaneMessage,
          recordAssistantTelemetry,
          emitChildEvent,
          emitChainEvent,
        });

        throwIfAborted(runAbortSignal);
        updateStatus(input.sessionId, 'completed');
        runState.completeRun(input.sessionId);
        turnCompletedNormally = true;
        const reportedIncidentIds = takeInjectedRuntimeIncidentIds(input.sessionId);
        if (reportedIncidentIds.length > 0 && session.projectPath) {
          try {
            getRuntimeIncidentAgentHooks()?.markIncidentsReported?.(
              session.projectPath,
              reportedIncidentIds,
            );
          } catch {}
        }
        const completedTelemetry = accumulateTurnTelemetry([...turnStepTelemetry.values()]);
        input.sendEvent({
          type: 'done',
          data: {
            status: 'completed',
            ...(completedTelemetry.usage !== undefined ? { usage: completedTelemetry.usage } : {}),
            ...(completedTelemetry.timing !== undefined
              ? { timing: completedTelemetry.timing }
              : {}),
          },
        });
      } catch (err) {
        const normalizedErr = preserveStructuredAdmissionError(err);
        questionChannel.abortSession(input.sessionId);
        const errMsg =
          normalizedErr instanceof Error ? normalizedErr.message : String(normalizedErr);
        if (isAbortError(normalizedErr)) {
          updateStatus(input.sessionId, 'aborted');
          runState.markAborted(input.sessionId);
          const abortedTelemetry = accumulateTurnTelemetry([...turnStepTelemetry.values()]);
          input.sendEvent({
            type: 'done',
            data: {
              status: 'aborted',
              ...(abortedTelemetry.usage !== undefined ? { usage: abortedTelemetry.usage } : {}),
              ...(abortedTelemetry.timing !== undefined ? { timing: abortedTelemetry.timing } : {}),
            },
          });
        } else {
          const errorCode = readStructuredErrorCode(normalizedErr);
          logger.error(
            errorCode
              ? { sessionId: input.sessionId, err: errMsg, errorCode }
              : { sessionId: input.sessionId, err: errMsg },
            'stream run failed',
          );
          updateStatus(input.sessionId, 'error', errMsg);
          runState.failRun(input.sessionId, errMsg);
          input.sendEvent({ type: 'error', data: { message: errMsg } });
          try {
            getRuntimeIncidentAgentHooks()?.onDialogueStreamError?.({
              projectPath: session.projectPath,
              sessionId: input.sessionId,
              errorMessage: errMsg,
              ...(input.messageKind ? { messageKind: input.messageKind } : {}),
            });
          } catch {}
        }
        throw normalizedErr;
      } finally {
        clearInjectedRuntimeIncidentIds(input.sessionId);
        if (
          clearActiveSkill(session, { onlyNonMethodology: true }) &&
          !isNativeEphemeralSession(session) &&
          session.projectPath
        ) {
          const transcriptPath = path.join(
            session.projectPath,
            WORKSPACE_DIRECTORY_NAME,
            'sessions',
            `${session.id}.jsonl`,
          );
          if (existsSync(transcriptPath)) {
            try {
              overwriteMessagesFile(session.projectPath, session.id, session.messages);
            } catch (clearPersistErr) {
              logger.warn(
                {
                  sessionId: session.id,
                  err:
                    clearPersistErr instanceof Error
                      ? clearPersistErr.message
                      : String(clearPersistErr),
                },
                'clearActiveSkill: failed to persist activeSkillCleared tombstone',
              );
            }
          }
        }
        if (turnCompletedNormally) scheduleBgWakeFlush(input.sessionId);
      }
    },
  };

  return { methods };
}
