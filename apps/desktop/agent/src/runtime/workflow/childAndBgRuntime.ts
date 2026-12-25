import { randomUUID } from 'node:crypto';
import { getSession, addMessage } from '../../agent/session';
import { logger } from '../../logger';
import { SessionRunAlreadyActiveError } from '../runState';
import { recoveredAuthorQuestionRequestId } from '@closure/shared-contracts';
import { type AuthorAnswer, type PendingQuestionState, type RuntimeStreamEvent } from '../../types';
import { renderChainCompletedEventMessage } from './eventsAndGuards';
import { drainBgWakeQueueEntries, enqueueBgWakeEntry } from './bgWakeQueueHelpers';
import { registerLiveInquiryTreeProvider } from './sessionStateProvidersAndRadar';
import {
  dispatchLeaderWakeupEvent,
  resetAwaitingAuthorWakeGate,
  type LeaderWakeupEventInput,
} from './leaderWakeupQueue';
import { buildLeaderMilestoneDedupeKey } from './childReadonlyGuards';
import { createRunPlainChildAgent } from './childPlainAgentRunner';
import { createRunChildAgentWithExplicitSystem } from './childExplicitSystemRunner';
import { createChildBgDispatchMethods } from './childBgDispatchMethods';
import { createRunAgentWithExplicitSystemMethod } from './childExplicitDispatchMethod';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { BgCompletedEventInfo, ChainCompletedEventPayload } from './types/sessionInputTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChildAndBgRuntime(ctx: WorkflowRuntimeContext, bridge: NativeDialogueBridge) {
  const {
    options,
    runState,
    ensureSubagents,
    notifiedChainRunIds,
    runtimeEventPump,
    questionChannel,
    sweptPendingQuestionsBySession,
    notifiedBgTaskIds,
    bgWakeQueues,
    bgWakeFlushChain,
    runtime,
  } = ctx;
  if (options.getLiveInquiryTreeSummary) {
    registerLiveInquiryTreeProvider(options.getLiveInquiryTreeSummary);
  }

  const SWEPT_PENDING_SESSIONS_CAP = 32;

  const rememberSweptPendingQuestions = (sessionId: string): void => {
    const pending = questionChannel.listPending(sessionId);
    if (pending.length === 0) {
      sweptPendingQuestionsBySession.delete(sessionId);
      return;
    }
    sweptPendingQuestionsBySession.set(
      sessionId,
      new Map(pending.map((question) => [question.questionId, question])),
    );
    if (sweptPendingQuestionsBySession.size > SWEPT_PENDING_SESSIONS_CAP) {
      const oldest = sweptPendingQuestionsBySession.keys().next().value;
      if (oldest !== undefined) sweptPendingQuestionsBySession.delete(oldest);
    }
  };

  const takeSweptPendingQuestion = (
    sessionId: string,
    questionId: string,
  ): PendingQuestionState | undefined => {
    const snapshot = sweptPendingQuestionsBySession.get(sessionId);
    const swept = snapshot?.get(questionId);
    if (snapshot === undefined || swept === undefined) return undefined;
    snapshot.delete(questionId);
    if (snapshot.size === 0) sweptPendingQuestionsBySession.delete(sessionId);
    return swept;
  };

  /** Fallback answer persistence when a pending question was swept before answering. */
  const landFallbackQuestionAnswer = (
    sessionId: string,
    question: PendingQuestionState,
    answer: AuthorAnswer,
  ): AuthorAnswer & { fallback: boolean } => {
    if (answer.kind === 'candidate' || answer.kind === 'write') {
      const answerText =
        answer.kind === 'candidate'
          ? `选择了候选 ${answer.index}：「${answer.text}」`
          : answer.text;
      const content = `作者对提问的回答：「${question.question}」→ ${answerText}`;
      const id =
        question.nativeRecovery === undefined
          ? randomUUID()
          : recoveredAuthorQuestionRequestId(question.nativeRecovery.reference);
      const existing = getSession(sessionId)?.messages.find((message) => message.id === id);
      if (existing) {
        if (
          existing.role !== 'user' ||
          existing.content !== content ||
          JSON.stringify(existing.nativeRecovery) !== JSON.stringify(question.nativeRecovery)
        ) {
          throw new Error('native-question-answer-conflict');
        }
      } else
        addMessage(sessionId, {
          id,
          role: 'user',
          content,
          createdAt: Date.now(),
          ...(question.nativeRecovery === undefined
            ? {}
            : { nativeRecovery: structuredClone(question.nativeRecovery) }),
        });
    }
    runtimeEventPump?.(sessionId, {
      type: 'question_resolved',
      data: {
        questionId: question.questionId,
        projectPath: question.projectPath,
        answered: answer.kind !== 'aborted',
      },
    });
    return { ...answer, fallback: true };
  };

  (
    runtime as WorkflowRuntime & {
      resetAwaitingAuthorWakeGate?: typeof resetAwaitingAuthorWakeGate;
    }
  ).resetAwaitingAuthorWakeGate = resetAwaitingAuthorWakeGate;

  function enqueueBgWake(
    sessionId: string,
    info: BgCompletedEventInfo,
    userContent: string,
    milestone?: NonNullable<LeaderWakeupEventInput['milestone']>,
  ): void {
    enqueueBgWakeEntry(bgWakeQueues, sessionId, info, userContent, milestone);
  }

  function scheduleBgWakeFlush(sessionId: string): void {
    const prev = bgWakeFlushChain.get(sessionId) ?? Promise.resolve();
    const job = prev.then(() => drainBgWakeQueue(sessionId));
    bgWakeFlushChain.set(sessionId, job);
    void job.catch((err: unknown) => {
      logger.warn(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'bg wake flush chain failed (defensive)',
      );
    });
    void job.then(
      () => {
        if (bgWakeFlushChain.get(sessionId) === job) bgWakeFlushChain.delete(sessionId);
      },
      () => {
        if (bgWakeFlushChain.get(sessionId) === job) bgWakeFlushChain.delete(sessionId);
      },
    );
  }

  async function drainBgWakeQueue(sessionId: string): Promise<void> {
    await drainBgWakeQueueEntries({
      sessionId,
      bgWakeQueues,
      isSessionRunning: (sid) => runState.getSnapshot(sid)?.status === 'running',
      runLeaderEventTurn,
    });
  }

  async function runLeaderEventTurn(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      logMeta?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    return (await runLeaderEventTurnDetailed(sessionId, input)).delivered;
  }

  async function runLeaderEventTurnDetailed(
    sessionId: string,
    input: {
      kind: 'chain_completed_event' | 'bg_completed_event';
      userContent: string;
      logMeta?: Record<string, unknown>;
    },
  ): Promise<{ delivered: boolean; leaderBusy: boolean; projectRunActive: boolean }> {
    try {
      const session = getSession(sessionId);
      const abortController = new AbortController();
      const sendEvent = (event: RuntimeStreamEvent) => runtimeEventPump?.(sessionId, event);
      const executeStream = (overrides?: {
        readonly runPlan?: { readonly planId: string };
        readonly abortSignal?: AbortSignal;
      }) =>
        runtime.streamMessage({
          sessionId,
          content: input.userContent,
          abortSignal: overrides?.abortSignal ?? abortController.signal,
          sendEvent,
          messageKind: input.kind,
          ...(overrides?.runPlan !== undefined ? { runPlan: overrides.runPlan } : {}),
        });
      if (options.runLeaderEventTurn) {
        await options.runLeaderEventTurn({
          sessionId,
          projectPath: session?.projectPath,
          kind: input.kind,
          content: input.userContent,
          abortController,
          sendEvent,
          executeStream,
        });
      } else {
        await executeStream();
      }
      return { delivered: true, leaderBusy: false, projectRunActive: false };
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      const projectRunActive = errMessage.includes('project_run_active');
      const leaderBusy =
        !projectRunActive &&
        (err instanceof SessionRunAlreadyActiveError ||
          (err instanceof Error && err.name === 'SessionRunAlreadyActiveError'));
      logger.warn(
        {
          sessionId,
          kind: input.kind,
          ...(input.logMeta ?? {}),
          leaderBusy,
          projectRunActive,
          err: errMessage,
        },
        'notifyLeaderEvent: leader report turn failed (deliverable already available to UI via its own channel)',
      );
      return { delivered: false, leaderBusy, projectRunActive };
    }
  }

  const runChildAgent = createRunPlainChildAgent(ctx, bridge);
  const runChildAgentWithExplicitSystem = createRunChildAgentWithExplicitSystem(ctx, bridge);
  const bgMethods = createChildBgDispatchMethods(ctx, bridge, runChildAgent);
  const explicitDispatch = createRunAgentWithExplicitSystemMethod(
    ctx,
    bridge,
    runChildAgentWithExplicitSystem,
  );

  const methods: Pick<
    WorkflowRuntime,
    | 'dispatchSubagent'
    | 'runSubagent'
    | 'runSubagentBackground'
    | 'resumeBgTask'
    | 'runResearchReport'
    | 'runAgentWithExplicitSystem'
    | 'notifyLeaderChainCompleted'
    | 'notifyLeaderEvent'
  > = {
    async dispatchSubagent(input) {
      return ensureSubagents().dispatch(input);
    },

    async runSubagent(parentSessionId, role, prompt, subOptions) {
      const abort = subOptions?.abort ?? new AbortController().signal;
      const spawnDepth = (subOptions?.spawnDepth ?? 0) + 1;
      const emitChildEvent = subOptions?.emitChildEvent;
      const dispatched = await runtime.dispatchSubagent({
        parentSessionId,
        role,
        prompt,
        complete: async ({ session: childSession, prompt: taskPrompt, role: childRole }) => {
          return runChildAgent(childSession, childRole, taskPrompt, {
            abort,
            spawnDepth,
            emitChildEvent,
            source: 'subagent',
          });
        },
      });
      return { content: dispatched.result.content };
    },

    ...bgMethods,
    ...explicitDispatch,

    async notifyLeaderChainCompleted(
      sessionId: string,
      payload: ChainCompletedEventPayload,
    ): Promise<boolean> {
      const effectiveProjectPath =
        payload.projectPath?.trim() || getSession(sessionId)?.projectPath;
      return runtime.notifyLeaderEvent(sessionId, {
        kind: 'chain_completed_event',
        userContent: renderChainCompletedEventMessage(payload),
        dedupeKey: payload.runId,
        ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
        logMeta: {
          runId: payload.runId,
          route: payload.routeDecision,
          persisted: payload.chapterPersisted === true,
          ...(effectiveProjectPath ? { projectPath: effectiveProjectPath } : {}),
        },
      });
    },

    async notifyLeaderEvent(targetSessionId, input) {
      return dispatchLeaderWakeupEvent(targetSessionId, input, {
        resolveOrLoadSessionForWakeup: options.resolveOrLoadSessionForWakeup,
        notifiedChainRunIds,
        notifiedBgTaskIds,
        isSessionRunning: (sid, s) =>
          s.status === 'running' || runState.getSnapshot(sid)?.status === 'running',
        emitMilestone: (sid, milestone) => {
          runtimeEventPump?.(sid, { type: 'inquiry_milestone', data: milestone });
        },
        enqueueBgWake,
        scheduleBgWakeFlush,
        runLeaderEventTurnDetailed,
        buildMilestoneDedupeKey: (milestone) =>
          buildLeaderMilestoneDedupeKey({
            runId: milestone.runId,
            eventKind: milestone.eventKind,
            nodeId: milestone.nodeId,
            revision: milestone.revision,
          }),
      });
    },
  };

  return {
    rememberSweptPendingQuestions,
    takeSweptPendingQuestion,
    landFallbackQuestionAnswer,
    scheduleBgWakeFlush,
    runChildAgent,
    runChildAgentWithExplicitSystem,
    methods,
  };
}

export type ChildAndBgRuntime = ReturnType<typeof createChildAndBgRuntime>;
