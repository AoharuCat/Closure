import type {
  AgentBehaviorMode,
  ChapterCheckpointProfile,
  ParticipationGear,
  PiNativeRecoveredAuthorQuestion,
  PostWriteModePreference,
  SessionTrackScope,
  StaleChapterNoticeItem,
} from '@closure/shared-contracts';
import type { ContinuationSnapshot } from '../../../context/continuation';
import type { SummarizationGenerateFn } from '../../../context/summarizer';
import type { WorkflowExecutionResult } from '../../../skill/runtime/workflowExecutor';
import type {
  ResumeTurnInput,
  RuntimeStreamEvent,
  SessionMessage,
  SessionState,
} from '../../../types';
import type { SessionPermissionMode } from '../../toolPolicy';
import type { MethodologyJudgeInput } from '../../methodologyRecommendation';
import type { MethodologyRecommendationMaintenance } from './runtimeOptionsAndLeaderTypes';

export interface CreateSessionInput {
  id?: string;
  agentName: string;
  projectPath: string;
  mode?: SessionPermissionMode;
  behaviorMode?: AgentBehaviorMode;
  participationGear?: ParticipationGear;
  creationMode?: boolean;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
}

export interface MessageSelectionAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  rangeHint: { from: number; to: number };
}

export type MessageAttachment =
  | { type: 'chapter'; id: string; label: string }
  | {
      type: 'file';
      id: string;
      label: string;
      preview?: string;
      description?: string;
      describedAt?: number;
      fileMtime?: number;
    }
  | {
      type: 'selection';
      recallEvidence?: import('../../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchRecallAttachment;
      id: string;
      label: string;
      text: string;
      sourceType: 'chapter' | 'file';
      chapterId?: string;
      filePath?: string;
      anchor: MessageSelectionAnchor;
    }
  | {
      type: 'image';
      id: string;
      label: string;
      path: string;
      b64hash: string;
    }
  | {
      type: 'session';
      id: string;
      label: string;
      messageCount?: number;
      updatedAt?: number;
      resolvedDigest?: string;
    };

export interface LiveStudioDraftBriefSummary {
  readonly tabCount: number;
  readonly activeTabTitle?: string;
  readonly lockedStylePackName?: string;
}

export interface LiveInquiryTreeRunBrief {
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly executionMode: string;
  readonly currentMaxDepthReached: number;
  readonly maxDepth: number;
  readonly completedNodes: number;
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly awaitingPrompts: ReadonlyArray<{
    readonly nodeId: string;
    readonly title: string;
    readonly realDepth: number;
    readonly kind: string;
    readonly summary: string;
  }>;
  readonly topOpenGap?: string;
  readonly decidedConstraints: readonly string[];
}

export interface LiveReadingGraphBriefSummary {
  readonly totalSessions: number;
  readonly totalTurns: number;
  readonly summaryLines: readonly string[];
}

export interface LiveInquiryTreeBriefSummary {
  readonly activeRunCount: number;
  readonly runs: readonly LiveInquiryTreeRunBrief[];
  readonly readingGraph?: LiveReadingGraphBriefSummary;
}

export interface SendMessageInput {
  childRoundActionId?: string;
  childRoundTarget?: import('../../../../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchChildRoundTarget;
  sessionId: string;
  content: string;
  abortSignal: AbortSignal;
  attachments?: MessageAttachment[];
  recoveredAuthorQuestion?: PiNativeRecoveredAuthorQuestion;
  runPlan?: { readonly planId: string };
  resumeTurn?: ResumeTurnInput;
  postWriteMode?: PostWriteModePreference;
  checkpointProfileOverride?: ChapterCheckpointProfile;
  staleChapters?: readonly StaleChapterNoticeItem[];
  liveStudioDraftSummary?: LiveStudioDraftBriefSummary | null;
}

export interface StreamMessageInput extends SendMessageInput {
  sendEvent: (event: RuntimeStreamEvent) => void;
  messageKind?: SessionMessage['kind'];
}

export interface ChainCompletedEventPayload {
  runId: string;
  projectPath?: string;
  chapterTitle?: string;
  chapterId?: string;
  wordCount?: number;
  routeDecision?: string;
  routeReason?: string;
  reviewVerdict?: string;
  chapterPersisted?: boolean;
  acceptPendingReview?: boolean;
  acceptSkipReason?: string;
  storySyncPatchCount?: number;
  storySyncLandedFields?: string[];
  arcBeatCount?: number;
  derivationStale?: true;
  loopUnconverged?: true;
  errors?: string[];
}

export interface BgCompletedEventInfo {
  taskId: string;
  role: string;
  childSessionId: string;
  digest: string;
  error?: string;
}

export interface ExecuteSkillRequest {
  input?: string;
  artifactIds?: string[];
  referenceIds?: string[];
}

export interface ExecuteSkillResponse extends WorkflowExecutionResult {
  continuation: ContinuationSnapshot & { continuationId: string };
}

export interface ContinuationSummary {
  continuationId: string;
  sessionId: string;
  createdAt: number;
  summary: string;
  workflowState: {
    activeSkill?: string;
    checkpoints: string[];
    currentNodeId?: string;
    skillRunState?: ContinuationSnapshot['workflowState']['skillRunState'];
  };
}

export interface RestoredContinuationResponse {
  sourceSessionId: string;
  continuationId: string;
  session: SessionState;
  summary: string;
  tail: SessionMessage[];
  workflowState: {
    activeSkill?: string;
    checkpoints: string[];
    currentNodeId?: string;
    skillRunState?: ContinuationSnapshot['workflowState']['skillRunState'];
  };
}

export interface ManualCompactionOptions {
  windowTokens?: number;
  nativeCompact?: () => Promise<{ changed: boolean; compactedCount: number }>;
  generate?: SummarizationGenerateFn;
  abort?: AbortSignal;
  validateSource?: () => void;
}

export interface MethodologyRecommendationReadOptions {
  sessionId: string;
  begin: (input: MethodologyJudgeInput) => MethodologyRecommendationMaintenance;
}
