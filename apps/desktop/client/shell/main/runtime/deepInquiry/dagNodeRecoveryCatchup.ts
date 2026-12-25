import {
  doesEffectiveRatingTrackAllowAdult,
  type CanonMemoryPolicy,
  type DeepInquiryRunSummary,
  type EffectiveRatingTrack,
  type InquiryNodeLifecycleState,
  type InquiryNodeView,
  type InquirySisterCardView,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import {
  resolveInquiryRunTrackExecutionContext,
  type InquiryRunTrackExecutionContext,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { syncNodeStatusFromCards } from '@closure/creative-domains/runtime/deepInquiry/inquiryStateSync';
import { MAX_CARD_DELIVERY_BYTES, verifySealedCardOnDisk } from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import type { RunSisterCardsBatchResult } from './sisterNetwork';
import { truncateUtf8WithNotice } from '@closure/creative-domains/runtime/deepInquiry/sisterPromptUtf8';
import {
  isDeepInquiryStoreOpen,
  type DeepInquirySqliteStore,
  type StoredInquiryRunConfig,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

export interface DeepInquiryScopedTrackInput {
  readonly allowAdult?: boolean;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly sessionTrackScope?: SessionTrackScope;
  readonly canonMemoryPolicy?: CanonMemoryPolicy;
}

export function dedupeTrimmedStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export interface SisterBatchTrackScope extends DeepInquiryScopedTrackInput {
  readonly allowAdult: boolean;
}

export function pickScopedTrackInput(
  input: DeepInquiryScopedTrackInput,
): DeepInquiryScopedTrackInput {
  return {
    ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
    ...(input.effectiveRatingTrack ? { effectiveRatingTrack: input.effectiveRatingTrack } : {}),
    ...(input.sessionTrackScope ? { sessionTrackScope: input.sessionTrackScope } : {}),
    ...(input.canonMemoryPolicy ? { canonMemoryPolicy: input.canonMemoryPolicy } : {}),
  };
}

export function resolveScopedTrackForNovelContext(params: {
  readonly input: DeepInquiryScopedTrackInput & { readonly allowAdult?: boolean };
  readonly bookDistributionProfile?: string;
  readonly resolveDefaultAllowAdult: (allowAdultOverride?: boolean) => boolean;
}): { readonly allowAdult: boolean; readonly effectiveRatingTrack: EffectiveRatingTrack } {
  const { input, bookDistributionProfile } = params;
  const clampedAllow =
    input.allowAdult === false ||
    input.sessionTrackScope === 'public' ||
    (input.effectiveRatingTrack !== undefined &&
      !doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack))
      ? false
      : input.allowAdult;
  const allowAdult = params.resolveDefaultAllowAdult(clampedAllow);
  const fallback: EffectiveRatingTrack = !allowAdult
    ? bookDistributionProfile === 'dual_track_hybrid'
      ? 'dual_track_public'
      : 'all_ages'
    : bookDistributionProfile === 'dual_track_hybrid'
      ? 'dual_track_adult'
      : 'adult_only';
  const effectiveRatingTrack =
    input.effectiveRatingTrack &&
    doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack) === allowAdult
      ? input.effectiveRatingTrack
      : fallback;
  return { allowAdult, effectiveRatingTrack };
}

export function syncActiveSistersIfStoreOpen(
  store: DeepInquirySqliteStore,
  projectRoot: string,
  runId: string,
  count: number,
): void {
  if (!store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
  try {
    store.updateRun(runId, { activeSistersCount: count });
  } catch {
    /* store closed during teardown */
  }
}

export function buildChaptersForDualTrackIsolation<
  T extends {
    id: string;
    title: string;
    chapterKind?: string;
    distributionMode?: string;
    canonMemoryPolicy?: CanonMemoryPolicy;
  },
>(params: {
  readonly allChapters: readonly T[];
  readonly targetChapterId?: string;
  readonly effectiveAsOfEpisodeId?: string;
  readonly allowAdult: boolean;
  readonly explicitCanonMemoryPolicy?: CanonMemoryPolicy;
  readonly overridesMap: Readonly<
    Record<
      string,
      {
        distributionPolicy?: {
          chapterKind?: string;
          distributionMode?: string;
          canonMemoryPolicy?: CanonMemoryPolicy;
        };
      }
    >
  >;
}): { readonly syntheticTargetId: string; readonly chaptersForIsolation: T[] } {
  const syntheticTargetId =
    params.targetChapterId?.trim() ||
    params.effectiveAsOfEpisodeId?.trim() ||
    '__deep_inquiry_mainline_target__';
  if (params.allChapters.some((c) => c.id === syntheticTargetId)) {
    return { syntheticTargetId, chaptersForIsolation: [...params.allChapters] };
  }
  const ov = params.overridesMap[syntheticTargetId]?.distributionPolicy;
  const canonMemoryPolicy = ov?.canonMemoryPolicy ?? params.explicitCanonMemoryPolicy;
  const synthetic = {
    id: syntheticTargetId,
    title: syntheticTargetId,
    chapterKind: ov?.chapterKind ?? 'mainline',
    distributionMode:
      ov?.distributionMode ?? (params.allowAdult ? 'internal_unlocked' : 'public_platform'),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
  } as T;
  return { syntheticTargetId, chaptersForIsolation: [...params.allChapters, synthetic] };
}

export function interruptRunningCardsForRun(store: DeepInquirySqliteStore, runId: string): void {
  const nowMs = Date.now();
  for (const card of store.listCards(runId)) {
    if (card.status === 'running') {
      store.upsertCard({ ...card, status: 'interrupted', updatedAtMs: nowMs });
    }
  }
}

export function persistSisterCardIfStoreOpen(
  store: DeepInquirySqliteStore,
  projectRoot: string,
  runId: string,
  card: InquirySisterCardView,
  toolTraces: string[],
  patch: Partial<InquirySisterCardView>,
  syncNode: boolean,
  isLiveRun?: boolean,
): void {
  if (!store.isOpen() || !isDeepInquiryStoreOpen(projectRoot)) return;
  try {
    store.upsertCard({ ...card, toolTraceSummary: toolTraces, ...patch, updatedAtMs: Date.now() });
    if (syncNode) syncNodeStatusFromCards(store, projectRoot, runId, card.nodeId, { isLiveRun });
  } catch {
    /* store closed during teardown */
  }
}

export function resetPartialNodesForStaticResume(params: {
  readonly store: DeepInquirySqliteStore;
  readonly runId: string;
  readonly nowMs: number;
  readonly isBudgetInterruptedCard?: (card: InquirySisterCardView) => boolean;
}): void {
  const { store, runId, nowMs, isBudgetInterruptedCard } = params;
  const cancelledNodeIds = new Set(
    store
      .listNodes(runId)
      .filter((n) => n.lifecycleState === 'cancelled')
      .map((n) => n.nodeId),
  );
  for (const node of store.listNodes(runId)) {
    if (node.lifecycleState === 'partial') {
      store.upsertNode({
        ...node,
        status: 'pending',
        lifecycleState: 'planning',
        updatedAtMs: nowMs,
      });
    }
  }
  if (!isBudgetInterruptedCard) return;
  for (const card of store.listCards(runId)) {
    if (!cancelledNodeIds.has(card.nodeId) && isBudgetInterruptedCard(card)) {
      store.upsertCard({ ...card, status: 'pending', errorReason: undefined, updatedAtMs: nowMs });
    }
  }
}

export function clampMarkdownToR52Limit(markdown: string): string {
  return truncateUtf8WithNotice(
    markdown,
    MAX_CARD_DELIVERY_BYTES,
    () => '\n\n> _[R52 安全截断：单卡定稿已限制在 1 MiB 以内]_',
  );
}

export function buildSisterTrackFieldsFromRun(input: {
  readonly projectRoot: string;
  readonly summary: DeepInquiryRunSummary;
  readonly config: StoredInquiryRunConfig;
}): SisterBatchTrackScope {
  const ctx: InquiryRunTrackExecutionContext = resolveInquiryRunTrackExecutionContext({
    projectRoot: input.projectRoot,
    storedRatingTrack: input.summary.ratingTrack ?? input.config.ratingTrack,
    targetChapterId: input.summary.targetChapterId ?? input.config.targetChapterId,
    asOfEpisodeId: input.config.asOfEpisodeId,
    sourceSessionId: input.summary.sourceSessionId ?? input.config.sourceSessionId,
  });
  return {
    allowAdult: ctx.allowAdult,
    effectiveRatingTrack: ctx.effectiveRatingTrack,
    sessionTrackScope: ctx.sessionTrackScope,
    ...(ctx.targetChapterId ? { targetChapterId: ctx.targetChapterId } : {}),
    ...(ctx.canonMemoryPolicy ? { canonMemoryPolicy: ctx.canonMemoryPolicy } : {}),
  };
}

export type AdvancedNodeRecoveryCatchupResult =
  | { readonly kind: 'continue'; readonly hadNewArtifacts: boolean }
  | { readonly kind: 'halted' }
  | { readonly kind: 'budget_exhausted' }
  | { readonly kind: 'failed'; readonly error: string };

/**
 * Catches up recovered `pending` / budget-interrupted cards on an already-advanced DAG node
 * (`diverging` / `filling_gaps` / `deciding`) without ever re-running SHA-256 sealed `completed` cards.
 */
export async function runAdvancedNodePendingRecoveryCatchup(params: {
  readonly projectRoot: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly startState: InquiryNodeLifecycleState;
  readonly store: DeepInquirySqliteStore;
  readonly shouldHalt: () => 'stop' | 'pause' | null;
  readonly isBudgetInterruptedCard: (card: InquirySisterCardView) => boolean;
  readonly isCardRetryActive?: (cardId: string) => boolean;
  readonly runBatch: (
    cards: InquirySisterCardView[],
    leaseCategory: 'sister' | 'followup' | 'red_team',
  ) => Promise<RunSisterCardsBatchResult>;
  readonly persistState: (
    lifecycleState: InquiryNodeLifecycleState,
    status: InquiryNodeView['status'],
    extra?: Partial<InquiryNodeView>,
  ) => InquiryNodeView;
  readonly currentNodeSummaryExcerpt?: string;
}): Promise<AdvancedNodeRecoveryCatchupResult> {
  const { projectRoot, runId, nodeId, store, startState } = params;
  const pendingRecoveryCards = store
    .listCards(runId)
    .filter(
      (c) =>
        c.nodeId === nodeId &&
        c.status !== 'completed' &&
        !params.isCardRetryActive?.(c.cardId) &&
        !verifySealedCardOnDisk(projectRoot, c).verified &&
        (c.status === 'pending' || params.isBudgetInterruptedCard(c)),
    );
  if (pendingRecoveryCards.length === 0) return { kind: 'continue', hadNewArtifacts: false };
  if (params.shouldHalt()) return { kind: 'halted' };

  store.updateRun(runId, { currentPhase: 'cards' });
  const recoveryBatch = await params.runBatch(pendingRecoveryCards, 'sister');
  if (recoveryBatch.budgetExhausted) {
    params.persistState('partial', 'blocked', {
      summaryExcerpt: '卡片补跑触及动态租约软上限，已优雅暂停等待提额无损续跑',
    });
    return { kind: 'budget_exhausted' };
  }
  if (params.shouldHalt() || recoveryBatch.pausedMidFlight) return { kind: 'halted' };

  const refreshed = store.listCards(runId).filter((c) => c.nodeId === nodeId);
  const active = refreshed.filter((c) => c.status !== 'interrupted');
  if (active.length > 0 && active.every((c) => c.status === 'error')) {
    return {
      kind: 'failed',
      error: active.find((c) => c.errorReason)?.errorReason ?? '节点所有调查卡片均执行失败',
    };
  }
  const completed = refreshed.filter((c) => c.status === 'completed');
  const verifiedIds = completed
    .filter((c) => verifySealedCardOnDisk(projectRoot, c).verified)
    .map((c) => c.cardId);
  const remainingErrors = refreshed.filter((c) => c.status === 'error');
  if (completed.length > 0) {
    params.persistState(startState, 'running', {
      coveredByCardIds: verifiedIds.length > 0 ? verifiedIds : completed.map((c) => c.cardId),
      coverageStatus: 'verified',
      summaryExcerpt: completed[0]?.summaryExcerpt ?? params.currentNodeSummaryExcerpt,
      errorReason: remainingErrors.length > 0 ? remainingErrors[0]?.errorReason : undefined,
      retryState: undefined,
    });
    emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
    return { kind: 'continue', hadNewArtifacts: true };
  }
  return { kind: 'continue', hadNewArtifacts: false };
}

export function computeInquiryBudgetTargets(
  base: Pick<DeepInquiryRunSummary, 'unlimitedCeiling' | 'softCeilingTokens' | 'tokensSettled'>,
  input: {
    readonly unlimitedCeiling?: boolean;
    readonly softCeilingTokens?: number;
    readonly addTokensDelta?: number;
  },
): { readonly nextUnlimited: boolean; readonly nextCeiling: number | undefined } {
  const nextUnlimited = input.unlimitedCeiling ?? base.unlimitedCeiling;
  let nextCeiling =
    input.softCeilingTokens !== undefined ? input.softCeilingTokens : base.softCeilingTokens;
  if (input.addTokensDelta !== undefined && input.addTokensDelta !== 0) {
    nextCeiling = Math.max(0, (nextCeiling ?? base.tokensSettled) + input.addTokensDelta);
  }
  return { nextUnlimited, nextCeiling };
}

export function buildInquiryBudgetRunPatch(params: {
  readonly config: StoredInquiryRunConfig | undefined;
  readonly unlimitedCeiling: boolean;
  readonly softCeilingTokens: number | undefined;
  readonly leaseHealth: DeepInquiryRunSummary['leaseHealth'];
  readonly settleAfterCurrentRound?: boolean;
}) {
  return {
    unlimitedCeiling: params.unlimitedCeiling,
    softCeilingTokens: params.softCeilingTokens ?? null,
    leaseHealth: params.leaseHealth,
    ...(params.config
      ? {
          config: {
            ...params.config,
            ...(params.settleAfterCurrentRound !== undefined
              ? { settleAfterCurrentRound: params.settleAfterCurrentRound }
              : {}),
            budget: {
              ...params.config.budget,
              unlimitedCeiling: params.unlimitedCeiling,
              ...(params.softCeilingTokens !== undefined
                ? { softCeilingTokens: params.softCeilingTokens }
                : {}),
            },
          },
        }
      : {}),
  };
}
