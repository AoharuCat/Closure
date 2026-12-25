import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepInquiryStreamEvent,
  DeepReadingSessionSummary,
  LivingGapTreeSnapshot,
} from '@closure/shared-contracts';
import { removeOpenTabId, writePersistedOpenTabs } from './deepInquiryMultiOpenHelpers';
import type {
  DeepInquiryAwaitingBranchFocus,
  DeepInquiryDetailTabTarget,
  DeepInquiryLinkTab,
  DeepInquiryStoreState,
} from './deepInquiryTypes';

export function dropRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

export function dropPrefixedEntries<T>(
  record: Record<string, T>,
  prefix: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith(prefix)) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : record;
}

export function deriveAwaitingBranchFocus(
  tree: LivingGapTreeSnapshot | null | undefined,
): DeepInquiryAwaitingBranchFocus | null {
  if (!tree) return null;
  const firstPrompt = Array.isArray(tree.awaitingPrompts) ? tree.awaitingPrompts[0] : undefined;
  if (firstPrompt) {
    return {
      runId: tree.runId,
      runTitle: tree.title,
      nodeId: firstPrompt.nodeId,
      nodeTitle: firstPrompt.title,
      realDepth: firstPrompt.realDepth,
      prompt: firstPrompt.prompt,
    };
  }
  const awaitingNode = Array.isArray(tree.nodes)
    ? tree.nodes.find((n) => n.lifecycleState === 'awaiting_author' && n.pendingAuthorPrompt)
    : undefined;
  if (awaitingNode?.pendingAuthorPrompt) {
    return {
      runId: tree.runId,
      runTitle: tree.title,
      nodeId: awaitingNode.nodeId,
      nodeTitle: awaitingNode.title,
      realDepth: awaitingNode.realDepth,
      prompt: awaitingNode.pendingAuthorPrompt,
    };
  }
  return null;
}

const LINK_TAB_TO_DETAIL: Record<DeepInquiryLinkTab, DeepInquiryDetailTabTarget> = {
  report: 'report',
  cards: 'sisters',
  triage: 'contradictions',
  route: 'divergence',
  coverage: 'coverage',
  dag: 'dag',
};

export function mapInquiryLinkTabToDetailTab(
  tab?: DeepInquiryLinkTab,
  cardId?: string,
): DeepInquiryDetailTabTarget | null {
  return (tab ? LINK_TAB_TO_DETAIL[tab] : undefined) ?? (cardId ? 'sisters' : null);
}

export function pruneCompletedStreamingEntries(
  streaming: Record<string, string>,
  runId: string,
  cards: ReadonlyArray<{ cardId: string; status: string; sealedBodyMarkdown?: string }> | undefined,
): Record<string, string> {
  if (!cards || cards.length === 0) return streaming;
  let next: Record<string, string> | null = null;
  for (const card of cards) {
    if (card.status !== 'completed' && !card.sealedBodyMarkdown) continue;
    const key = `${runId}:${card.cardId}`;
    if (Object.prototype.hasOwnProperty.call(streaming, key)) {
      if (!next) next = { ...streaming };
      delete next[key];
    }
  }
  return next ?? streaming;
}

export function buildArchivedRunStatePatch(
  state: DeepInquiryStoreState,
  runId: string,
  archivedRun: DeepInquiryRunSummary | undefined,
  nowMs: number,
  projectPath: string,
): Partial<DeepInquiryStoreState> {
  const nextOpenRunIds = removeOpenTabId(state.diOpenRunIds, runId);
  writePersistedOpenTabs(projectPath, {
    runIds: nextOpenRunIds,
    readingIds: state.diOpenReadingIds,
  });
  const patchArchived = (run: DeepInquiryRunSummary): DeepInquiryRunSummary => ({
    ...run,
    archivedAtMs: nowMs,
  });
  const cached = state.diDetailByRunId[runId];
  const nextDetailByRunId = cached
    ? {
        ...state.diDetailByRunId,
        [runId]: {
          ...cached,
          run: archivedRun ?? (cached.run ? patchArchived(cached.run) : undefined),
        },
      }
    : state.diDetailByRunId;
  return {
    diRunsError: null,
    diOpenRunIds: nextOpenRunIds,
    diDetailByRunId: nextDetailByRunId,
    diAwaitingFocusByRunId: dropRecordKey(state.diAwaitingFocusByRunId, runId),
    diRuns: state.diRuns.map((r) => (r.runId === runId ? (archivedRun ?? patchArchived(r)) : r)),
    ...(state.diCurrentRunId === runId
      ? { diCurrentRunId: null, diCurrentDetail: null, diDetailError: null, diDetailLoading: false }
      : {}),
  };
}

