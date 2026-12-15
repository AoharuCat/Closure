import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { balancedAskCategorySchema } from '@closure/shared-contracts';
import type {
  PiNativeChapterCheckpointClaim,
  PiNativeChapterCheckpointRef,
  PiNativeOperationRef,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  createSession,
  deleteSession,
  getSession,
  getSessionCapabilityMode,
  isNativeEphemeralSession,
  isValidParticipationGear,
  loadSession,
  registerSessionDeleteListener,
  sessionExistsOnDisk,
  truncateSessionFromMessage,
  updateSessionBehaviorMode,
  updateSessionCreationMode,
  updateSessionParticipationGear,
  updateSessionPermissionMode,
  updateSessionTitle,
} from '../agent/session';
import {
  generateAiSessionTitle,
  isEligibleForAutoTitle,
  resolveConfiguredSessionTitleModel,
  sanitizeFallbackSessionTitle,
} from '../agent/sessionAutoTitle';
import { listSessions } from '../agent/persistence';
import { InMemoryArtifactStore } from '../artifact/store';
import { logger } from '../logger';
import type {
  NativeChapterOperation,
  NativeChapterOperationInput,
} from '../nodes/native-chapter-operation';
import {
  buildLeaderPersonaSegment,
  CLOSURE_ENGINEER_TEMPLATE_PROMPT,
  getClosureEngineerTemplatePrompt,
  getLeaderPersonaProvider,
  readLeaderPersonaConfig,
  renderLeaderPersonaSegment,
  setLeaderPersonaProvider,
  type LeaderPersonaConfigInput,
  type LeaderPersonaContext,
  type LeaderPersonaProvider,
} from '../prompt/leaderPersona';
import { generate } from '../provider/ipc-provider';
import { SkillRegistry } from '../skill/runtime/registry';
import { toolInputJsonSchema } from '../tool/jsonSchema';
import { getCompactResidentToolDescription } from '../tool/progressiveDisclosure';
import type {
  AuthorAnswer,
  NativeTurnReference,
  PendingQuestionState,
  ToolDefinition,
} from '../types';
import { cancelBgTasksForChildSession, cancelBgTasksForParent } from './bgTasks';
import { createPermissionService } from './permission';
import { createQuestionChannel } from './questionChannel';
import { getDefaultRunStateStore } from './runState';
import { createSubagentRuntime, type SubagentRuntime } from './subagent';
import { createBackfillAndReExtractRuntime } from './workflow/backfillAndReExtractRuntime';
import { createChapterChainRuntime } from './workflow/chapterChainRuntime';
import { createChapterCheckpointsAndOperations } from './workflow/chapterCheckpointsAndOperations';
import { createChapterEnhancedAndRestorers } from './workflow/chapterEnhancedAndRestorers';
import { createChildAndBgRuntime } from './workflow/childAndBgRuntime';
import { createDialogueStreamRuntime } from './workflow/dialogueStreamRuntime';
import {
  collectChildDescendantIds,
  persistSession,
  releaseActiveChainGuardForSession,
} from './workflow/eventsAndGuards';
import { createNativeDialogueBridge } from './workflow/nativeDialogueBridge';
import { createSkillAndCompactionRuntime } from './workflow/skillAndCompactionRuntime';
import {
  VerifiedWorkbenchAuthorityAbsentError,
  type BgWakeEntry,
  type ResearchReportAttempts,
  type ResearchReportOwner,
  type ResearchReportRunner,
  type SolverChildOrigin,
  type SolverToolScope,
  type WorkflowRuntime,
  type WorkflowRuntimeContext,
  type WorkflowRuntimeOptions,
} from './workflow/types';

export {
  buildLeaderPersonaSegment,
  CLOSURE_ENGINEER_TEMPLATE_PROMPT,
  getClosureEngineerTemplatePrompt,
  getLeaderPersonaProvider,
  readLeaderPersonaConfig,
  renderLeaderPersonaSegment,
  setLeaderPersonaProvider,
  type LeaderPersonaConfigInput,
  type LeaderPersonaContext,
  type LeaderPersonaProvider,
};

