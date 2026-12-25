import { useCallback, useRef, useEffect, useMemo, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import type { AgentMessage } from '../../shared/store/agentSlice';
import { resumeChapterChain } from '../../shared/api/agent';
import {
  normalizeProjectPathForCompare,
  sameProjectPath,
  parseChainBusyError,
  showRunBusyToast,
  showChainRunBusyToast,
} from '../../shared/store/projectRunBusy';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { VirtualList, type VirtualListHandle } from '../../shared/components/VirtualList';
import { useSessionRunPhaseSummary } from '../../shared/store/agentRunPhaseTracker';
import { AgentRunPhaseIndicator, resolveRunPhaseLabel } from './AgentRunPhaseIndicator';
import { AgentMessageItem, ManuscriptOriginContext } from './AgentMessageItem';
import { NarrativeTurnReadSummaryView } from './NarrativeReadUsageView';
import { recallNativeEntryId } from './useWorkbenchRecall';
import { AssistantTurnTrace } from './TurnTrace';
import { ChainRunCard } from './ChainRunCard';
import { WritingPausedRun } from '../writing/WritingPausedRun';
import {
  deriveEnhancedGoalState,
  isChapterEnhancedGoalFamily,
  resolveEnhancedModelDisplayName,
} from '../../shared/components/enhanced';
import { getEnhancedGoalProcessMeta } from '../../shared/api/enhancedGenerationRuntime';
import { isEnhancedDialoguePendingError } from '../../shared/store/enhancedGenerationRuntimeStore';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import { fallbackKindLabelKey, modelDisplayName } from '../../shared/model/modelDisplay';
import { extractPresentResultFallbackSummary, roleLabel, toolLabel } from './toolMeta';
import {
  useCouncilMemberStates,
  findCouncilMemberState,
  type CouncilMemberState,
} from './councilMemberState';
import { AgentFluentIcon } from './fluentAgentIcons';
import { AgentWelcome } from './AgentWelcome';
import { ModelRetryNoticeStrip } from './ModelRetryNoticeStrip';
import { useLeaderDisplayName } from './useLeaderDisplayName';
import type { ModelConfig } from '@closure/shared-contracts';
import type {
  ModelFallbackNotice,
  ModelSelectionNotice,
  BridgeNotice,
} from '../../shared/store/agentEvents';
import {
  groupTurns,
  hasLivePlaceholder,
  isHiddenSystemUserMessage,
  lastRetryableUserMessage,
  parseChildTag,
  type AssistantTurnBlock,
  type ChildGroupModel,
} from './messageGrouping';
import {
  deriveTurnNarrativeReadSummaries,
  type TurnNarrativeReadSummary,
} from './narrativeReadUsage';
import {
  deriveSuppressedDeepInquiryProposalMessageIds,
  extractDeepInquiryProposals,
} from './DeepInquiryProposalCard';
import { sanitizeAgentDisplayContent } from './markdown';
import {
  extractMessageOpinionReceipt,
  useSessionOpinionReceipts,
} from './AuthorOpinionReceiptPill';
import { canContinueAbortedTurn } from './turnResumeState';
import { AgentAttentionRail } from './AgentAttentionRail';
import { useAgentMessageScroll, type AgentMessagesScrollHandle } from './useAgentMessageScroll';

type Props = {
  messages: AgentMessage[];
  loading: boolean;
  error: string | null;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  scrollHandleRef?: RefObject<AgentMessagesScrollHandle | null>;
  active?: boolean;
  returnTrigger?: number;
  onOpenRecall?: (entryId: string, trigger?: HTMLButtonElement | null) => void;
  onInspectChild?: (childSessionId: string) => void;
};

// Module-level empty arrays keep useShallow selector snapshots stable.
const EMPTY_NOTICES: ModelFallbackNotice[] = [];
const EMPTY_SELECTION_NOTICES: ModelSelectionNotice[] = [];
const EMPTY_BRIDGE_NOTICES: BridgeNotice[] = [];

function outlineFieldsOf(fields: unknown): Record<string, unknown> | undefined {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return undefined;
  const outline = (fields as Record<string, unknown>).outline;
  if (typeof outline !== 'object' || outline === null || Array.isArray(outline)) return undefined;
  return outline as Record<string, unknown>;
}

function hasOutlineContent(outline: Record<string, unknown>): boolean {
  return Object.values(outline).some((value) => {
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'string') return value.trim().length > 0;
    if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
    return false;
  });
}

function isTurnSettledProseBlock(block: AssistantTurnBlock): boolean {
  return (
    block.prose.length > 0 &&
    !block.prose.some((m) => m.streaming === true) &&
    !block.steps.some(
      (step) =>
        step.type === 'tool-call' ||
        step.type === 'tool-calling' ||
        (step.type === 'reasoning' && step.message.streaming === true) ||
        (step.type === 'children' &&
          step.groups.some((g) => g.messages.some((m) => m.streaming === true))) ||
        (step.type === 'batch' && step.group.messages.some((m) => m.streaming === true)),
    )
  );
}