export function buildDeletedRunStatePatch(
  state: DeepInquiryStoreState,
  runId: string,
  projectPath: string,
): Partial<DeepInquiryStoreState> {
  const nextOpenRunIds = removeOpenTabId(state.diOpenRunIds, runId);
  writePersistedOpenTabs(projectPath, {
    runIds: nextOpenRunIds,
    readingIds: state.diOpenReadingIds,
  });
  return {
    diRunsError: null,
    diOpenRunIds: nextOpenRunIds,
    diRuns: state.diRuns.filter((r) => r.runId !== runId),
    diDetailByRunId: dropRecordKey(state.diDetailByRunId, runId),
    diDetailErrorByRunId: dropRecordKey(state.diDetailErrorByRunId, runId),
    diAwaitingFocusByRunId: dropRecordKey(state.diAwaitingFocusByRunId, runId),
    diLivingGapTreeByRunId: dropRecordKey(state.diLivingGapTreeByRunId, runId),
    diCoverageAuditByRunId: dropRecordKey(state.diCoverageAuditByRunId, runId),
    diRunDraftByRunId: dropRecordKey(state.diRunDraftByRunId, runId),
    diCardDraftByKey: dropPrefixedEntries(state.diCardDraftByKey, `${runId}:`),
    diCardBoardsByRunId: dropRecordKey(state.diCardBoardsByRunId, runId),
    diStreamingByCard: dropPrefixedEntries(state.diStreamingByCard, `${runId}:`),
    diBranchDryRunByRunId: dropRecordKey(state.diBranchDryRunByRunId, runId),
    diBranchBusyByRunId: dropRecordKey(state.diBranchBusyByRunId, runId),
    diBranchErrorByRunId: dropRecordKey(state.diBranchErrorByRunId, runId),
    ...(state.diCurrentRunId === runId
      ? { diCurrentRunId: null, diCurrentDetail: null, diDetailError: null, diDetailLoading: false }
      : {}),
  };
}

export function patchRunSummaryInState(
  state: DeepInquiryStoreState,
  updatedRun: DeepInquiryRunSummary,
): Pick<DeepInquiryStoreState, 'diRuns' | 'diDetailByRunId' | 'diCurrentDetail'> {
  const rid = updatedRun.runId;
  const cached = state.diDetailByRunId[rid];
  const nextCached = cached ? { ...cached, run: updatedRun } : undefined;
  return {
    diRuns: state.diRuns.map((r) => (r.runId === rid ? updatedRun : r)),
    diDetailByRunId: nextCached
      ? { ...state.diDetailByRunId, [rid]: nextCached }
      : state.diDetailByRunId,
    diCurrentDetail:
      state.diCurrentDetail && state.diCurrentRunId === rid
        ? (nextCached ?? { ...state.diCurrentDetail, run: updatedRun })
        : state.diCurrentDetail,
  };
}

export function upsertReadingSessionSummary(
  sessions: readonly DeepReadingSessionSummary[],
  session: DeepReadingSessionSummary | undefined,
): DeepReadingSessionSummary[] {
  if (!session) return [...sessions];
  return sessions.some((s) => s.sessionId === session.sessionId)
    ? sessions.map((s) => (s.sessionId === session.sessionId ? session : s))
    : [session, ...sessions];
}