export type {
  BgCompletedEventInfo,
  BgPendingResultInfo,
  ChainCompletedEventPayload,
  ContinuationSummary,
  CreateSessionInput,
  ExecuteSkillRequest,
  ExecuteSkillResponse,
  InterruptedTaskLeaderInfo,
  LiveAncestorLookup,
  ManualCompactionOptions,
  MessageAttachment,
  MessageSelectionAnchor,
  MethodologyRecommendationMaintenance,
  MethodologyRecommendationReadOptions,
  RestoredContinuationResponse,
  SendMessageInput,
  StreamMessageInput,
  WorkflowRuntime,
  WorkflowRuntimeOptions,
} from './workflow/types';

export {
  __resetActiveChainGuard,
  __resetChainNodeSeqCounters,
  deriveSentinelPauseKind,
  isSessionNotFoundError,
  renderBgCompletedAggregateEventMessage,
  renderBgCompletedEventMessage,
  renderChainCompletedEventMessage,
  resolveChildAncestorGate,
} from './workflow/eventsAndGuards';

export {
  createUserMessage,
  formatAttachmentTimestamp,
  renderAttachmentsIntoContent,
} from './workflow/messagesAndAttachments';

export { _setAuthorProfilePathForTest } from './workflow/leaderContextLoaders';

export {
  buildCouncilProtocolSegment,
  buildMainRunConfig,
  buildRuntimeSystemPrompt,
  DEFAULT_CLOSURE_PROMPT,
} from './workflow/systemPrompt';

/** ToolDefinition → PiNativeToolSpec（toolInputJsonSchema 单源编译，常驻工具优先紧凑描述减轻 ACP 压缩压力）。 */
export const projectToolSpecForNative = (tool: ToolDefinition): PiNativeToolSpec => {
  const schema = toolInputJsonSchema(tool.parameters);
  const description = getCompactResidentToolDescription(tool.id, tool.description);
  return { id: tool.id, description, parametersJson: schema };
};

function isShowcaseSandboxProjectPath(projectPath: string): boolean {
  const normalized = projectPath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  return (
    segments.includes('00000') || normalized.includes('showcase-sandbox/magical-girl-rice-shower')
  );
}

