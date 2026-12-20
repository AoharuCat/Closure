import type { CSSProperties } from 'react';
import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  InquiryNodeView,
  InquirySisterCardView,
  LivingGapTreeSnapshot,
  SteerDeliveryStatus,
  SteerIntentKind,
} from '@closure/shared-contracts';
import {
  isCardStoppedOrFailed,
  stripInquiryCardTrailingJson,
  stripSisterToolCallTags,
  summarizeInquiryRunHealth,
} from './inquiryStatusFormat';

export const DI_WRAP_TEXT_STYLE: CSSProperties = { minWidth: 0, overflowWrap: 'anywhere' };
export const DI_BANNER_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 'var(--space-xs)',
  justifyContent: 'flex-end',
};
export const DI_CARD_ERROR_BODY_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--space-xs)',
  flex: '1 1 auto',
  minWidth: 0,
};
export const DI_CARD_ERROR_ACTIONS_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 'var(--space-xs)',
};

export function resolveAwaitingBranchPrompts(
  tree: LivingGapTreeSnapshot | null | undefined,
  nodes: readonly InquiryNodeView[] | undefined,
) {
  if (tree?.awaitingPrompts && tree.awaitingPrompts.length > 0) return tree.awaitingPrompts;
  const fromNodes = [];
  for (const node of nodes ?? []) {
    if (node.lifecycleState === 'awaiting_author' && node.pendingAuthorPrompt) {
      fromNodes.push({
        nodeId: node.nodeId,
        title: node.title,
        realDepth: node.realDepth ?? node.depth,
        prompt: node.pendingAuthorPrompt,
      });
    }
  }
  return fromNodes;
}

export function resolveHasSavedDivergenceDecision(
  detail: DeepInquiryDetailResult | null | undefined,
): boolean {
  if (!detail || detail.divergenceOptions.length === 0) return false;
  const validIds = new Set(detail.divergenceOptions.map((opt) => opt.optionId));
  return (
    (detail.selectedDivergenceOptionIds ?? []).some((id) => validIds.has(id)) ||
    Boolean(detail.authorDecisionNote?.trim())
  );
}

export function resolveActiveRunRawError(
  run: DeepInquiryRunSummary | null | undefined,
  detail: DeepInquiryDetailResult | null | undefined,
): string | null {
  if (run?.status !== 'error') return null;
  const errNode = detail?.nodes.find((n) => n.status === 'error');
  return (
    detail?.cards.find((c) => c.status === 'error')?.errorReason ||
    errNode?.errorReason ||
    errNode?.summaryExcerpt ||
    null
  );
}

export function resolveNextInspectorIds(
  displayCards: readonly InquirySisterCardView[],
  primaryId: string | null,
  secondaryId: string | null,
): { primaryId: string | null; secondaryId: string | null } {
  if (displayCards.length === 0) return { primaryId: null, secondaryId: null };
  const nextPrimary =
    primaryId && displayCards.some((c) => c.cardId === primaryId)
      ? primaryId
      : displayCards[0].cardId;
  const nextSecondary =
    secondaryId && displayCards.some((c) => c.cardId === secondaryId)
      ? secondaryId
      : (displayCards.find((c) => c.cardId !== nextPrimary)?.cardId ?? displayCards[0].cardId);
  return { primaryId: nextPrimary, secondaryId: nextSecondary };
}

export function sisterTabStatusModifier(status: InquirySisterCardView['status']): string {
  return status === 'error'
    ? ' di-sister-tab--error'
    : status === 'retrying'
      ? ' di-sister-tab--retrying'
      : '';
}

export const REFRAMED_CARD_ERROR_REASON = 'reframed-by-author-ruling';

export function isRetryableErrorCard(
  card: Pick<InquirySisterCardView, 'status' | 'errorReason'>,
): boolean {
  return card.status === 'error' && !/\breframed-by-author-ruling\b/i.test(card.errorReason ?? '');
}

export function resolveSisterCardBody(
  card: Pick<
    InquirySisterCardView,
    'status' | 'sealedBodyMarkdown' | 'streamingText' | 'summaryExcerpt'
  >,
  liveDelta: string | undefined,
): string {
  const fallbackBody = card.sealedBodyMarkdown || card.streamingText || card.summaryExcerpt || '';
  const rawBody = card.status !== 'completed' && liveDelta !== undefined ? liveDelta : fallbackBody;
  const cleaned = stripInquiryCardTrailingJson(stripSisterToolCallTags(rawBody));
  return cleaned || (card.summaryExcerpt ? stripSisterToolCallTags(card.summaryExcerpt) : '');
}

export function resolveInspectorCardSelection(
  input: {
    cards: readonly InquirySisterCardView[];
    filterNodeId?: string | null;
    filterCardIds?: readonly string[];
    nodeFilterFallbackNotice?: boolean;
  },
  primaryId: string | null,
  secondaryId: string | null,
): {
  displayCards: readonly InquirySisterCardView[];
  isNodeFallback: boolean;
  primaryCard: InquirySisterCardView | null;
  secondaryCard: InquirySisterCardView | null;
} {
  const { cards, filterNodeId, filterCardIds, nodeFilterFallbackNotice } = input;
  const idSet = filterCardIds && filterCardIds.length > 0 ? new Set(filterCardIds) : null;
  const filtered = filterNodeId
    ? cards.filter((c) => c.nodeId === filterNodeId || (idSet ? idSet.has(c.cardId) : false))
    : cards;
  const isNodeFallback = Boolean(
    cards.length > 0 && (nodeFilterFallbackNotice || (filterNodeId && filtered.length === 0)),
  );
  const displayCards = filtered.length > 0 ? filtered : cards;
  const primaryCard = displayCards.find((c) => c.cardId === primaryId) ?? displayCards[0] ?? null;
  const secondaryCard = primaryCard
    ? (displayCards.find((c) => c.cardId === secondaryId && c.cardId !== primaryCard.cardId) ??
      displayCards.find((c) => c.cardId !== primaryCard.cardId) ??
      null)
    : null;
  return { displayCards, isNodeFallback, primaryCard, secondaryCard };
}