export function computeReadingStartDoneBusy(
  state: Pick<DeepInquiryStoreState, 'diCurrentReadingId' | 'diReadingActionBusyBySessionId'>,
  nextStarting: number,
): boolean {
  return Boolean(
    state.diCurrentReadingId
      ? state.diReadingActionBusyBySessionId[state.diCurrentReadingId]
      : nextStarting > 0,
  );
}

export function buildDeletedReadingStatePatch(
  state: DeepInquiryStoreState,
  sessionId: string,
  projectPath: string,
): { patch: Partial<DeepInquiryStoreState>; nextReadingToOpen: string | null } {
  const nextOpenReadingIds = removeOpenTabId(state.diOpenReadingIds, sessionId);
  writePersistedOpenTabs(projectPath, {
    runIds: state.diOpenRunIds,
    readingIds: nextOpenReadingIds,
  });
  const closingCurrent = state.diCurrentReadingId === sessionId;
  const nextReadingToOpen = closingCurrent ? (nextOpenReadingIds[0] ?? null) : null;
  const nextBusyById = dropRecordKey(state.diReadingActionBusyBySessionId, sessionId);
  return {
    nextReadingToOpen,
    patch: {
      diReadingSessions: state.diReadingSessions.filter((s) => s.sessionId !== sessionId),
      diOpenReadingIds: nextOpenReadingIds,
      diReadingDetailBySessionId: dropRecordKey(state.diReadingDetailBySessionId, sessionId),
      diReadingDagGraphBySessionId: dropRecordKey(state.diReadingDagGraphBySessionId, sessionId),
      diReadingActionBusyBySessionId: nextBusyById,
      diReadingErrorBySessionId: dropRecordKey(state.diReadingErrorBySessionId, sessionId),
      diReadingDraftBySessionId: dropRecordKey(state.diReadingDraftBySessionId, sessionId),
      ...(closingCurrent
        ? {
            diCurrentReadingId: nextReadingToOpen,
            diCurrentReadingDetail: nextReadingToOpen
              ? (state.diReadingDetailBySessionId[nextReadingToOpen] ?? null)
              : null,
            diReadingDagGraph: nextReadingToOpen
              ? (state.diReadingDagGraphBySessionId[nextReadingToOpen] ?? null)
              : null,
            diReadingError: null,
            diReadingActionBusy: nextReadingToOpen
              ? Boolean(nextBusyById[nextReadingToOpen])
              : false,
          }
        : {}),
    },
  };
}

export function buildClosedReadingTabPatch(
  state: DeepInquiryStoreState,
  sessionId: string,
  projectPath: string | null,
): {
  patch: Partial<DeepInquiryStoreState>;
  closingCurrent: boolean;
  nextReadingToOpen: string | null;
  nextRunToOpen: string | null;
} {
  const idx = state.diOpenReadingIds.indexOf(sessionId);
  const nextOpenReadingIds = removeOpenTabId(state.diOpenReadingIds, sessionId);
  writePersistedOpenTabs(projectPath, {
    runIds: state.diOpenRunIds,
    readingIds: nextOpenReadingIds,
  });
  if (state.diCurrentReadingId !== sessionId) {
    return {
      patch: { diOpenReadingIds: nextOpenReadingIds },
      closingCurrent: false,
      nextReadingToOpen: null,
      nextRunToOpen: null,
    };
  }
  const nextReadingToOpen =
    nextOpenReadingIds.length > 0
      ? (nextOpenReadingIds[Math.min(Math.max(0, idx), nextOpenReadingIds.length - 1)] ?? null)
      : null;
  const nextRunToOpen =
    !nextReadingToOpen && state.diOpenRunIds.length > 0
      ? (state.diOpenRunIds[state.diOpenRunIds.length - 1] ?? null)
      : null;
  return {
    closingCurrent: true,
    nextReadingToOpen,
    nextRunToOpen,
    patch: {
      diOpenReadingIds: nextOpenReadingIds,
      diCurrentReadingId: nextReadingToOpen,
      diCurrentReadingDetail: nextReadingToOpen
        ? (state.diReadingDetailBySessionId[nextReadingToOpen] ?? null)
        : null,
      diReadingDagGraph: nextReadingToOpen
        ? (state.diReadingDagGraphBySessionId[nextReadingToOpen] ?? null)
        : null,
      diReadingError: nextReadingToOpen
        ? (state.diReadingErrorBySessionId[nextReadingToOpen] ?? null)
        : null,
      diReadingActionBusy: nextReadingToOpen
        ? Boolean(state.diReadingActionBusyBySessionId[nextReadingToOpen])
        : false,
      diReadingDagLoading: false,
    },
  };
}

