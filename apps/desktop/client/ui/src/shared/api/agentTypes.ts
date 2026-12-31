import type {
  AgentRunPhaseEvent,
  BatchKind,
  BgTaskInitiator,
  ImageAttachment,
  ModelFallbackSwitchEvent,
  ModelRetryStatusEvent,
  ReadContextChoice,
  ReadContextQuestionRef,
  ReadOrdinalDomainOptions,
  RuntimeIncidentCardPayload,
  SessionTitleSource,
  SessionTrackScope,
  WorkbenchDiscussionPlanRef,
} from '@closure/shared-contracts';
import type { AgentBehaviorMode, AgentMode } from '../store/types';
import type {
  ChainModelSelectedData,
  ChainNodeArtifactData,
  ChainNodeDonePauseKind,
  ChainToolEventData,
} from '../store/chainStreamBuffer';
import type { Attachment } from '../types/attachment';

export type ModelFallbackEventData = ModelFallbackSwitchEvent & {
  nodeId?: string;
  role?: string;
  runId?: string;
  phase?: string;
};

export type AgentTurnUsage = {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type AgentTurnTiming = {
  ttftMs?: number;
  durationMs?: number;
  streamDurationMs?: number;
};

export type AgentMessageReference = Attachment | (ImageAttachment & { dataUrl?: string });

export type AgentMessage = {
  id: string;
  childSource?: { parentSessionId: string; childSessionId: string; role: string; depth: number };
  nativeEntryId?: string;
  turnRequestId?: string;
  nativeOutcome?: import('@closure/shared-contracts').AgentMessageNativeOutcome;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: Array<{ id: string; name: string; input: unknown }>;
  toolResults?: Array<{
    toolCallId?: string;
    toolId?: string;
    toolName?: string;
    output: string;
    metadata?: unknown;
  }>;
  references?: AgentMessageReference[];
  kind?:
    | 'intent_restate'
    | 'aborted_partial'
    | 'session_state_note'
    | 'methodology_nudge'
    | 'chain_completed_event'
    | 'bg_completed_event';
  reasoning?: string;
  streaming?: boolean;
  stalled?: boolean;
  streamingToolName?: string;
  settledHistory?: true;
  batchId?: string;
  batchKind?: BatchKind;
  generatedBy?: {
    keyId: string;
    modelId: string;
    reportedModelIds?: readonly string[];
    fallbackFrom?: Array<{ keyId: string; modelId: string; reason: string }>;
  };
  usage?: AgentTurnUsage;
  timing?: AgentTurnTiming;
  createdAt: number;
};

export type AgentSessionMeta = {
  id: string;
  title: string;
  titleSource?: SessionTitleSource;
  projectPath: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  permissionMode?: AgentMode;
  behaviorMode?: AgentBehaviorMode;
  sessionRole?: 'primary' | 'child' | 'fork';
  agentName?: string;
  parentId?: string;
  children?: string[];
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
};

export type ModelSelectedEventData = { keyId: string; modelId: string; sceneTag?: string };
export type AuthorQuestionCandidate = { headline: string; detail?: string; axisTag?: string };

export type AgentDeltaData = {
  messageId: string;
  channel: 'text' | 'reasoning' | 'tool';
  delta: string;
  toolName?: string;
};

export type BgTaskStatus = 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';
export type BgTaskNotify = 'toast' | 'wake' | 'silent';

export type BgTaskBase = {
  taskId: string;
  childSessionId: string;
  role: string;
  status: BgTaskStatus;
  error?: string;
  resumedBy?: BgTaskInitiator;
  autoResumeCount?: number;
};

export type AgentChildStreamEvent = {
  source: 'subagent' | 'skill';
  role: string;
  sessionId: string;
  depth: number;
  event:
    | {
        type: 'assistant';
        data: {
          id: string;
          content: string;
          nativeEntryId?: string;
          turnRequestId?: string;
          toolCalls?: unknown[];
          reasoning?: string;
          generatedBy?: AgentMessage['generatedBy'];
          usage?: AgentTurnUsage;
          timing?: AgentTurnTiming;
        };
      }
    | { type: 'tool'; data: { id: string; results: unknown[] } }
    | { type: 'delta'; data: AgentDeltaData }
    | { type: 'started'; data: Record<string, never> }
    | { type: 'model-fallback'; data: ModelFallbackEventData }
    | { type: 'model-selected'; data: ModelSelectedEventData }
    | { type: 'model_retry'; data: ModelRetryStatusEvent }
    | { type: 'child-done'; data: { status: 'completed' | 'aborted' | 'error'; error?: string } };
};

export type RefusalLadderStage = 'l1-same-model' | 'l2-tavern' | 'l3-fallback';

export type AgentStreamReplacedData = {
  messageId: string;
  stage: RefusalLadderStage;
  reason: string;
  attempt: number;
  maxAttempts: number;
};

export type AgentTurnRollbackData = {
  rollbackEntryIds: readonly string[];
  mode: 'full-readonly-turn' | 'post-write-tail';
  preservedWriteTools: readonly string[];
  nextStage: RefusalLadderStage;
};

export type AgentStreamEvent =
  | { type: 'chain-model-selected'; data: ChainModelSelectedData }
  | {
      type: 'assistant';
      data: {
        id: string;
        content: string;
        nativeEntryId?: string;
        turnRequestId?: string;
        toolCalls?: unknown[];
        kind?: 'intent_restate' | 'aborted_partial';
        reasoning?: string;
        batchId?: string;
        batchKind?: BatchKind;
        generatedBy?: AgentMessage['generatedBy'];
        usage?: AgentTurnUsage;
        timing?: AgentTurnTiming;
      };
    }
  | {
      type: 'tool';
      data: { id: string; results: unknown[]; batchId?: string; batchKind?: BatchKind };
    }
  | {
      type: 'confirm_required';
      data: {
        sessionId?: string;
        callId: string;
        name: string;
        input: unknown;
        createdAt?: number;
      };
    }
  | { type: 'done'; data: { status: string; usage?: AgentTurnUsage; timing?: AgentTurnTiming } }
  | { type: 'error'; data: { message: string } }
  | { type: 'child'; data: AgentChildStreamEvent }
  | { type: 'run-started'; data: { kind?: 'bg_completed_event' | 'chain_completed_event' } }
  | { type: 'compaction'; data: { compactedCount: number } }
  | { type: 'delta'; data: AgentDeltaData }
  | {
      type: 'chain-delta';
      data: {
        runId?: string;
        nodeId: string;
        role: string;
        phase?: string;
        channel?: 'text' | 'reasoning';
        messageId: string;
        delta: string;
        seq: number;
      };
    }
  | {
      type: 'chain-node-done';
      data: {
        runId?: string;
        nodeId: string;
        status: string;
        pauseKind?: ChainNodeDonePauseKind;
        error?: string;
        phaseLabel?: string;
      };
    }
  | { type: 'chain-node-artifact'; data: ChainNodeArtifactData }
  | { type: 'chain-tool'; data: ChainToolEventData }
  | { type: 'model-fallback'; data: ModelFallbackEventData }
  | {
      type: 'context-usage';
      data: { usedTokens: number; windowTokens: number | null; redlinePercent: number };
    }
  | {
      type: 'bridge-notice';
      data: {
        notice:
          | 'sendback'
          | 'sendback-missed'
          | 'soft-denied'
          | 'builtin-tool-started'
          | 'builtin-tool-denied'
          | 'skill-narrow-denied'
          | 'stall-nudged';
        toolName?: string;
      };
    }
  | {
      type: 'bg-update';
      data: BgTaskBase & { digest: string; notify: BgTaskNotify; startedAt: number };
    }
  | {
      type: 'bg:task';
      data: BgTaskBase & {
        parentSessionId?: string;
        digest?: string;
        promptDigest?: string;
        notify?: BgTaskNotify;
        startedAt?: number;
        updatedAt?: number;
      };
    }
  | {
      type: 'question_pending';
      data: {
        questionId: string;
        question: string;
        candidates?: AuthorQuestionCandidate[];
        projectPath: string;
        discussionPlan?: WorkbenchDiscussionPlanRef;
        ordinalDomains?: ReadOrdinalDomainOptions;
        readContextQuestion?: ReadContextQuestionRef;
        readContextChoices?: ReadContextChoice[];
      };
    }
  | {
      type: 'question_resolved';
      data: { questionId: string; projectPath: string; answered: boolean };
    }
  | {
      type: 'session-title-updated';
      data: {
        sessionId: string;
        title: string;
        titleSource: SessionTitleSource;
        projectPath?: string;
      };
    }
  | { type: 'model_retry'; data: ModelRetryStatusEvent }
  | { type: 'stream_replaced'; data: AgentStreamReplacedData }
  | { type: 'turn_rollback'; data: AgentTurnRollbackData }
  | { type: 'run_phase'; data: AgentRunPhaseEvent }
  | { type: 'runtime_incident_card'; card: RuntimeIncidentCardPayload };

export type TruncateSessionResult =
  { ok: true; removed: number } | { ok: false; reason: 'not-found' | 'running' | 'tool-activity' };

export type AgentBgTaskRecord = BgTaskBase & {
  parentSessionId: string;
  projectPath: string;
  promptDigest: string;
  prompt?: string;
  startedAt: number;
  updatedAt: number;
  interruptedAt?: number;
  resumedAt?: number;
  notify: BgTaskNotify;
  result?: { content: string };
  claimed?: boolean;
};

export type RawSessionMessage = AgentMessage & {
  images?: Array<{ path?: unknown; b64hash?: unknown; name?: unknown }>;
};