export function AgentMessages({
  messages,
  loading,
  error,
  scrollContainerRef,
  scrollHandleRef,
  active = true,
  returnTrigger = 0,
  onInspectChild,
  onOpenRecall,
}: Props) {
  const manuscriptSessionId = useAppStore((state) =>
    state.agentViewReadonly ? undefined : (state.agentSessionId ?? undefined),
  );
  const { resolvedLocale } = useAppStore(useShallow((s) => ({ resolvedLocale: s.resolvedLocale })));
  const { t } = useI18n(resolvedLocale);
  const leaderDisplayName = useLeaderDisplayName(t);
  const councilStates = useCouncilMemberStates();
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const resumeAgentTurn = useAppStore((s) => s.resumeAgentTurn);
  const clearAgentError = useAppStore((s) => s.clearAgentError);
  const agentSessionStatus = useAppStore((s) => s.agentSessionStatus);
  const truncateAgentMessages = useAppStore((s) => s.truncateAgentMessages);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const showToast = useToastStore((s) => s.showToast);
  const bottomRef = useRef<HTMLDivElement>(null);
  const ownContainerRef = useRef<HTMLDivElement>(null);
  const virtualListRef = useRef<VirtualListHandle>(null);
  const containerRef = scrollContainerRef ?? ownContainerRef;

  // Project phase projection for empty-session welcome state (strictly verified facts).
  const emptyPhase = useAppStore((s): 'loading' | 'manuscript' | 'outline' | 'brief' => {
    if (!s.projectDocumentHydrated) return 'loading';
    if (s.novelChapters.length > 0) return 'manuscript';
    const outline = outlineFieldsOf(s.creativeFields);
    return outline !== undefined && hasOutlineContent(outline) ? 'outline' : 'brief';
  });
  const emptyChapterCount = useAppStore((s) => s.novelChapters.length);

  const canTruncateFrom = useMemo(() => {
    const map = new Map<string, boolean>();
    let tailPure = true;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const pure = m.role !== 'tool' && !m.toolCalls?.length && !m.toolResults?.length;
      tailPure = tailPure && pure;
      map.set(m.id, tailPure);
    }
    return map;
  }, [messages]);

  const handleTruncateFrom = useCallback(
    async (messageId: string) => {
      if (loading) return;
      const list = useAppStore.getState().agentMessages;
      const index = list.findIndex((m) => m.id === messageId);
      if (index === -1) return;
      const count = list.length - index;
      const confirmed = await requestConfirm({
        title: t('agent.truncateConfirmTitle'),
        message: t('agent.truncateConfirmDesc', { count }),
        confirmLabel: t('agent.truncateConfirmLabel'),
        variant: 'danger',
      });
      if (!confirmed) return;
      const result = await truncateAgentMessages(messageId);
      if (!result.ok) showToast(t('agent.truncateBlocked'), 'error');
    },
    [loading, t, truncateAgentMessages, requestConfirm, showToast],
  );

  const prevToolCacheRef = useRef<{
    resultRefs: readonly (NonNullable<AgentMessage['toolResults']>[number] | undefined)[];
    byCallId: Map<string, NonNullable<AgentMessage['toolResults']>[number]>;
    resolvedIds: Set<string>;
  }>({ resultRefs: [], byCallId: new Map(), resolvedIds: new Set() });

  const { toolResultsByCallId, resolvedToolCallIds } = useMemo(() => {
    const refs: NonNullable<AgentMessage['toolResults']>[number][] = [];
    for (const m of messages) {
      const list = m.toolResults;
      if (!list) continue;
      for (const tr of list) {
        if (tr.toolCallId) refs.push(tr);
      }
    }
    const prev = prevToolCacheRef.current;
    let same = refs.length === prev.resultRefs.length;
    if (same) {
      for (let i = 0; i < refs.length; i += 1) {
        if (refs[i] !== prev.resultRefs[i]) {
          same = false;
          break;
        }
      }
    }
    if (same) {
      return { toolResultsByCallId: prev.byCallId, resolvedToolCallIds: prev.resolvedIds };
    }
    const map = new Map<string, NonNullable<AgentMessage['toolResults']>[number]>();
    for (const tr of refs) map.set(tr.toolCallId!, tr);
    const ids = new Set<string>(map.keys());
    prevToolCacheRef.current = { resultRefs: refs, byCallId: map, resolvedIds: ids };
    return { toolResultsByCallId: map, resolvedToolCallIds: ids };
  }, [messages]);
  const prevRenderableRef = useRef<AgentMessage[]>([]);
  const renderableMessages = useMemo(() => {
    const next: AgentMessage[] = [];
    const prev = prevRenderableRef.current;
    let unchanged = true;
    for (const m of messages) {
      if (isHiddenSystemUserMessage(m)) continue;
      const fallbackSummary = extractPresentResultFallbackSummary(m, toolResultsByCallId);
      const item = fallbackSummary ? { ...m, content: fallbackSummary } : m;
      const idx = next.length;
      const prevItem = prev[idx];
      if (prevItem === item) {
        next.push(prevItem);
      } else if (
        prevItem &&
        fallbackSummary &&
        prevItem.id === m.id &&
        prevItem.content === item.content &&
        prevItem.reasoning === item.reasoning &&
        prevItem.streaming === item.streaming
      ) {
        next.push(prevItem);
      } else {
        unchanged = false;
        next.push(item);
      }
    }
    if (unchanged && next.length === prev.length) return prev;
    prevRenderableRef.current = next;
    return next;
  }, [messages, toolResultsByCallId]);
  const prevTurnsRef = useRef<ReturnType<typeof groupTurns>>([]);
  const turns = useMemo(() => {
    const next = groupTurns(renderableMessages);
    const prev = prevTurnsRef.current;
    const stabilized = next.map((block, i) => {
      const oldBlock = prev[i];
      if (!oldBlock || oldBlock.type !== block.type) return block;
      if (oldBlock.type === 'user' && block.type === 'user') {
        return oldBlock.message === block.message ? oldBlock : block;
      }
      if (oldBlock.type === 'turn' && block.type === 'turn') {
        if (
          oldBlock.key !== block.key ||
          oldBlock.steps.length !== block.steps.length ||
          oldBlock.prose.length !== block.prose.length ||
          oldBlock.messageIds.length !== block.messageIds.length
        ) {
          return block;
        }
        const sameProse = oldBlock.prose.every((pm, j) => pm === block.prose[j]);
        const sameIds = oldBlock.messageIds.every((id, j) => id === block.messageIds[j]);
        if (!sameProse || !sameIds) return block;
        const allSame = oldBlock.steps.every((s, j) => {
          const ns = block.steps[j]!;
          if (s.type !== ns.type || s.key !== ns.key) return false;
          if (s.type === 'children' && ns.type === 'children') {
            return (
              s.groups.length === ns.groups.length &&
              s.groups.every(
                (g, k) =>
                  g.messages.length === ns.groups[k]!.messages.length &&
                  g.messages.every((gm, l) => gm === ns.groups[k]!.messages[l]),
              )
            );
          }
          if (s.type === 'batch' && ns.type === 'batch') {
            return (
              s.group.batchId === ns.group.batchId &&
              s.group.messages.length === ns.group.messages.length &&
              s.group.messages.every((gm, l) => gm === ns.group.messages[l])
            );
          }
          if (s.type === 'batch-report' && ns.type === 'batch-report') {
            return s.batchId === ns.batchId;
          }
          if ('message' in s && 'message' in ns) return s.message === ns.message;
          return false;
        });
        return allSame ? oldBlock : block;
      }
      return block;
    });
    prevTurnsRef.current = stabilized;
    return stabilized;
  }, [renderableMessages]);
  const foremostLiveChildGroup = useMemo((): ChildGroupModel | null => {
    for (const block of turns) {
      if (block.type !== 'turn') continue;
      for (const step of block.steps) {
        if (step.type !== 'children') continue;
        for (const g of step.groups) {
          if (hasLivePlaceholder(g.messages)) return g;
        }
      }
    }
    return null;
  }, [turns]);
  const lastMessage = renderableMessages[renderableMessages.length - 1];
  const renderableMessageById = useMemo(() => {
    const map = new Map<string, AgentMessage>();
    for (const m of renderableMessages) map.set(m.id, m);
    return map;
  }, [renderableMessages]);
  // Full content revision cursor for stick-to-bottom tracking.
  const contentRevisionCursor = useMemo(() => {
    let cursor = renderableMessages.length;
    for (const m of renderableMessages) {
      cursor +=
        m.content.length +
        (m.reasoning?.length ?? 0) +
        (m.toolCalls?.length ?? 0) +
        (m.toolResults?.length ?? 0) +
        (m.streaming === true ? 1 : 0);
    }
    return cursor;
  }, [renderableMessages]);
  const hasStreamingMessage = useMemo(() => messages.some((m) => m.streaming === true), [messages]);
  const retryMessage = useMemo(() => lastRetryableUserMessage(messages), [messages]);
  const hasTurnCheckpoint = useMemo(() => {
    if (agentSessionStatus === 'interrupted') return true;
    if (!retryMessage) return false;
    const idx = messages.lastIndexOf(retryMessage);
    if (idx < 0 || idx >= messages.length - 1) return false;
    for (let i = idx + 1; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role === 'tool') return true;
      if (
        m.role === 'assistant' &&
        ((m.toolCalls?.length ?? 0) > 0 ||
          (m.toolResults?.length ?? 0) > 0 ||
          m.content.trim().length > 0)
      ) {
        return true;
      }
    }
    return false;
  }, [agentSessionStatus, messages, retryMessage]);
  const retryContent = retryMessage?.content ?? null;
  const retryScope = useAppStore(
    useShallow((s) => ({
      sessionId: s.agentSessionId,
      projectPath: s.currentProject?.path,
      disabled: s.activeSessionRunning || s.sessionSwitching || s.agentViewReadonly,
    })),
  );

  // Active chapter chain run card (own session first, project anchor fallback).
  const chainRun = useAppStore(
    useShallow((s) => {
      const sid = s.agentSessionId;
      if (s.draftSession || s.sessionSwitching) return { run: null, ownerSid: null };
      const own = sid !== null ? s.chainRunBySession[sid] : undefined;
      if (own && own.status !== 'completed') return { run: own, ownerSid: sid as string };
      // New/switch is a display boundary. Late background frames may refresh the
      // project anchor for Writing/history, but cannot attach that owner to this conversation.
      if (s.agentChainFallbackHidden) return { run: null, ownerSid: null };
      const projectKey =
        s.currentProject?.path !== undefined
          ? normalizeProjectPathForCompare(s.currentProject.path)
          : null;
      const anchorSid = projectKey !== null ? s.chainRunAnchorByProject?.[projectKey] : undefined;
      const anchored =
        anchorSid !== undefined && anchorSid !== sid ? s.chainRunBySession[anchorSid] : undefined;
      if (anchored && anchored.status !== 'completed')
        return { run: anchored, ownerSid: anchorSid };
      return { run: null, ownerSid: null };
    }),
  );
  const chainStreamLength = chainRun.run?.streamText.length ?? 0;
  const chainCardMounted = chainRun.run ? 1 : 0;

  const enhancedSessionScope = useAppStore(
    useShallow((s) =>
      !s.draftSession && !s.sessionSwitching && s.currentProject?.path && s.agentSessionId
        ? {
            kind: 'session' as const,
            projectPath: s.currentProject.path,
            sessionId: s.agentSessionId,
          }
        : null,
    ),
  );
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedSessionScope);
  const enhancedGoalCursor = useMemo(
    () =>
      enhancedRuntime.goals.reduce(
        (acc, item) => acc + item.goal.revision,
        enhancedRuntime.goals.length,
      ),
    [enhancedRuntime.goals],
  );
  const {
    hasPausedChapterEnhancedGoal,
    hasLiveChatEnhancedGoal,
    hasSettledChatEnhancedGoal,
    activeEnhancedModelLabel,
  } = useMemo(() => {
    let pausedChapter = false;
    let liveChat = false;
    let settledChat = false;
    let activeModelRaw: string | undefined;
    for (const item of enhancedRuntime.goals) {
      const state = deriveEnhancedGoalState(item.goal, item.busy);
      if (
        isChapterEnhancedGoalFamily(item.goal.family) &&
        (state.isPaused || state.canContinueOriginalWorkflow)
      ) {
        pausedChapter = true;
      }
      if (item.goal.family === 'chat') {
        if (state.isRunning || state.isPaused || state.canContinueOriginalWorkflow) {
          liveChat = true;
        } else if (state.isCompleted || state.isCancelled) {
          settledChat = true;
        }
      }
      if (!activeModelRaw && (state.isRunning || item.busy === 'continue')) {
        const meta = getEnhancedGoalProcessMeta(item.goal);
        if (meta.activeModelLabel) activeModelRaw = meta.activeModelLabel;
      }
    }
    return {
      hasPausedChapterEnhancedGoal: pausedChapter,
      hasLiveChatEnhancedGoal: liveChat,
      hasSettledChatEnhancedGoal: settledChat,
      activeEnhancedModelLabel: activeModelRaw,
    };
  }, [enhancedRuntime.goals]);

  const {
    fallbackNotices,
    modelConfigForChip,
    selectionNotices,
    bridgeNotices,
    runOutcome,
    activeModelRetry,
    runtimeIncidentCount,
  } = useAppStore(
    useShallow((s) => {
      const sid = s.agentSessionId;
      return {
        fallbackNotices:
          sid !== null ? (s.modelFallbackNotices[sid] ?? EMPTY_NOTICES) : EMPTY_NOTICES,
        modelConfigForChip: s.modelConfig as ModelConfig | undefined,
        selectionNotices:
          sid !== null
            ? (s.modelSelectionNotices?.[sid] ?? EMPTY_SELECTION_NOTICES)
            : EMPTY_SELECTION_NOTICES,
        bridgeNotices:
          sid !== null
            ? (s.bridgeNoticesBySession[sid] ?? EMPTY_BRIDGE_NOTICES)
            : EMPTY_BRIDGE_NOTICES,
        runOutcome: sid !== null ? s.runOutcomeBySession?.[sid] : undefined,
        activeModelRetry: sid !== null ? s.modelRetryBySession?.[sid] : undefined,
        runtimeIncidentCount: s.runtimeIncidentCards?.length ?? 0,
      };
    }),
  );
  const generating = loading || hasStreamingMessage;
  const isDialoguePendingError = isEnhancedDialoguePendingError(error);
  const prevGeneratingRef = useRef(generating);
  useEffect(() => {
    const started = !prevGeneratingRef.current && generating;
    prevGeneratingRef.current = generating;
    if (started && enhancedSessionScope) {
      void enhancedRuntime.refresh();
    }
  }, [generating, enhancedSessionScope, enhancedRuntime.refresh]);

  useEffect(() => {
    if (isDialoguePendingError && !hasLiveChatEnhancedGoal && hasSettledChatEnhancedGoal) {
      clearAgentError();
    }
  }, [
    isDialoguePendingError,
    hasLiveChatEnhancedGoal,
    hasSettledChatEnhancedGoal,
    clearAgentError,
  ]);

  const activeEnhancedModelName = useMemo(
    () => resolveEnhancedModelDisplayName(activeEnhancedModelLabel, modelConfigForChip),
    [activeEnhancedModelLabel, modelConfigForChip],
  );
  const bridgeNoticesSettledOk = runOutcome === 'ok' && !generating;

  // Session & status selectors for scroll state and turn rendering.
  const agentSessionId = useAppStore((s) => s.agentSessionId);
  const runPhaseSummary = useSessionRunPhaseSummary(agentSessionId);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path);
  const opinionReceiptsByMessageId = useSessionOpinionReceipts(
    agentSessionId,
    currentProjectPath,
    renderableMessages,
  );
  // Only animate incrementally appended messages (skip initial load, session switch, and settled history).
  const enterDecisionRef = useRef<{
    primed: boolean;
    sid: string | null;
    decisions: Map<string, boolean>;
  }>({
    primed: false,
    sid: agentSessionId,
    decisions: new Map(),
  });
  const enteringMessages = useMemo(() => {
    const memo = enterDecisionRef.current;
    const sidChanged = memo.sid !== agentSessionId;
    memo.sid = agentSessionId;
    if (sidChanged) memo.decisions.clear();
    const incoming = messages.filter((m) => !memo.decisions.has(m.id));
    const animate = memo.primed && !sidChanged && incoming.length > 0 && incoming.length <= 2;
    for (const m of incoming) memo.decisions.set(m.id, animate && m.settledHistory !== true);
    memo.primed = true;
    return memo.decisions;
  }, [messages, agentSessionId]);
  const toolPhase = useAppStore((s) => s.toolPhase);
  const agentViewReadonly = useAppStore((s) => s.agentViewReadonly);
  const pendingQuestionCount = useAppStore((s) => {
    const sid = s.agentSessionId;
    return sid !== null ? (s.pendingQuestionsBySession?.[sid]?.length ?? 0) : 0;
  });
  const sessionPhaseRunning = useAppStore((s) => {
    const sid = s.agentSessionId;
    if (sid === null) return false;
    const run = s.agentRunStates?.[sid];
    return run?.phase === 'running' && run.sessionRole !== 'child';
  });
  const activeSessionRunning = useAppStore((s) => s.activeSessionRunning);
  const sessionActive =
    pendingQuestionCount === 0 &&
    (activeSessionRunning ||
      loading ||
      (sessionPhaseRunning &&
        !agentViewReadonly &&
        chainRun.run?.status !== 'running' &&
        runOutcome !== 'aborted' &&
        runOutcome !== 'error'));
  const turnNarrativeReadMap = useMemo(
    () => deriveTurnNarrativeReadSummaries(renderableMessages, resolvedToolCallIds, sessionActive),
    [renderableMessages, resolvedToolCallIds, sessionActive],
  );
  const suppressedProposalMessageIds = useMemo(
    () => deriveSuppressedDeepInquiryProposalMessageIds(renderableMessages),
    [renderableMessages],
  );
  const toolPhaseLabel = useMemo(() => {
    if (!toolPhase || toolPhase.sid !== agentSessionId || toolPhase.count < 10 || !sessionActive) {
      return undefined;
    }
    return t('agent.toolPhaseProgress', {
      count: toolPhase.count,
      seconds: Math.max(1, Math.round((toolPhase.lastAt - toolPhase.firstAt) / 1000)),
    });
  }, [toolPhase, agentSessionId, sessionActive, t]);
  const showCurrentModelChip = Boolean(activeEnhancedModelName);
  const followRevision = [
    contentRevisionCursor,
    loading ? 1 : 0,
    error ?? '',
    activeModelRetry ? JSON.stringify(activeModelRetry) : '',
    runOutcome ?? '',
    agentSessionStatus ?? '',
    chainCardMounted,
    chainStreamLength,
    enhancedGoalCursor,
    fallbackNotices.length,
    selectionNotices.length,
    bridgeNotices.length,
    runtimeIncidentCount,
  ].join('|');
  const subtleRevision = `${toolPhaseLabel ?? ''}|${showCurrentModelChip ? 1 : 0}`;
  const { showNewContentHint, handleNewContentHintClick } = useAgentMessageScroll({
    containerRef,
    bottomRef,
    virtualListRef,
    scrollHandleRef,
    turns,
    messages,
    agentSessionId,
    active,
    returnTrigger,
    pendingQuestionCount,
    followRevision,
    subtleRevision,
  });

  const pausedReviewForView = useChapterReviewStore((s) =>
    agentSessionId !== null ? s.pausedReviewBySession[agentSessionId] : undefined,
  );
  const chainResumeAvailable =
    chainRun.run?.status === 'paused' &&
    !chainRun.run.runId &&
    !pausedReviewForView &&
    chainRun.ownerSid !== null;
  const handleChainResume = () => {
    const ownerSid = chainRun.ownerSid;
    const projectPath = useAppStore.getState().currentProject?.path;
    if (!ownerSid || !projectPath) return;
    void resumeChapterChain({ projectPath, sessionId: ownerSid, action: 'continue' })
      .then((summary) => {
        if (summary.status !== 'error') return;
        const busy = parseChainBusyError(summary.errors);
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        if (busy) {
          if (busy.kind === 'chain_run_active') showChainRunBusyToast(locale);
          else {
            showRunBusyToast({
              heldBySessionId: busy.heldBySessionId,
              projectPath: busy.projectPath,
              locale,
              onJump: (sid) => {
                void useAppStore.getState().switchAgentSession(sid);
              },
            });
          }
          return;
        }
        useToastStore
          .getState()
          .showToast(
            t('agent.chainCard.resumeFailed', { error: summary.errors.join('; ') }),
            'error',
          );
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        useToastStore
          .getState()
          .showToast(t('agent.chainCard.resumeFailed', { error: msg }), 'error');
      });
  };

  const handleContinueFromCheckpoint = useCallback(async () => {
    const ownerSid = chainRun.ownerSid;
    if (!ownerSid) return;
    const state = useAppStore.getState();
    const canFallbackToChat =
      !retryScope.disabled && retryScope.sessionId === ownerSid && Boolean(retryScope.projectPath);
    await useChapterReviewStore.getState().reviewContinue(ownerSid, undefined, {
      suppressAuthorityRevokedToast: canFallbackToChat,
    });
    const latest = useAppStore.getState();
    const resumeErr = useChapterReviewStore.getState().reviewResumeErrorBySession?.[ownerSid];
    const stillCanFallbackToChat =
      canFallbackToChat &&
      !latest.activeSessionRunning &&
      !latest.sessionSwitching &&
      !latest.agentViewReadonly &&
      latest.agentSessionId === ownerSid &&
      Boolean(retryScope.projectPath) &&
      sameProjectPath(latest.currentProject?.path, retryScope.projectPath);
    if (resumeErr?.code === 'authority-revoked' && stillCanFallbackToChat) {
      const completedStepCount =
        chainRun.run?.completedNodeCount ?? chainRun.run?.completedNodes?.length ?? 0;
      const continuePrompt =
        completedStepCount > 0
          ? t('agent.chainCard.continueFromStep', { step: completedStepCount + 1 })
          : t('agent.chainCard.continueChapter');
      const sent = await sendAgentMessage(continuePrompt);
      if (sent) {
        useChapterReviewStore.getState().clearReviewResumeError(ownerSid);
      } else {
        useToastStore.getState().showToast(resumeErr.message, 'warning', 6000);
      }
    }
  }, [
    chainRun.ownerSid,
    chainRun.run?.completedNodeCount,
    chainRun.run?.completedNodes?.length,
    retryScope.disabled,
    retryScope.projectPath,
    retryScope.sessionId,
    sendAgentMessage,
    t,
  ]);

  const hasSessionTailError = Boolean(
    (error && !isDialoguePendingError) ||
      (!loading && agentSessionStatus === 'interrupted' && !hasLiveChatEnhancedGoal),
  );
  const lastTurnBlock = turns[turns.length - 1];
  const lastTurnSettledProse =
    lastTurnBlock?.type === 'turn' && isTurnSettledProseBlock(lastTurnBlock);
  const showPendingTurnThinkingRow =
    sessionActive && (turns.length === 0 || lastTurnBlock?.type === 'user' || lastTurnSettledProse);

  const resolveActivePhaseLabel = (block: AssistantTurnBlock): string | undefined => {
    if (runPhaseSummary.stalled) {
      return resolveRunPhaseLabel(runPhaseSummary.phase, t, { stalled: true, silentSeconds: 60 });
    }
    if (runPhaseSummary.phase) {
      return resolveRunPhaseLabel(runPhaseSummary.phase, t);
    }
    for (let i = block.steps.length - 1; i >= 0; i -= 1) {
      const step = block.steps[i]!;
      if (step.type === 'tool-calling') {
        return t('agent.toolCalling', { name: toolLabel(step.toolName, t) });
      }
      if (step.type === 'tool-call') {
        return toolLabel(step.call.name, t);
      }
      if (step.type === 'children') {
        const liveGroup = [...step.groups].reverse().find((g) => hasLivePlaceholder(g.messages));
        if (liveGroup) {
          return roleLabel(liveGroup.role, t);
        }
      }
    }
    if (toolPhaseLabel) return toolPhaseLabel;
    if (block.steps.some((s) => s.type === 'reasoning' && s.message.streaming === true)) {
      return t('agent.statusThinking');
    }
    return undefined;
  };

  return (
    <div className="agent-messages" ref={containerRef}>
      {messages.length === 0 && !loading && (
        <>
          <AgentWelcome
            locale={resolvedLocale}
            greeting={t('agent.welcomeGreeting', { name: leaderDisplayName })}
            title={
              emptyPhase === 'loading'
                ? t('agent.emptyLoadingTitle')
                : emptyPhase === 'manuscript'
                  ? t('agent.emptyPhaseManuscriptTitle')
                  : emptyPhase === 'outline'
                    ? t('agent.emptyPhaseOutlineTitle')
                    : t('agent.emptyTitle')
            }
            hint={
              emptyPhase === 'loading'
                ? undefined
                : emptyPhase === 'manuscript'
                  ? t('agent.emptyPhaseManuscriptMeta', { count: emptyChapterCount })
                  : emptyPhase === 'outline'
                    ? t('agent.emptyPhaseOutlineHint')
                    : t('agent.emptyHint')
            }
            chips={
              emptyPhase === 'loading'
                ? []
                : emptyPhase === 'manuscript'
                  ? [t('agent.emptyChipContinue'), t('agent.emptyChipCheckSetting')]
                  : emptyPhase === 'outline'
                    ? [t('agent.emptyChipOutlineStart'), t('agent.emptyChipOutlineDiscuss')]
                    : [
                        t('agent.emptyChipPerson'),
                        t('agent.emptyChipWorld'),
                        t('agent.emptyChipHook'),
                      ]
            }
            onChip={(chip) => {
              void sendAgentMessage(chip);
            }}
          />
          {emptyPhase !== 'loading' && (
            <div
              className="agent-screenwriting-starters"
              data-testid="agent-screenwriting-starters"
            >
              <span className="agent-screenwriting-starters__label">
                <FluentIcon name="sparkle" />
                {t('agent.screenwritingStarters.label')}
              </span>
              <div className="agent-screenwriting-starters__chips">
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  data-testid="agent-starter-screenwriting"
                  onClick={() => {
                    void sendAgentMessage(t('agent.screenwritingStarters.sceneConceptionPrompt'));
                  }}
                >
                  {t('agent.screenwritingStarters.sceneConceptionLabel')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  data-testid="agent-starter-opening"
                  onClick={() => {
                    void sendAgentMessage(t('agent.screenwritingStarters.openingAuditPrompt'));
                  }}
                >
                  {t('agent.screenwritingStarters.openingAuditLabel')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  data-testid="agent-starter-writers-room"
                  onClick={() => {
                    void sendAgentMessage(t('agent.screenwritingStarters.writersRoomPrompt'));
                  }}
                >
                  {t('agent.screenwritingStarters.writersRoomLabel')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
      <VirtualList
        ref={virtualListRef}
        as="none"
        items={turns}
        scrollElementRef={containerRef}
        estimateSize={(i) => (turns[i]?.type === 'user' ? 76 : 220)}
        overscan={8}
        threshold={40}
        measureDynamic
        getItemKey={(block) => (block.type === 'user' ? block.message.id : block.key)}
        renderItem={(block, bi, { measureRef }) => {
          if (block.type === 'user') {
            const isLatest = block.message === lastMessage;
            const item = (
              <AgentMessageItem
                manuscriptSessionId={manuscriptSessionId}
                onOpenRecall={onOpenRecall}
                key={block.message.id}
                message={block.message}
                isLatest={isLatest}
                resolvedToolCallIds={resolvedToolCallIds}
                canTruncateFrom={!loading && canTruncateFrom.get(block.message.id) === true}
                onTruncateFrom={handleTruncateFrom}
                enter={enteringMessages.get(block.message.id) === true}
              />
            );
            return measureRef ? (
              <div key={block.message.id} data-index={bi} ref={measureRef}>
                {item}
              </div>
            ) : (
              item
            );
          }
          const isLastTurn = bi === turns.length - 1;
          const blockHasStreamingProse = block.prose.some((m) => {
            if (m.role !== 'assistant' || m.streaming !== true) return false;
            const tag = parseChildTag(m.content ?? '');
            const body = tag ? tag.rest : (m.content ?? '');
            return (
              sanitizeAgentDisplayContent(extractDeepInquiryProposals(body).cleanText).trim()
                .length > 0
            );
          });
          const blockSettledProse = isTurnSettledProseBlock(block);
          const turnActive =
            isLastTurn && sessionActive && !blockHasStreamingProse && !blockSettledProse;
          const activePhaseLabel = turnActive ? resolveActivePhaseLabel(block) : undefined;
          const proseIds = new Set(block.prose.map((m) => m.id));
          const fallbackSummaries: TurnNarrativeReadSummary[] = [];
          for (const id of block.messageIds) {
            if (proseIds.has(id)) continue;
            const summary = turnNarrativeReadMap.get(id);
            if (summary && !fallbackSummaries.includes(summary)) fallbackSummaries.push(summary);
          }
          return (
            <ManuscriptOriginContext.Provider key={block.key} value={manuscriptSessionId}>
              <div className="agent-turn" data-index={bi} ref={measureRef}>
                {turnActive && block.steps.length === 0 ? (
                  <InlineNotice
                    intent="neutral"
                    compact
                    animated={false}
                    className="agent-turn-thinking-row closure-agent-thinking"
                    role="status"
                    aria-label={t('agent.generating')}
                  >
                    <AgentRunPhaseIndicator
                      sessionId={agentSessionId}
                      active={sessionActive}
                      t={t}
                    />
                  </InlineNotice>
                ) : null}
                <AssistantTurnTrace
                  steps={block.steps}
                  allMessages={messages}
                  lastMessage={lastMessage}
                  agentLoading={sessionActive}
                  resolvedToolCallIds={resolvedToolCallIds}
                  foremostChildGroup={foremostLiveChildGroup}
                  onInspectChild={onInspectChild}
                  turnActive={turnActive}
                  activePhaseLabel={activePhaseLabel}
                />
                {fallbackSummaries.map((summary) => {
                  const targetMsg = renderableMessageById.get(summary.targetMessageId);
                  return (
                    <NarrativeTurnReadSummaryView
                      key={`turn-narrative-${summary.turnId}-${summary.targetMessageId}`}
                      summary={summary}
                      recallEntryId={targetMsg ? recallNativeEntryId(targetMsg) : undefined}
                      onOpenRecall={onOpenRecall}
                    />
                  );
                })}
                {block.prose.map((msg) => {
                  const isLatest = msg === lastMessage;
                  const parsedTag = parseChildTag(msg.content ?? '');
                  const isStandaloneChild = parsedTag !== null;
                  const bodyText = parsedTag ? parsedTag.rest : (msg.content ?? '');
                  if (
                    msg.role === 'assistant' &&
                    msg.streaming === true &&
                    bodyText.trim().length === 0 &&
                    !msg.nativeOutcome
                  ) {
                    return null;
                  }
                  return (
                    <AgentMessageItem
                      manuscriptSessionId={manuscriptSessionId}
                      onOpenRecall={onOpenRecall}
                      key={msg.id}
                      message={msg}
                      proseOnly={!isStandaloneChild}
                      isLatest={isLatest}
                      resolvedToolCallIds={resolvedToolCallIds}
                      canTruncateFrom={!loading && canTruncateFrom.get(msg.id) === true}
                      onTruncateFrom={handleTruncateFrom}
                      enter={enteringMessages.get(msg.id) === true}
                      turnNarrativeRead={turnNarrativeReadMap.get(msg.id)}
                      suppressDeepInquiryProposal={suppressedProposalMessageIds.has(msg.id)}
                      suppressNativeOutcome={
                        hasSessionTailError && isLastTurn && msg === lastMessage
                      }
                      opinionReceipt={extractMessageOpinionReceipt(msg, opinionReceiptsByMessageId)}
                    />
                  );
                })}
              </div>
            </ManuscriptOriginContext.Provider>
          );
        }}
      />
      {showPendingTurnThinkingRow && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-turn-thinking-row closure-agent-thinking"
          role="status"
          aria-label={t('agent.generating')}
        >
          <AgentRunPhaseIndicator sessionId={agentSessionId} active={sessionActive} t={t} />
        </InlineNotice>
      )}
      {chainRun.run && (
        <ChainRunCard
          run={chainRun.run}
          sessionId={chainRun.ownerSid ?? undefined}
          onResume={chainResumeAvailable ? handleChainResume : undefined}
          onContinueFromCheckpoint={() => {
            void handleContinueFromCheckpoint();
          }}
          onRetry={
            retryMessage && !retryScope.disabled
              ? () => {
                  if (chainRun.ownerSid) {
                    useChapterReviewStore.getState().clearReviewResumeError(chainRun.ownerSid);
                  }
                  if (retryScope.sessionId && retryScope.projectPath) {
                    void sendAgentMessage(retryMessage.content, {
                      projectPath: retryScope.projectPath,
                      sessionId: retryScope.sessionId,
                      messageId: retryMessage.id,
                    });
                  } else {
                    void sendAgentMessage(retryMessage.content);
                  }
                }
              : undefined
          }
        />
      )}
      {chainRun.run && Boolean(chainRun.run.runId) && chainRun.ownerSid && !retryScope.disabled && (
        <WritingPausedRun
          sessionId={chainRun.ownerSid}
          run={chainRun.run}
          hideTerminalContinue
          suppressedByEnhancedGoal={hasPausedChapterEnhancedGoal}
        />
      )}
      {fallbackNotices.length > 0 && (
        <div className="agent-fallback-notices">
          {fallbackNotices.map((notice) => (
            <ModelFallbackNoticeStrip
              key={notice.id}
              notice={notice}
              t={t}
              modelConfig={modelConfigForChip}
            />
          ))}
        </div>
      )}
      {/* 9.8 W3（design D9/§3）：模型选中通知条——本次 run 派发的成员各自用哪个模型发言
          （运行阶段可见性 + 议会候选署名的呈现面）。mirror 回退通知条形态。 */}
      {selectionNotices.length > 0 && (
        <div className="agent-fallback-notices">
          {selectionNotices.map((notice) => {
            const noticeChildSid = (notice as ModelSelectionNotice & { childSessionId?: string })
              .childSessionId;
            const councilState = findCouncilMemberState(councilStates, {
              noticeId: notice.id,
              childSessionId: noticeChildSid,
              role: notice.scopeLabel,
            });
            return (
              <ModelSelectionNoticeStrip
                key={notice.id}
                notice={notice}
                councilState={councilState}
                t={t}
                modelConfig={modelConfigForChip}
              />
            );
          })}
        </div>
      )}
      {bridgeNotices.length > 0 && (
        <div
          className={`agent-bridge-notices${bridgeNoticesSettledOk ? ' agent-bridge-notices--settled-ok' : ''}`}
        >
          {bridgeNotices.map((notice) => (
            <BridgeNoticeStrip key={notice.id} notice={notice} t={t} />
          ))}
        </div>
      )}
      {Boolean(activeEnhancedModelName) && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-current-model-chip"
          role="status"
        >
          <AgentFluentIcon name="neurology" />
          <span className="agent-current-model-label">{t('agent.currentModel')}</span>
          <span className="agent-current-model-value">{activeEnhancedModelName}</span>
        </InlineNotice>
      )}
      {activeModelRetry && !error && <ModelRetryNoticeStrip retry={activeModelRetry} t={t} />}
      <AgentAttentionRail
        resolvedLocale={resolvedLocale}
        projectPath={enhancedSessionScope?.projectPath}
        sessionId={enhancedSessionScope?.sessionId ?? retryScope.sessionId}
        enhancedStatus={enhancedRuntime.status}
        enhancedGoals={enhancedRuntime.goals}
        onRetryEnhanced={() => {
          void enhancedRuntime.refresh();
        }}
        hasLiveChatEnhancedGoal={hasLiveChatEnhancedGoal}
        isDialoguePendingError={isDialoguePendingError}
        showNativeResponseUnavailable={Boolean(
          !loading &&
            !error &&
            lastMessage?.role === 'assistant' &&
            !lastMessage.streaming &&
            Boolean(lastMessage.reasoning) &&
            !(lastMessage.content ?? '').trim() &&
            !lastMessage.toolCalls?.length &&
            !lastMessage.nativeOutcome,
        )}
        showTurnStoppedLine={canContinueAbortedTurn({
          isRunning: loading,
          hasStreamingMessage,
          error,
          agentSessionStatus,
          runOutcome,
          messages,
          lastRenderableMessage: lastMessage,
          disabled: retryScope.disabled,
        })}
        hasSessionTailError={hasSessionTailError}
        error={error}
        generating={generating}
        retryScope={retryScope}
        retryMessage={retryMessage}
        hasTurnCheckpoint={hasTurnCheckpoint}
        onRetryMessage={() => {
          if (!retryMessage) return;
          if (retryScope.sessionId && retryScope.projectPath) {
            void sendAgentMessage(retryMessage.content, {
              projectPath: retryScope.projectPath,
              sessionId: retryScope.sessionId,
              messageId: retryMessage.id,
            });
          } else {
            void sendAgentMessage(retryMessage.content);
          }
        }}
        onResumeContinue={() => {
          void resumeAgentTurn({
            mode: 'continue',
            ...(retryMessage ? { targetUserMessageId: retryMessage.id } : {}),
          });
        }}
        onResumeRerun={() => {
          if (!retryMessage) return;
          void resumeAgentTurn({
            mode: 'rerun',
            targetUserMessageId: retryMessage.id,
          });
        }}
        onClearAgentError={clearAgentError}
        onResumeChapterChain={
          chainRun.ownerSid
            ? () => {
                if (chainResumeAvailable) handleChainResume();
                else void handleContinueFromCheckpoint();
              }
            : undefined
        }
        onRetryIncidentManual={
          (retryMessage || hasTurnCheckpoint) && !retryScope.disabled
            ? (card) => {
                if (card.subsystem !== 'dialogue' && card.subsystem !== 'provider') return;
                if (hasTurnCheckpoint && retryScope.sessionId && retryScope.projectPath) {
                  void resumeAgentTurn({
                    mode: 'continue',
                    ...(retryMessage ? { targetUserMessageId: retryMessage.id } : {}),
                  });
                  return;
                }
                if (!retryMessage) return;
                if (retryScope.sessionId && retryScope.projectPath) {
                  void sendAgentMessage(retryMessage.content, {
                    projectPath: retryScope.projectPath,
                    sessionId: retryScope.sessionId,
                    messageId: retryMessage.id,
                  });
                } else {
                  void sendAgentMessage(retryMessage.content);
                }
              }
            : undefined
        }
        t={t}
      />
      {showNewContentHint && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-new-content-pill"
          onClick={handleNewContentHintClick}
        >
          <AgentFluentIcon name="expand_more" />
          <span>{t('agent.newContentHint')}</span>
        </Button>
      )}
      <div ref={bottomRef} />
    </div>
  );
}

/**
 * 09-12 子2：单条回退通知（「A 失败（配额或限流）→ 已切换 B」+ 链节点/子代理范围标注）。
 * 失败原因取 classifyGenerationFailure 的 kind 前缀映射短标签（未知 kind 回显原文前缀）。
 */
function ModelFallbackNoticeStrip({
  notice,
  t,
  modelConfig,
}: {
  notice: ModelFallbackNotice;
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig | undefined;
}) {
  const kindKey = fallbackKindLabelKey(notice.reason);
  const reasonLabel = kindKey ? t(kindKey) : notice.reason.split(':')[0]?.trim() || notice.reason;
  return (
    <InlineNotice
      intent="info"
      iconName="refresh"
      compact
      role="status"
      className="agent-fallback-notice"
    >
      {t('agent.modelFallbackNotice', {
        from: modelDisplayName(modelConfig, notice.from),
        to: modelDisplayName(modelConfig, notice.to),
        reason: reasonLabel,
      })}
      {notice.scopeLabel ? (
        <span className="agent-fallback-notice-scope"> · {notice.scopeLabel}</span>
      ) : null}
    </InlineNotice>
  );
}

/**
 * 9.8 创作模式 W3（design D9/§3）：单条模型选中通知（「成员将以模型 M 发言」+ 角色标注）
 * —— mirror ModelFallbackNoticeStrip 形态（细条 role=status，非弹窗打扰；复用同一 CSS
 * 形态类）。scopeLabel 经 roleLabel 人类可读化（`·` 后模型后缀原样保留——并组判别信息）。
 * CR-09-23-e9-8-11：模型单显——override 实收成员的 role 后缀（`·<modelId>`）与正文
 * display name 是同一模型的后缘重复；后缀与本次选中 modelId 一致时从 scope 剥掉，
 * 模型只由正文 friendly 名呈现一次（role base 保留为 scope 标注，归属信息不丢）。
 */
function modelSelectionNoticeKey(status: CouncilMemberState['status'] | undefined): string {
  switch (status) {
    case 'queued':
      return 'agent.modelSelectionNotice';
    case 'running':
      return 'agent.modelSelectionNoticeRunning';
    case 'completed':
      return 'agent.modelSelectionNoticeCompleted';
    case 'partial':
      return 'agent.modelSelectionNoticePartial';
    case 'failed':
      return 'agent.modelSelectionNoticeFailed';
    case 'aborted':
      return 'agent.modelSelectionNoticeAborted';
    case 'unknown':
    default:
      return 'agent.modelSelectionNoticeHistorical';
  }
}

function ModelSelectionNoticeStrip({
  notice,
  councilState,
  t,
  modelConfig,
}: {
  notice: ModelSelectionNotice & { childSessionId?: string };
  councilState?: CouncilMemberState;
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig | undefined;
}) {
  const translateRole = (k: string) => t(k);
  let scopeText: string | undefined;
  const rawRole = notice.scopeLabel ?? councilState?.role;
  if (rawRole) {
    const parts = rawRole.split('·');
    if (parts.length >= 2 && parts[1] === notice.modelId) {
      const stripped = [parts[0], ...parts.slice(2)].join('·');
      scopeText = roleLabel(stripped, translateRole);
    } else {
      scopeText = roleLabel(rawRole, translateRole);
    }
  }
  const perspective = councilState?.perspective?.trim();
  if (perspective && (!scopeText || !scopeText.includes(perspective))) {
    scopeText = scopeText ? `${scopeText} · ${perspective}` : perspective;
  }
  const status = councilState?.status;
  const modelText = modelDisplayName(modelConfig, { keyId: notice.keyId, modelId: notice.modelId });
  const mainCopy = t(modelSelectionNoticeKey(status), { model: modelText });
  const reason = councilState?.reason?.trim();
  const reasonText = reason ? t('agent.councilStatusReason', { reason }) : undefined;

  const noticeIntent =
    status === 'failed' || status === 'aborted' || status === 'partial'
      ? 'warning'
      : status === 'completed'
        ? 'success'
        : 'neutral';

  return (
    <div
      className={`agent-fallback-notice-host${status ? ` agent-fallback-notice--${status}` : ''}`}
      data-council-status={status ?? 'historical'}
      title={reasonText ? `${mainCopy} — ${reasonText}` : mainCopy}
    >
      <InlineNotice
        intent={noticeIntent}
        iconName="people"
        compact
        role="status"
        className={`agent-fallback-notice${status ? ` agent-fallback-notice--${status}` : ''}`}
      >
        {mainCopy}
        {scopeText ? <span className="agent-fallback-notice-scope"> · {scopeText}</span> : null}
        {reasonText ? <span className="agent-fallback-notice-reason"> · {reasonText}</span> : null}
      </InlineNotice>
    </div>
  );
}

/** Single bridge runtime notice strip (adjacent identical kind+toolName collapsed in dispatcher). */
function BridgeNoticeStrip({
  notice,
  t,
}: {
  notice: BridgeNotice;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const meta = bridgeNoticePresentationOf(notice.notice);
  return (
    <InlineNotice
      intent={meta.tone === 'warn' ? 'warning' : 'neutral'}
      iconName={meta.tone === 'warn' ? 'warning' : 'info'}
      compact
      role="status"
      className={`agent-bridge-notice agent-bridge-notice--${meta.tone}`}
    >
      {t(meta.key)}
      {notice.toolName ? (
        <span className="agent-bridge-notice-scope"> · {notice.toolName}</span>
      ) : null}
      {notice.count !== undefined && notice.count > 1 ? (
        <span className="agent-bridge-notice-scope">
          {' '}
          {t('agent.bridgeNoticeRepeatSuffix', { n: notice.count })}
        </span>
      ) : null}
    </InlineNotice>
  );
}

type BridgeNoticePresentation = { icon: string; key: string; tone: 'neutral' | 'warn' };

const BRIDGE_NOTICE_PRESENTATION: Record<BridgeNotice['notice'], BridgeNoticePresentation> = {
  sendback: { icon: 'replay', key: 'agent.bridgeNoticeSendback', tone: 'neutral' },
  'sendback-missed': { icon: 'warning', key: 'agent.bridgeNoticeSendbackMissed', tone: 'warn' },
  'soft-denied': { icon: 'gpp_maybe', key: 'agent.bridgeNoticeSoftDenied', tone: 'warn' },
  'builtin-tool-started': {
    icon: 'open_in_new',
    key: 'agent.bridgeNoticeBuiltinTool',
    tone: 'warn',
  },
  'builtin-tool-denied': {
    icon: 'block',
    key: 'agent.bridgeNoticeBuiltinToolDenied',
    tone: 'warn',
  },
  'skill-narrow-denied': {
    icon: 'filter_alt',
    key: 'agent.bridgeNoticeSkillNarrowDenied',
    tone: 'warn',
  },
  'stall-nudged': { icon: 'fast_forward', key: 'agent.bridgeNoticeStallNudged', tone: 'neutral' },
};

/**
 * 未知 kind 兜底条目：wire 事件（IPC 载荷）不经 schema 校验，kind 可以是本版本不认识的
 * 字符串（主进程更新 / 事件形态漂移）——旧行为是 `BRIDGE_NOTICE_PRESENTATION[kind]` 取到
 * undefined 后 `meta.tone` 直接 TypeError，整个 agent 面板渲染崩溃（白屏）。
 * 兜底取中性条目 + 说人话文案（不泄露原始 kind 这类实现词）；仍渲染 = 不静默（运行阶段
 * 可见性纪律），但不谎报语义。
 */
const UNKNOWN_BRIDGE_NOTICE_PRESENTATION: BridgeNoticePresentation = {
  icon: 'info',
  key: 'agent.bridgeNoticeUnknown',
  tone: 'neutral',
};

/** kind → 呈现条目；未登记 kind 落兜底（`kind` 按 wire 字符串处理，非封闭枚举假设）。 */
function bridgeNoticePresentationOf(kind: string): BridgeNoticePresentation {
  return (
    (BRIDGE_NOTICE_PRESENTATION as Record<string, BridgeNoticePresentation | undefined>)[kind] ??
    UNKNOWN_BRIDGE_NOTICE_PRESENTATION
  );
}