export interface DeriveRunStatusLampOptions {
  cards?: readonly InquirySisterCardView[];
  nodes?: readonly InquiryNodeView[];
  remainingSeconds?: number | null;
}

export function deriveRunStatusLamp(
  run: DeepInquiryRunSummary,
  t: (k: string, vars?: Record<string, string | number>) => string,
  options?: DeriveRunStatusLampOptions,
): { tier: 'p0' | 'p1' | 'p2' | 'p3'; lampClass: string; label: string } {
  if (run.status === 'awaiting-author') {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--p0',
      label: t('deepCreative.v2.lampAwaitingAuthor', {
        count: Math.max(1, run.pendingAuthorDecisionCount),
      }),
    };
  }
  if (run.status === 'error') {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--error',
      label: t('deepCreative.v2.lampError'),
    };
  }
  const health = summarizeInquiryRunHealth(run, options?.cards, options?.nodes);
  if (health.isLeaseUnhealthy) {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--error',
      label: t('deepCreative.v2.lampInterrupted'),
    };
  }
  if (run.status === 'running' || run.status === 'pending') {
    if (health.errorCards > 0) {
      return {
        tier: 'p0',
        lampClass: 'di-status-lamp di-status-lamp--partial-error',
        label: t('deepCreative.v2.lampRunningPartialError', {
          failed: health.errorCards,
          total: Math.max(health.totalCards, health.errorCards),
        }),
      };
    }
    if (health.retryingCards > 0) {
      const retry = health.activeRetryState;
      const secs = options?.remainingSeconds ?? null;
      const retryLabel = retry
        ? retry.delayMs === 0 || (secs !== null && secs <= 0)
          ? t('deepCreative.v2.lampRetryingImmediate', {
              attempt: retry.attempt,
              max: retry.maxRetries,
            })
          : secs !== null
            ? t('deepCreative.v2.lampRetryingWithAttempt', {
                attempt: retry.attempt,
                max: retry.maxRetries,
                seconds: secs,
              })
            : t('deepCreative.v2.lampRetryingImmediate', {
                attempt: retry.attempt,
                max: retry.maxRetries,
              })
        : t('deepCreative.v2.lampRetrying', { count: health.retryingCards });
      return {
        tier: 'p1',
        lampClass: 'di-status-lamp di-status-lamp--retrying closure-di-lamp-running',
        label: retryLabel,
      };
    }
    return {
      tier: 'p1',
      lampClass: 'di-status-lamp di-status-lamp--p1 closure-di-lamp-running',
      label: t('deepCreative.v2.lampRunning', {
        sisters: run.activeSistersCount,
        round: run.dualLoopRound,
      }),
    };
  }
  if (run.unreadResults > 0) {
    return {
      tier: 'p2',
      lampClass: 'di-status-lamp di-status-lamp--p2',
      label: t('deepCreative.v2.lampUnread', { count: run.unreadResults }),
    };
  }
  if (run.status === 'paused') {
    return {
      tier: 'p3',
      lampClass: 'di-status-lamp di-status-lamp--paused',
      label: t('deepCreative.v2.lampPaused'),
    };
  }
  if (run.status === 'stopped') {
    return {
      tier: 'p3',
      lampClass: 'di-status-lamp di-status-lamp--p3',
      label: t('deepCreative.v2.lampStopped'),
    };
  }
  return {
    tier: 'p3',
    lampClass: 'di-status-lamp di-status-lamp--p3',
    label: t('deepCreative.v2.lampSettled'),
  };
}

export const STEER_INTENTS: ReadonlyArray<{ value: SteerIntentKind; labelKey: string }> = [
  { value: 'follow_up', labelKey: 'deepCreative.v2.sisters.intentFollowUp' },
  { value: 'hidden_lore', labelKey: 'deepCreative.v2.sisters.intentHiddenLore' },
  { value: 'course_correct', labelKey: 'deepCreative.v2.sisters.intentCourseCorrect' },
  { value: 'update_premise', labelKey: 'deepCreative.v2.sisters.intentUpdatePremise' },
];

export function receiptLabelKey(
  status: SteerDeliveryStatus,
  cardStatus: InquirySisterCardView['status'],
): { key: string; undelivered: boolean; icon?: 'check' } {
  if (status === 'queued' && (isCardStoppedOrFailed(cardStatus) || cardStatus === 'completed')) {
    return { key: 'deepCreative.v2.sisters.receiptUndeliveredStopped', undelivered: true };
  }
  switch (status) {
    case 'queued':
      return { key: 'deepCreative.v2.sisters.receiptQueued', undelivered: false };
    case 'injected':
      return { key: 'deepCreative.v2.sisters.receiptInjected', undelivered: false };
    case 'acknowledged':
      return {
        key: 'deepCreative.v2.sisters.receiptAcknowledged',
        undelivered: false,
        icon: 'check',
      };
  }
}