export function buildPromoteReadingNotePatch(
  state: DeepInquiryStoreState,
  promotedRun: DeepInquiryRunSummary,
  sessionId: string,
  turnId: string | undefined,
  projectPath: string,
  nextOpenRunIds: string[],
): Partial<DeepInquiryStoreState> {
  writePersistedOpenTabs(projectPath, {
    runIds: nextOpenRunIds,
    readingIds: state.diOpenReadingIds,
  });
  const targetReading =
    state.diReadingDetailBySessionId[sessionId] ??
    (state.diCurrentReadingId === sessionId ? state.diCurrentReadingDetail : null);
  const patchedReading =
    targetReading && turnId
      ? {
          ...targetReading,
          turns: targetReading.turns.map((turn) =>
            turn.turnId === turnId ? { ...turn, promotedRunId: promotedRun.runId } : turn,
          ),
        }
      : targetReading;
  return {
    diWorkbenchMode: 'inquiry' as const,
    diCurrentRunId: promotedRun.runId,
    diOpenRunIds: nextOpenRunIds,
    diRuns: [promotedRun, ...state.diRuns.filter((r) => r.runId !== promotedRun.runId)],
    ...(patchedReading
      ? {
          diReadingDetailBySessionId: {
            ...state.diReadingDetailBySessionId,
            [sessionId]: patchedReading,
          },
          ...(state.diCurrentReadingId === sessionId
            ? { diCurrentReadingDetail: patchedReading }
            : {}),
        }
      : {}),
  };
}

/**
 * Applies live `card-retrying` / `node-retrying` / `sister-delta` / `card-completed` retry
 * transitions onto in-memory Deep Inquiry detail & run summary (both active and background runs).
 */
