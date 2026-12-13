import type { AgentMode, AgentBehaviorMode } from '../store/types';
import type {
  AgentRunPhaseEvent,
  AgentSkillInfo,
  BalancedAskCategory,
  BgTaskInitiator,
  ChainModelHistory,
  ChapterDerivationStatusResult,
  CompileRevisionIntentInput,
  CompileRevisionIntentResult,
  CurrentChapterReview,
  CurrentChapterReviewUnavailable,
  DeleteAgentSessionResult,
  ListInterruptedWorkInput,
  ListInterruptedWorkResult,
  MethodologyRecommendationItem,
  MethodologyRecommendationPayload,
  ParticipationGear,
  PiNativeSessionHistoryResult,
  ReadContextChoice,
  ReadContextQuestionRef,
  ReadOrdinalDomainOptions,
  RecoverInterruptedWorkInput,
  RecoverInterruptedWorkResult,
  ReExtractChapterResult,
  RenameAgentSessionResult,
  ResolveQuestionAnswer,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  ResumeChapterChainInput,
  RunChapterChainSummary,
  RuntimeIncidentCardPayload,
  SessionDeletePreviewResult,
  SessionTrackScope,
  StreamAgentMessageResult,
  WorkbenchDiscussionPlanRef,
} from '@closure/shared-contracts';
import type { Attachment } from '../types/attachment';
import {
  extractBakedUserAttachmentPrefix,
  mergeUserMessageReferences,
} from '../utils/userAttachmentPrefix';
import { getDesktopBridge, getDesktopNamespace } from './callDesktop';
import type {
  AgentBgTaskRecord,
  AgentChildStreamEvent,
  AgentMessage,
  AgentMessageReference,
  AgentSessionMeta,
  AgentStreamEvent,
  AgentTurnTiming,
  AgentTurnUsage,
  AuthorQuestionCandidate,
  ModelSelectedEventData,
  RawSessionMessage,
  TruncateSessionResult,
} from './agentTypes';

export type {
  AgentBgTaskRecord,
  AgentChildStreamEvent,
  AgentMessage,
  AgentMessageReference,
  AgentRunPhaseEvent,
  AgentSessionMeta,
  AgentSkillInfo,
  AgentStreamEvent,
  AgentTurnTiming,
  AgentTurnUsage,
  AuthorQuestionCandidate,
  BgTaskInitiator,
  DeleteAgentSessionResult,
  ListInterruptedWorkInput,
  ListInterruptedWorkResult,
  MethodologyRecommendationItem,
  MethodologyRecommendationPayload,
  ModelSelectedEventData,
  RecoverInterruptedWorkInput,
  RecoverInterruptedWorkResult,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  RuntimeIncidentCardPayload,
  SessionDeletePreviewResult,
  StreamAgentMessageResult,
  TruncateSessionResult,
};

// Preserves legacy module-load fallback when a test pre-populates window.closureDesktop once.
const initialApi = typeof window !== 'undefined' ? window.closureDesktop : undefined;
const agentBridge = () => getDesktopNamespace('agent') ?? initialApi?.agent;
const chapterBridge = () => getDesktopNamespace('chapter') ?? initialApi?.chapter;

const HIDDEN_SYSTEM_USER_KINDS: ReadonlySet<NonNullable<AgentMessage['kind']>> = new Set([
  'session_state_note',
  'methodology_nudge',
  'chain_completed_event',
  'bg_completed_event',
]);

const SYNTHETIC_USER_PREFIXES: readonly string[] = [
  'Continue from where you left off.',
  '你停下来向用户呈现结果前，必须先调用 present_result 工具',
  '你在上一条消息中尚未完成本回合动作',
  '[系统通知：',
  '[链完成事件 · 系统回注]',
  '[后台任务完成事件 · 系统回注]',
];

