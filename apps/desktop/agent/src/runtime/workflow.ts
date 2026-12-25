import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  PiNativeChapterCheckpointClaim,
  PiNativeChapterCheckpointRef,
  PiNativeOperationRef,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { getSession } from '../agent/session';
import { InMemoryArtifactStore } from '../artifact/store';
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
import type { NativeTurnReference, PendingQuestionState, ToolDefinition } from '../types';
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
import { persistSession } from './workflow/eventsAndGuards';
import { createNativeDialogueBridge } from './workflow/nativeDialogueBridge';
import { buildSessionAndQuestionMethods } from './workflow/sessionAndQuestionMethods';
import { createSessionAutoTitleController } from './workflow/sessionAutoTitleHelper';
import { createSkillAndCompactionRuntime } from './workflow/skillAndCompactionRuntime';
import type {
  BgWakeEntry,
  ResearchReportAttempts,
  ResearchReportOwner,
  ResearchReportRunner,
  SolverChildOrigin,
  SolverToolScope,
  WorkflowRuntimeContext,
  WorkflowRuntimeOptions,
} from './workflow/types/runtimeOptionsAndLeaderTypes';
import type { WorkflowRuntime } from './workflow/types/workflowRuntimeContract';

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
  ChainCompletedEventPayload,
  ContinuationSummary,
  CreateSessionInput,
  ExecuteSkillRequest,
  ExecuteSkillResponse,
  ManualCompactionOptions,
  MessageAttachment,
  MessageSelectionAnchor,
  MethodologyRecommendationReadOptions,
  RestoredContinuationResponse,
  SendMessageInput,
  StreamMessageInput,
} from './workflow/types/sessionInputTypes';
export type {
  BgPendingResultInfo,
  InterruptedTaskLeaderInfo,
  LiveAncestorLookup,
  MethodologyRecommendationMaintenance,
  WorkflowRuntimeOptions,
} from './workflow/types/runtimeOptionsAndLeaderTypes';
export type { WorkflowRuntime } from './workflow/types/workflowRuntimeContract';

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

export { _setAuthorProfilePathForTest } from './workflow/leaderMentionAndProfileLoaders';

export { buildCouncilProtocolSegment } from './workflow/systemPromptCouncilAndSkills';
export {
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

export function createWorkflowRuntime(options: WorkflowRuntimeOptions = {}): WorkflowRuntime {
  const generateImpl = options.generate ?? generate;
  const runState = options.runState ?? getDefaultRunStateStore();
  const permission = options.permission ?? createPermissionService();
  let subagents = options.subagents;
  const skillRegistry = options.skillRegistry ?? new SkillRegistry();
  const externalSkillRoots = options.externalSkillRoots ?? [];
  const artifactStore = options.artifactStore ?? new InMemoryArtifactStore();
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

  const autoTitle = createSessionAutoTitleController({
    options,
    generateImpl,
    runtimeEventPump,
  });

  const questionChannel = createQuestionChannel({
    emit: (sessionId, event) => runtimeEventPump?.(sessionId, event),
    persist: (sessionId, questions) => {
      const session = getSession(sessionId);
      if (!session) return;
      session.pendingQuestions = questions.length > 0 ? questions : undefined;
      persistSession(session);
    },
  });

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

  const sessionAndQuestionMethods = buildSessionAndQuestionMethods({
    ctx,
    emitSessionTitleUpdated: autoTitle.emitSessionTitleUpdated,
    abortAutoTitle: autoTitle.abortAutoTitle,
    rememberSweptPendingQuestions: childAndBg.rememberSweptPendingQuestions,
    takeSweptPendingQuestion: childAndBg.takeSweptPendingQuestion,
    landFallbackQuestionAnswer: childAndBg.landFallbackQuestionAnswer,
  });

  Object.assign(runtime, {
    ...sessionAndQuestionMethods,
    ...childAndBg.methods,
    ...skillAndCompaction.methods,
    ...dialogueStream.methods,
    async streamMessage(input: Parameters<WorkflowRuntime['streamMessage']>[0]) {
      autoTitle.maybeTriggerSessionAutoTitle(input);
      return dialogueStream.methods.streamMessage(input);
    },
    ...chapterOps.methods,
    ...chapterChain.methods,
    ...backfillAndReExtract.methods,
  });
  chapterEnhanced.registerEnhancedGoalRestorers();

  return runtime;
}