export function applyDeepInquiryRetryEvent(
  detail: DeepInquiryDetailResult | null,
  runs: DeepInquiryRunSummary[],
  currentRunId: string | null,
  event: DeepInquiryStreamEvent,
  backgroundRetryingCount?: number,
): {
  detail: DeepInquiryDetailResult | null;
  runs: DeepInquiryRunSummary[];
  changed: boolean;
} {
  if (!event.runId) return { detail, runs, changed: false };
  const detailMatchesEvent = Boolean(
    detail && (detail.run ? detail.run.runId === event.runId : currentRunId === event.runId),
  );

  if (
    (event.kind === 'card-retrying' && event.cardId) ||
    (event.kind === 'node-retrying' && event.nodeId)
  ) {
    const isCard = event.kind === 'card-retrying';
    let nextDetail = detail;
    let nextCount = backgroundRetryingCount ?? 1;
    if (detail && detailMatchesEvent) {
      const nextCards = isCard
        ? detail.cards.map((c) =>
            c.cardId === event.cardId
              ? { ...c, status: 'retrying' as const, retryState: event.retryState }
              : c,
          )
        : detail.cards;
      const nextNodes = event.nodeId
        ? detail.nodes.map((n) =>
            n.nodeId === event.nodeId
              ? { ...n, status: 'retrying' as const, retryState: event.retryState }
              : n,
          )
        : detail.nodes;
      nextCount = isCard
        ? Math.max(nextCards.filter((c) => c.status === 'retrying').length, 1)
        : Math.max(detail.run?.retryingCardsCount ?? 0, 1);
      const nextRun = detail.run ? { ...detail.run, retryingCardsCount: nextCount } : detail.run;
      nextDetail = { ...detail, run: nextRun, cards: nextCards, nodes: nextNodes };
    }
    const nextRuns = runs.map((r) =>
      r.runId === event.runId
        ? { ...r, retryingCardsCount: Math.max(r.retryingCardsCount ?? 0, nextCount) }
        : r,
    );
    return { detail: nextDetail, runs: nextRuns, changed: true };
  }

  const isRecoveryEvent =
    (event.kind === 'sister-delta' &&
      event.cardId &&
      (event.resetStream || Boolean(event.deltaText))) ||
    (event.kind === 'card-completed' && Boolean(event.cardId));

  if (isRecoveryEvent && event.cardId) {
    if (detail && detailMatchesEvent) {
      const target = detail.cards.find((c) => c.cardId === event.cardId);
      if (
        target &&
        (target.status === 'retrying' ||
          target.status === 'pending' ||
          target.retryState !== undefined)
      ) {
        const nextStatus =
          event.kind === 'card-completed' ? ('completed' as const) : ('running' as const);
        const nextCards = detail.cards.map((card) =>
          card.cardId === event.cardId
            ? { ...card, status: nextStatus, retryState: undefined }
            : card,
        );
        const retryingCount = nextCards.filter((c) => c.status === 'retrying').length;
        const activeCount = nextCards.filter(
          (c) => c.status === 'running' || c.status === 'retrying',
        ).length;
        const patchRun = (r: DeepInquiryRunSummary): DeepInquiryRunSummary => ({
          ...r,
          retryingCardsCount: retryingCount,
          activeSistersCount: Math.max(r.activeSistersCount, activeCount),
        });
        const nextRun = detail.run ? patchRun(detail.run) : detail.run;
        const nextRuns = runs.map((r) => (r.runId === event.runId ? patchRun(r) : r));
        return {
          detail: { ...detail, run: nextRun, cards: nextCards },
          runs: nextRuns,
          changed: true,
        };
      }
    } else {
      const matchedRun = runs.find((r) => r.runId === event.runId);
      if (matchedRun && (matchedRun.retryingCardsCount ?? 0) > 0) {
        const nextCount =
          backgroundRetryingCount !== undefined
            ? backgroundRetryingCount
            : Math.max(0, (matchedRun.retryingCardsCount ?? 1) - 1);
        if (nextCount !== (matchedRun.retryingCardsCount ?? 0)) {
          const nextRuns = runs.map((r) =>
            r.runId === event.runId ? { ...r, retryingCardsCount: nextCount } : r,
          );
          return { detail, runs: nextRuns, changed: true };
        }
      }
    }
  }

  return { detail, runs, changed: false };
}

export function syncCachedDetailsWithRunList(
  state: Pick<
    DeepInquiryStoreState,
    'diRuns' | 'diDetailByRunId' | 'diCurrentDetail' | 'diCurrentRunId'
  >,
  freshRuns: readonly DeepInquiryRunSummary[],
): Pick<DeepInquiryStoreState, 'diDetailByRunId' | 'diCurrentDetail'> {
  const byId = new Map<string, DeepInquiryRunSummary>();
  for (const run of freshRuns) byId.set(run.runId, run);
  const nextDetailByRunId: Record<string, DeepInquiryDetailResult> = {};
  for (const [id, detail] of Object.entries(state.diDetailByRunId)) {
    const fresh = byId.get(id);
    if (fresh) nextDetailByRunId[id] = { ...detail, run: fresh };
  }
  const curId = state.diCurrentRunId ?? state.diCurrentDetail?.run?.runId ?? null;
  const freshCur = curId ? byId.get(curId) : undefined;
  const wasKnownRun = Boolean(curId && state.diRuns.some((r) => r.runId === curId));
  const nextCurrentDetail =
    state.diCurrentDetail && freshCur
      ? { ...state.diCurrentDetail, run: freshCur }
      : wasKnownRun && !freshCur
        ? null
        : state.diCurrentDetail;
  return { diDetailByRunId: nextDetailByRunId, diCurrentDetail: nextCurrentDetail };
}