export function isSyntheticUserContent(content: string | undefined | null): boolean {
  if (!content) return false;
  const trimmed = content.trimStart();
  return SYNTHETIC_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function isHiddenSystemUserMessage(
  message: Pick<AgentMessage, 'role' | 'kind' | 'content'> | null | undefined,
): boolean {
  if (!message || message.role !== 'user') return false;
  if (message.kind && HIDDEN_SYSTEM_USER_KINDS.has(message.kind)) return true;
  return isSyntheticUserContent(message.content);
}

export function isAuthorUserMessage(
  message: Pick<AgentMessage, 'role' | 'kind' | 'content'> | null | undefined,
): boolean {
  return Boolean(message && message.role === 'user' && !isHiddenSystemUserMessage(message));
}

export function lastRetryableUserMessage(messages: readonly AgentMessage[]): AgentMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (isAuthorUserMessage(messages[i])) return messages[i];
  }
  return null;
}

export function hydrateHistoryUserMessage(message: RawSessionMessage): AgentMessage {
  if (message.role !== 'user' || isHiddenSystemUserMessage(message)) return message;
  const imageReferences: AgentMessageReference[] = Array.isArray(message.images)
    ? message.images
        .filter(
          (img): img is { path: string; b64hash?: unknown; name?: unknown } =>
            typeof img?.path === 'string' && img.path.length > 0,
        )
        .map((img) => ({
          type: 'image' as const,
          id: img.path,
          label:
            typeof img.name === 'string' && img.name.length > 0
              ? img.name
              : (img.path.split('/').pop() ?? img.path),
          path: img.path,
          b64hash: typeof img.b64hash === 'string' ? img.b64hash : '',
        }))
    : [];
  const extracted = extractBakedUserAttachmentPrefix(message.content);
  if (!extracted.stripped && imageReferences.length === 0) return message;
  const mergedReferences = mergeUserMessageReferences(extracted.references, [
    ...(message.references ?? []),
    ...imageReferences,
  ]);
  return {
    ...message,
    content: extracted.stripped ? extracted.content : message.content,
    ...(mergedReferences.length > 0 ? { references: mergedReferences } : {}),
  };
}

export async function createAgentSession(
  projectPath: string,
  mode?: AgentMode,
  behaviorMode?: AgentBehaviorMode,
  participationGear?: ParticipationGear,
  creationMode?: boolean,
  options?: { trackScope?: SessionTrackScope; boundChapterId?: string },
) {
  return agentBridge()!.createAgentSession!({
    agentName: 'writer',
    projectPath,
    ...(mode === 'readonly' || mode === 'discussion'
      ? { mode: 'discussion' as const }
      : mode === 'suggest'
        ? { mode: 'suggest' as const }
        : {}),
    behaviorMode: behaviorMode ?? 'normal',
    participationGear: participationGear ?? undefined,
    ...(creationMode === true ? { creationMode: true } : {}),
    ...(options?.trackScope ? { trackScope: options.trackScope } : {}),
    ...(options?.boundChapterId ? { boundChapterId: options.boundChapterId } : {}),
  }) as Promise<{
    id: string;
    agentName: string;
    projectPath: string;
    status: string;
    trackScope?: SessionTrackScope;
    boundChapterId?: string;
    messages: AgentMessage[];
  }>;
}

export async function fetchAgentSession(sessionId: string, projectPath?: string) {
  const fn = agentBridge()?.getAgentSession;
  if (typeof fn !== 'function') return null;
  const session = (await fn(sessionId, projectPath)) as {
    id: string;
    status: string;
    error?: string;
    messages: RawSessionMessage[];
    chainModelHistory?: ChainModelHistory[];
    currentChapterReview?: CurrentChapterReview | null;
    currentChapterReviewUnavailable?: CurrentChapterReviewUnavailable | null;
    permissionMode?: AgentMode;
    behaviorMode?: AgentBehaviorMode;
    creationMode?: boolean;
    participationGear?: ParticipationGear;
    balancedAskCategories?: BalancedAskCategory[];
    trustAdjudication?: boolean;
    sessionRole?: 'primary' | 'child' | 'fork';
    parentId?: string;
    agentName?: string;
    trackScope?: SessionTrackScope;
    boundChapterId?: string;
    pendingQuestions?: Array<{
      questionId: string;
      question: string;
      candidates?: AuthorQuestionCandidate[];
      discussionPlan?: WorkbenchDiscussionPlanRef;
      ordinalDomains?: ReadOrdinalDomainOptions;
      readContextChoices?: ReadContextChoice[];
      readContextQuestion?: ReadContextQuestionRef;
      createdAt: number;
      nativeRecovery?: { kind: string; reference?: Record<string, unknown> };
    }>;
  } | null;
  return session
    ? { ...session, messages: (session.messages ?? []).map(hydrateHistoryUserMessage) }
    : session;
}