export function createWorkflowRuntime(options: WorkflowRuntimeOptions = {}): WorkflowRuntime {
  const generateImpl = options.generate ?? generate;
  const runState = options.runState ?? getDefaultRunStateStore();
  const permission = options.permission ?? createPermissionService();
  let subagents = options.subagents;
  const skillRegistry = options.skillRegistry ?? new SkillRegistry();
  const externalSkillRoots = options.externalSkillRoots ?? [];
  const artifactStore = options.artifactStore ?? new InMemoryArtifactStore();
  // dogfood R2 #93：notifyLeaderChainCompleted 幂等记账（sessionId → 最近已回注 runId）。
  const notifiedChainRunIds = new Map<string, string>();
  const runtimeEventPump = options.onRuntimeEvent;
  const nativeDialogue = options.nativeDialogue;
  const planWorldBackfillOpt = options.planWorldBackfill;
  const publishWorldGenerationOpt = options.publishWorldGeneration;
  const resolveLeaderPersonaOpt = options.resolveLeaderPersona;
  const chapterOperations = new Map<string, NativeChapterOperation>();
  const chapterCheckpointRefs = new Map<string, PiNativeChapterCheckpointRef>();
  const chapterCheckpointClaims = new Map<string, PiNativeChapterCheckpointClaim>();
  const chapterAuthorReplans = new Map<string, { runId: string; brief: unknown }>();
  const chapterOperationControls = new Map<string, NativeChapterOperationInput>();
  const inFlightChainSessions = new Set<string>();
  const solverToolScopes = new Map<string, SolverToolScope>();
  const solverDispatch = new AsyncLocalStorage<{
    readonly sessionId: string;
    readonly origin: SolverChildOrigin;
  }>();
  const researchReportDispatch = new AsyncLocalStorage<{
    readonly original: NativeTurnReference;
    readonly owner: ResearchReportOwner;
    readonly tools: Omit<ResearchReportRunner, 'normal'>;
  }>();
  const researchReportAttempt = new AsyncLocalStorage<{
    readonly owner: ResearchReportOwner;
    readonly attempts: ResearchReportAttempts;
    active: boolean;
    lastOperation?: PiNativeOperationRef;
  }>();
  const sweptPendingQuestionsBySession = new Map<string, Map<string, PendingQuestionState>>();
  const notifiedBgTaskIds = new Set<string>();
  const bgWakeQueues = new Map<string, BgWakeEntry[]>();
  const bgWakeFlushChain = new Map<string, Promise<void>>();
  const inFlightAutoTitleControllers = new Map<string, AbortController>();

  const emitSessionTitleUpdated = (
    sessionId: string,
    title: string,
    titleSource: 'fallback' | 'auto' | 'manual',
    projectPath: string,
    fallbackSendEvent?: (event: import('../types').RuntimeStreamEvent) => void,
  ): void => {
    const payload: import('../types').RuntimeStreamEvent = {
      type: 'session-title-updated',
      data: { sessionId, title, titleSource, projectPath },
    };
    if (runtimeEventPump) {
      runtimeEventPump(sessionId, payload);
    } else {
      fallbackSendEvent?.(payload);
    }
  };

  const maybeTriggerSessionAutoTitle = (
    input: import('./workflow/types').StreamMessageInput,
  ): void => {
    if (
      input.messageKind !== undefined ||
      input.resumeTurn !== undefined ||
      input.recoveredAuthorQuestion !== undefined ||
      input.childRoundTarget !== undefined
    ) {
      return;
    }
    const session = getSession(input.sessionId);
    if (!session || isNativeEphemeralSession(session)) return;
    if (!isEligibleForAutoTitle(session)) return;

    const fallbackTitle = sanitizeFallbackSessionTitle(input.content);
    if (!fallbackTitle) return;

    const sessionId = session.id;
    const projectPath = session.projectPath;
    const isSandbox = isShowcaseSandboxProjectPath(projectPath);

    // Stage 1 (synchronous, zero-blocking): persist cleaned fallback title immediately.
    try {
      const stage1 = updateSessionTitle(sessionId, fallbackTitle, 'fallback', {
        persist: !isSandbox,
      });
      if (!stage1.updated) return;
      emitSessionTitleUpdated(sessionId, stage1.title, 'fallback', projectPath, input.sendEvent);
    } catch (err) {
      logger.debug(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'session auto-title stage 1 skipped',
      );
      return;
    }

    // Stage 2 (fire-and-forget async): refine short title with lightweight non-CLI HTTP model.
    if (isSandbox) return;
    const resolveModelFn = options.resolveSessionTitleModel ?? resolveConfiguredSessionTitleModel;
    const candidate = resolveModelFn();
    if (!candidate) return;

    inFlightAutoTitleControllers.get(sessionId)?.abort();
    const controller = new AbortController();
    inFlightAutoTitleControllers.set(sessionId, controller);
    let deleted = false;
    const offDelete = registerSessionDeleteListener((deletedId) => {
      if (deletedId === sessionId) {
        deleted = true;
        controller.abort();
      }
    });

    void (async () => {
      try {
        const aiTitle = await generateAiSessionTitle({
          sessionId,
          rawUserContent: input.content,
          modelRef: candidate.ref,
          generateImpl,
          signal: controller.signal,
        });
        if (!aiTitle || deleted || controller.signal.aborted) return;

        // Atomic post-await guard: never resurrect deleted sessions or overwrite manual/auto locks.
        let current = getSession(sessionId);
        if (!current) {
          if (!sessionExistsOnDisk(projectPath, sessionId)) return;
          current = loadSession(sessionId, projectPath);
        }
        if (!current || current.projectPath !== projectPath) return;
        if (current.titleSource === 'manual' || current.titleSource === 'auto') return;

        const stage2 = updateSessionTitle(sessionId, aiTitle, 'auto');
        if (stage2.updated) {
          emitSessionTitleUpdated(sessionId, stage2.title, 'auto', projectPath, input.sendEvent);
        }
      } catch (err) {
        logger.debug(
          { sessionId, err: err instanceof Error ? err.message : String(err) },
          'session auto-title stage 2 skipped',
        );
      } finally {
        offDelete();
        if (inFlightAutoTitleControllers.get(sessionId) === controller) {
          inFlightAutoTitleControllers.delete(sessionId);
        }
      }
    })();
  };

  const questionChannel = createQuestionChannel({
    emit: (sessionId, event) => runtimeEventPump?.(sessionId, event),
    persist: (sessionId, questions) => {
      const session = getSession(sessionId);
      if (!session) return;
      session.pendingQuestions = questions.length > 0 ? questions : undefined;
      persistSession(session);
    },
  });

  // Pre-allocate the facade reference so all Layer 2 subsystem closures capture the exact same
  // runtime instance; Object.assign populates all 78 methods before any method or restorer executes.
  const runtime = {} as WorkflowRuntime;

  const ensureSubagents = (): SubagentRuntime => {
    if (!subagents) {
      subagents = createSubagentRuntime({
        runtime,
        narrowPermission: () => permission,
        runState,
      });
    }
    return subagents;
  };

  const ctx: WorkflowRuntimeContext = {
    options,
    generateImpl,
    runState,
    permission,
    ensureSubagents,
    skillRegistry,
    externalSkillRoots,
    artifactStore,
    notifiedChainRunIds,
    runtimeEventPump,
    nativeDialogue,
    planWorldBackfillOpt,
    publishWorldGenerationOpt,
    resolveLeaderPersonaOpt,
    chapterOperations,
    chapterCheckpointRefs,
    chapterCheckpointClaims,
    chapterAuthorReplans,
    chapterOperationControls,
    inFlightChainSessions,
    solverToolScopes,
    solverDispatch,
    researchReportDispatch,
    researchReportAttempt,
    questionChannel,
    sweptPendingQuestionsBySession,
    notifiedBgTaskIds,
    bgWakeQueues,
    bgWakeFlushChain,
    projectToolSpecForNative,
    runtime,
  };

  const bridge = createNativeDialogueBridge(ctx);
  const childAndBg = createChildAndBgRuntime(ctx, bridge);
  const skillAndCompaction = createSkillAndCompactionRuntime(ctx, bridge, childAndBg);
  const dialogueStream = createDialogueStreamRuntime(ctx, bridge, childAndBg);
  const chapterOps = createChapterCheckpointsAndOperations(ctx, bridge);
  const chapterEnhanced = createChapterEnhancedAndRestorers(ctx, bridge, chapterOps);
  const chapterChain = createChapterChainRuntime(ctx, bridge, chapterOps, chapterEnhanced);
  const backfillAndReExtract = createBackfillAndReExtractRuntime(ctx);

  const { rememberSweptPendingQuestions, takeSweptPendingQuestion, landFallbackQuestionAnswer } =
    childAndBg;

  const assembled: WorkflowRuntime = {
    createSession(input) {
      const isSandbox = isShowcaseSandboxProjectPath(input.projectPath);
      const requestedMode = isSandbox ? 'discussion' : (input.mode ?? 'execution');
      const session = createSession({
        id: input.id,
        agentName: input.agentName,
        projectPath: input.projectPath,
        permissionMode: requestedMode,
        trackScope: isSandbox ? 'public' : input.trackScope,
        boundChapterId: input.boundChapterId,
        behaviorMode: input.behaviorMode,
        participationGear: input.participationGear,
        creationMode: input.creationMode,
      });
      if (
        !isSandbox &&
        requestedMode === 'execution' &&
        session.capabilityMode !== 'readonly' &&
        session.capabilityMode !== 'discuss'
      ) {
        updateSessionPermissionMode(session.id, 'execution');
      }
      return session;
    },

    getSession(id, projectPath) {
      const cached = getSession(id);
      if (cached) {
        return projectPath && cached.projectPath !== projectPath ? undefined : cached;
      }
      if (!projectPath) return undefined;
      const restored = loadSession(id, projectPath);
      // 9.3 D10 断点恢复：重载带出待答提问 → 重发 question_pending（UI 重显卡）。仅重载路径发
      // 一次——进程内缓存命中不重发（活跃提问的实时事件已在 run 期间发过，重复发 = 双卡）。
      if (restored?.pendingQuestions?.length) {
        for (const question of restored.pendingQuestions) {
          runtimeEventPump?.(id, {
            type: 'question_pending',
            data: {
              questionId: question.questionId,
              question: question.question,
              ...(question.readContextChoices !== undefined
                ? { readContextChoices: question.readContextChoices }
                : {}),
              ...(question.ordinalDomains !== undefined
                ? { ordinalDomains: question.ordinalDomains }
                : {}),
              ...(question.readContextQuestion !== undefined
                ? { readContextQuestion: question.readContextQuestion }
                : {}),
              ...(question.candidates ? { candidates: question.candidates } : {}),
              projectPath: restored.projectPath,
            },
          });
        }
      }
      return restored;
    },

    async refreshWorkbenchAuthority(id) {
      const session = getSession(id);
      if (!session || !nativeDialogue?.readNativeWorkbench)
        throw new Error('workbench-authority-projection-unavailable');
      const isSandbox = isShowcaseSandboxProjectPath(session.projectPath);
      const isReadonlySession =
        session.permissionMode === 'readonly' ||
        session.capabilityMode === 'readonly' ||
        getSessionCapabilityMode(id) === 'readonly';
      let authority = await nativeDialogue.readNativeWorkbench({
        projectPath: session.projectPath,
        sessionId: id,
      });
      const setModePort = (
        nativeDialogue as {
          setNativeWorkbenchMode?: (input: {
            projectPath: string;
            sessionId: string;
            state: 'discussion' | 'execution';
          }) => Promise<import('@closure/shared-contracts').WorkbenchAuthority>;
        }
      ).setNativeWorkbenchMode;
      if (
        (authority === undefined ||
          (authority !== null && authority.revision === 0 && authority.state === 'discussion')) &&
        !isSandbox &&
        !isReadonlySession &&
        session.permissionMode === 'execution' &&
        setModePort !== undefined
      ) {
        authority = await setModePort({
          projectPath: session.projectPath,
          sessionId: id,
          state: 'execution',
        });
      }
      if (authority === undefined) throw new VerifiedWorkbenchAuthorityAbsentError();
      if (!authority || authority.sessionId !== id)
        throw new Error('workbench-authority-projection-owner-mismatch');
      // 单调只读守恒 + 示范书沙盒防升权：
      // readonly 会话严禁覆盖/抹除只读锁；示范书沙盒严禁借 authority.state === 'execution' 升权。
      if (isReadonlySession) {
        updateSessionPermissionMode(id, 'readonly');
        return authority.state === 'execution'
          ? { ...authority, state: 'discussion', grant: undefined }
          : authority;
      }
      if (isSandbox && authority.state === 'execution') {
        updateSessionPermissionMode(id, 'discussion');
        return { ...authority, state: 'discussion', grant: undefined };
      }
      updateSessionPermissionMode(id, authority.state);
      return authority;
    },

    setSessionPermissionMode(id, mode) {
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      if (mode !== 'discussion' && mode !== 'execution') return false;
      if (
        session.permissionMode === 'readonly' ||
        session.capabilityMode === 'readonly' ||
        getSessionCapabilityMode(id) === 'readonly'
      ) {
        return false;
      }
      if (mode === 'execution' && isShowcaseSandboxProjectPath(session.projectPath)) return false;
      updateSessionPermissionMode(id, mode);
      return true;
    },

    setSessionBehaviorMode(id, behaviorMode) {
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionBehaviorMode(id, behaviorMode);
      return true;
    },

    setSessionCreationMode(id, creationMode) {
      if (typeof creationMode !== 'boolean') return false;
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionCreationMode(id, creationMode);
      return true;
    },

    setSessionParticipationGear(id, gear, gearOptions) {
      if (!isValidParticipationGear(gear)) return false;
      if (
        gearOptions?.balancedAskCategories !== undefined &&
        (gearOptions.balancedAskCategories.length < 1 ||
          !gearOptions.balancedAskCategories.every(
            (c) => balancedAskCategorySchema.safeParse(c).success,
          ))
      ) {
        return false;
      }
      if (
        gearOptions?.trustAdjudication !== undefined &&
        typeof gearOptions.trustAdjudication !== 'boolean'
      ) {
        return false;
      }
      const session = getSession(id);
      if (!session || session.status === 'running') return false;
      updateSessionParticipationGear(id, gear, gearOptions);
      return true;
    },

    listSessions(projectPath) {
      if (!projectPath) return { sessions: [] };
      return { sessions: listSessions(projectPath) };
    },

    renameSession(id, title, projectPath) {
      if (!getSession(id) && projectPath) {
        loadSession(id, projectPath);
      }
      inFlightAutoTitleControllers.get(id)?.abort();
      inFlightAutoTitleControllers.delete(id);
      const result = updateSessionTitle(id, title, 'manual');
      if (!result.updated) {
        return {
          ok: false,
          reason: result.reason === 'invalid-title' ? 'invalid-title' : 'not-found',
        };
      }
      emitSessionTitleUpdated(id, result.title, 'manual', result.session.projectPath);
      return { ok: true, sessionId: id, title: result.title, titleSource: 'manual' };
    },

    deleteSession(id, projectPath, opts) {
      if (!getSession(id) && projectPath) loadSession(id, projectPath);
      cancelBgTasksForParent(id);
      cancelBgTasksForChildSession(id);
      questionChannel.abortSession(id);
      releaseActiveChainGuardForSession(id);
      const deletedDescendants: string[] = [];
      if (opts?.cascadeChildren && projectPath) {
        let descendantIds: string[] = [];
        try {
          descendantIds = collectChildDescendantIds(id, listSessions(projectPath));
        } catch (err) {
          logger.warn(
            { sessionId: id, projectPath, err: err instanceof Error ? err.message : String(err) },
            'deleteSession cascade: descendant enumeration failed — degrading to single delete',
          );
        }
        for (const descendantId of descendantIds) {
          try {
            deletedDescendants.push(...runtime.deleteSession(descendantId, projectPath).deleted);
          } catch (err) {
            logger.warn(
              {
                sessionId: id,
                descendantId,
                projectPath,
                err: err instanceof Error ? err.message : String(err),
              },
              'deleteSession cascade: descendant delete failed — continuing with remaining descendants',
            );
          }
        }
      }
      const removedSelf = deleteSession(id);
      return { deleted: removedSelf ? [id, ...deletedDescendants] : deletedDescendants };
    },

    listChildDescendants(id, projectPath) {
      if (!projectPath) return [];
      return collectChildDescendantIds(id, listSessions(projectPath));
    },

    truncateSessionFromMessage(id, messageId) {
      if (!getSession(id)) return { ok: false, reason: 'not-found' };
      return truncateSessionFromMessage(id, messageId);
    },

    getRunState(sessionId) {
      return runState.getSnapshot(sessionId);
    },

    abortRun(sessionId) {
      questionChannel.abortSession(sessionId);
      void chapterOperations
        .get(sessionId)
        ?.cancel('author aborted chapter chain')
        .catch((err) => {
          logger.error({ sessionId, err }, 'native chapter operation cancellation failed');
        });
      return runState.abortRun(sessionId);
    },

    registerPendingConfirmation(sessionId, toolName, input) {
      const result = permission.evaluate({ sessionId, toolName, input });
      if (result.action !== 'ask') {
        throw new Error(`tool "${toolName}" did not produce a pending confirmation`);
      }
      return result.pending;
    },

    getPendingConfirmation(sessionId) {
      return permission.getPending(sessionId);
    },

    resolveConfirmation(sessionId, callId, approved) {
      return permission.resolvePending(sessionId, callId, approved);
    },

    registerPendingQuestion(sessionId, input) {
      const session = getSession(sessionId);
      if (!session) {
        throw new Error(`session "${sessionId}" not found`);
      }
      const state: PendingQuestionState = {
        sessionId,
        questionId: randomUUID(),
        question: input.question,
        ...(input.candidates ? { candidates: input.candidates } : {}),
        projectPath: session.projectPath,
        createdAt: Date.now(),
      };
      questionChannel.register(sessionId, state, undefined);
      return state;
    },

    resolveQuestion(
      sessionId,
      questionId,
      answer,
      projectPath,
    ): AuthorAnswer & { fallback?: boolean } {
      const recoverySession =
        getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
      const recovered = recoverySession?.pendingQuestions?.find(
        (question) => question.questionId === questionId && question.nativeRecovery !== undefined,
      );
      if (recoverySession && recovered) {
        // Never resolve/register the extinct tool promise. The new author fact keeps its source locators.
        const resolved = landFallbackQuestionAnswer(sessionId, recovered, answer);
        recoverySession.pendingQuestions = recoverySession.pendingQuestions?.filter(
          (question) => question.questionId !== questionId,
        );
        if (!recoverySession.pendingQuestions?.length) recoverySession.pendingQuestions = undefined;
        persistSession(recoverySession);
        return resolved;
      }
      try {
        return questionChannel.resolve(sessionId, questionId, answer);
      } catch (err) {
        const session =
          getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
        const pendingQuestions = session?.pendingQuestions;
        const pendingQuestion = pendingQuestions?.find(
          (question) => question.questionId === questionId,
        );
        if (!session || !pendingQuestions || !pendingQuestion) {
          const swept = takeSweptPendingQuestion(sessionId, questionId);
          if (swept !== undefined) {
            return landFallbackQuestionAnswer(sessionId, swept, answer);
          }
          throw err;
        }
        session.pendingQuestions = pendingQuestions.filter(
          (question) => question.questionId !== questionId,
        );
        if (session.pendingQuestions.length === 0) session.pendingQuestions = undefined;
        persistSession(session);
        return landFallbackQuestionAnswer(sessionId, pendingQuestion, answer);
      }
    },

    listPendingQuestions(sessionId, projectPath) {
      const pending = questionChannel.listPending(sessionId);
      if (pending.length > 0) return pending;
      const session =
        getSession(sessionId) ?? (projectPath ? loadSession(sessionId, projectPath) : undefined);
      return session?.pendingQuestions ?? [];
    },

    questionChannel,

    abortPendingQuestions(sessionId) {
      rememberSweptPendingQuestions(sessionId);
      questionChannel.abortSession(sessionId);
    },

    async dispatchDeepCardBoard(input) {
      if (!nativeDialogue?.dispatchDeepCardBoard) return undefined;
      return nativeDialogue.dispatchDeepCardBoard(input);
    },

    async consultCompletedCard(input) {
      if (!nativeDialogue?.consultCompletedCard) return undefined;
      return nativeDialogue.consultCompletedCard(input);
    },

    ...childAndBg.methods,
    ...skillAndCompaction.methods,
    ...dialogueStream.methods,
    async streamMessage(input) {
      maybeTriggerSessionAutoTitle(input);
      return dialogueStream.methods.streamMessage(input);
    },
    ...chapterOps.methods,
    ...chapterChain.methods,
    ...backfillAndReExtract.methods,
  };

  Object.assign(runtime, assembled);
  chapterEnhanced.registerEnhancedGoalRestorers();

  return runtime;
}