export const setAgentSessionMode = async (_sid: string, _p: string | undefined, _m: AgentMode) => ({
  ok: false,
});

export const setAgentSessionBehaviorMode = (
  sid: string,
  p: string | undefined,
  mode: AgentBehaviorMode,
) => agentBridge()!.setAgentSessionBehaviorMode!(sid, p, mode);
export const setAgentSessionCreationMode = (sid: string, p: string | undefined, enabled: boolean) =>
  agentBridge()!.setAgentSessionCreationMode!(sid, p, enabled);
export const setAgentSessionParticipationGear = (
  sessionId: string,
  projectPath: string | undefined,
  gear: ParticipationGear,
  options?: { balancedAskCategories?: BalancedAskCategory[]; trustAdjudication?: boolean },
) => agentBridge()!.setAgentSessionParticipationGear!(sessionId, projectPath, gear, options);

export type {
  InterruptedWorkItem,
  InterruptedWorkKind,
  ResumeTurnInput,
} from '@closure/shared-contracts';
export const getSessionDeletePreview = async (
  sessionId: string,
  projectPath?: string,
  opts?: { cascade?: boolean },
): Promise<SessionDeletePreviewResult> =>
  (await agentBridge()?.getSessionDeletePreview?.(sessionId, projectPath, opts)) ?? {
    ok: false,
    draftCount: 0,
    draftTitles: [],
  };

export const deleteAgentSession = (
  sessionId: string,
  projectPath?: string,
  opts?: { cascade?: boolean; deleteDrafts?: boolean },
): Promise<DeleteAgentSessionResult> =>
  agentBridge()!.deleteAgentSession!(
    sessionId,
    projectPath,
    opts,
  ) as Promise<DeleteAgentSessionResult>;
export { deleteAgentSession as deleteSession };

export const renameAgentSession = async (
  sessionId: string,
  title: string,
  projectPath?: string,
): Promise<RenameAgentSessionResult> =>
  (await agentBridge()?.renameAgentSession?.(sessionId, title, projectPath)) ?? {
    ok: false,
    reason: 'not-found',
  };

const COMPACT_REASONS = [
  'session-not-found',
  'session-running',
  'project-busy',
  'no-compactable-messages',
  'native-compaction-refused',
  'error',
] as const;
export type CompactSessionFailureReason = (typeof COMPACT_REASONS)[number];
export type CompactSessionOutcome = {
  readonly ok: boolean;
  readonly compactedCount?: number;
  readonly reason?: CompactSessionFailureReason;
  readonly detail?: string;
};
const COMPACT_REASON_SET = new Set<string>(COMPACT_REASONS);
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
export function normalizeCompactSessionOutcome(raw: unknown): CompactSessionOutcome {
  if (typeof raw === 'boolean') return { ok: raw };
  if (!raw || typeof raw !== 'object' || typeof (raw as { ok?: unknown }).ok !== 'boolean') {
    return { ok: false, reason: 'error' };
  }
  const rec = raw as Record<string, unknown>;
  const reason =
    typeof rec.reason === 'string' && COMPACT_REASON_SET.has(rec.reason)
      ? (rec.reason as CompactSessionFailureReason)
      : undefined;
  const compactedCount =
    typeof rec.compactedCount === 'number' && Number.isFinite(rec.compactedCount)
      ? rec.compactedCount
      : undefined;
  const detail = isNonEmptyStr(rec.detail) ? rec.detail : undefined;
  return {
    ok: rec.ok as boolean,
    ...(compactedCount !== undefined ? { compactedCount } : {}),
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
  };
}
export const compactAgentSession = async (sessionId: string): Promise<CompactSessionOutcome> => {
  const fn = agentBridge()?.compactAgentSession;
  return typeof fn === 'function'
    ? normalizeCompactSessionOutcome(await fn(sessionId))
    : { ok: false, reason: 'error' };
};
export const truncateAgentSession = (
  sessionId: string,
  messageId: string,
): Promise<TruncateSessionResult> =>
  agentBridge()!.truncateAgentSession!(sessionId, messageId) as Promise<TruncateSessionResult>;

export async function forkAgentSession(
  sessionId: string,
  message: Pick<AgentMessage, 'id' | 'nativeEntryId'>,
): Promise<{ id: string; projectPath: string }> {
  if (!isNonEmptyStr(message.nativeEntryId))
    throw new Error('native-session-fork:projection-unavailable');
  const fn = agentBridge()?.forkAgentSession;
  if (typeof fn !== 'function') throw new Error('native-session-fork:port-unavailable');
  const result = (await fn(sessionId, message.nativeEntryId)) as Record<string, unknown> | null;
  if (
    !result ||
    typeof result !== 'object' ||
    !isNonEmptyStr(result.id) ||
    result.id === sessionId ||
    !isNonEmptyStr(result.projectPath) ||
    result.sessionRole !== 'fork' ||
    result.parentId !== sessionId ||
    result.branchFromMessageId !== message.id ||
    !Array.isArray(result.messages)
  )
    throw new Error('native-session-fork:invalid-result');
  const cutoff = result.messages.at(-1) as Record<string, unknown> | undefined;
  if (!cutoff || cutoff.id !== message.id || cutoff.nativeEntryId !== message.nativeEntryId)
    throw new Error('native-session-fork:result-identity-conflict');
  return { id: result.id, projectPath: result.projectPath };
}

export async function listAgentSessions(projectPath: string, opts?: { includeAllRoles?: boolean }) {
  const result = (await agentBridge()!.listAgentSessions!(projectPath, opts)) as {
    sessions: AgentSessionMeta[];
  };
  return result.sessions;
}

export async function readAgentNativeHistory(
  sessionId: string,
  cursor?: string,
): Promise<PiNativeSessionHistoryResult> {
  const fn = agentBridge()?.readAgentNativeHistory;
  if (typeof fn !== 'function') return { status: 'error', error: 'history-unavailable' };
  const value = (await fn(sessionId, { limit: 100, ...(cursor ? { cursor } : {}) })) as Record<
    string,
    unknown
  > | null;
  if (!value || typeof value !== 'object' || !('status' in value))
    return { status: 'error', error: 'history-invalid' };
  if (value.status === 'aborted') return { status: 'aborted' };
  if (value.status === 'error') return { status: 'error', error: 'history-unavailable' };
  const entries = value.entries;
  const badEntry = (e: unknown) => {
    const r = e as Record<string, unknown> | null;
    return (
      !r ||
      typeof r !== 'object' ||
      typeof r.entryId !== 'string' ||
      !r.raw ||
      typeof r.raw !== 'object'
    );
  };
  if (
    value.status !== 'ok' ||
    typeof value.sessionId !== 'string' ||
    typeof value.conversationId !== 'string' ||
    !Array.isArray(entries) ||
    entries.length > 100 ||
    entries.some(badEntry) ||
    (value.nextCursor !== undefined && typeof value.nextCursor !== 'string')
  )
    return { status: 'error', error: 'history-invalid' };
  return value as unknown as PiNativeSessionHistoryResult;
}

export async function listAgentBgTasks(
  projectPath: string,
): Promise<{ tasks: AgentBgTaskRecord[] }> {
  const fn = agentBridge()?.listAgentBgTasks;
  if (typeof fn !== 'function') return { tasks: [] };
  const result = (await fn(projectPath)) as { tasks?: AgentBgTaskRecord[] } | undefined;
  return { tasks: Array.isArray(result?.tasks) ? result.tasks : [] };
}

export async function listAgentSkills(projectPath: string): Promise<AgentSkillInfo[]> {
  const result = await agentBridge()!.listAgentSkills!(projectPath);
  return Array.isArray(result) ? result : [];
}

export async function getMethodologyRecommendation(
  projectPath: string,
  sessionId?: string,
): Promise<MethodologyRecommendationPayload | null> {
  const fn = agentBridge()!.getMethodologyRecommendation!;
  const result = await (sessionId === undefined ? fn(projectPath) : fn(projectPath, sessionId));
  if (!result || !Array.isArray(result.items)) return null;
  const items = result.items.filter(
    (item): item is MethodologyRecommendationItem =>
      !!item &&
      typeof item === 'object' &&
      typeof item.name === 'string' &&
      item.name.trim().length > 0 &&
      typeof item.reason === 'string',
  );
  return items.length > 0 ? { ...result, items } : null;
}

export const resolveAgentConfirmation = (sessionId: string, callId: string, approved: boolean) =>
  agentBridge()!.resolveAgentConfirmation!(sessionId, callId, approved);
export const resolveAgentQuestion = (
  sessionId: string,
  questionId: string,
  answer: ResolveQuestionAnswer,
  projectPath?: string,
) => agentBridge()!.resolveAgentQuestion!(sessionId, questionId, answer, projectPath);
export const listAgentPendingQuestions = (sessionId: string, projectPath?: string) =>
  agentBridge()!.listAgentPendingQuestions!(sessionId, projectPath);
export const resumeChapterChain = (
  input: ResumeChapterChainInput,
): Promise<RunChapterChainSummary> => chapterBridge()!.resumeChapterChain!(input);
export const chapterDerivationStatus = (input: {
  projectPath: string;
  chapterId?: string;
}): Promise<ChapterDerivationStatusResult> => chapterBridge()!.chapterDerivationStatus!(input);
export const reExtractChapter = (input: {
  projectPath: string;
  chapterId: string;
  autonomy?: 'readonly' | 'suggest' | 'auto';
}): Promise<ReExtractChapterResult> => chapterBridge()!.reExtractChapter!(input);
export const compileRevisionIntent = (
  input: CompileRevisionIntentInput,
): Promise<CompileRevisionIntentResult> => chapterBridge()!.compileRevisionIntent!(input);

export function streamAgentMessage(
  sessionId: string,
  content: string,
  attachments?: Attachment[],
  options?: Pick<
    Parameters<
      import('@closure/shared-contracts').ClosureDesktopApi['agent']['streamAgentMessage']
    >[0],
    'childRoundTarget' | 'childRoundActionId' | 'resumeTurn'
  >,
): Promise<StreamAgentMessageResult> {
  return (getDesktopBridge()?.agent ?? initialApi!.agent).streamAgentMessage({
    sessionId,
    content,
    attachments,
    ...options,
  });
}

export const abortAgentRun = (sessionId: string): Promise<boolean> =>
  (getDesktopBridge()?.agent ?? initialApi!.agent).abortAgentRun(sessionId);

export const resumeAgentBgTask = async (input: ResumeBgTaskInput): Promise<ResumeBgTaskResult> =>
  (await agentBridge()?.resumeAgentBgTask?.(input)) ?? {
    ok: false,
    code: 'not-found',
    error: 'resumeAgentBgTask unavailable',
  };

export async function listInterruptedWork(
  input?: ListInterruptedWorkInput,
): Promise<ListInterruptedWorkResult> {
  const result = await agentBridge()?.listInterruptedWork?.(input);
  return result && Array.isArray(result.items) ? result : { items: [] };
}

export async function recoverInterruptedWork(
  input: RecoverInterruptedWorkInput,
): Promise<RecoverInterruptedWorkResult> {
  return (
    (await agentBridge()?.recoverInterruptedWork?.(input)) ?? {
      ok: false,
      resumedIds: [],
      dismissedIds: [],
      failed: [{ id: '*', error: 'recoverInterruptedWork unavailable' }],
    }
  );
}
