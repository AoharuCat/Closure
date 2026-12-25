import type { StoreApi } from 'zustand';
import type { DeepInquiryDesktopApi } from '@closure/shared-contracts';
import {
  deepInquiryApi,
  getDeepInquiryBridgeOrNull,
  hasWave18DeepInquiryBridge,
} from '../api/deepInquiryApi';
import { applyDeepInquiryRetryEvent, dropRecordKey } from './deepInquiryStateHelpers';
import { sameProjectPath } from './projectRunBusy';
import { setActiveDeepInquiryCount } from './domainActiveRunRegistry';
import { markDeepInquiryStoreEventBound } from './lazyEventBridges';
import { useAppStore } from './appStore';
import {
  sisterStreamKey,
  type DeepInquiryIncomingEvent,
  type DeepInquiryStoreState,
} from './deepInquiryTypes';
import type { DeepInquirySetFn } from './deepInquiryPanoramaActions';

export function syncDeepInquiryActiveCount(
  runs: DeepInquiryStoreState['diRuns'],
  readingStartingCount: number,
  readingSessions: DeepInquiryStoreState['diReadingSessions'],
): void {
  const activeRuns = runs.filter(
    (r) =>
      r.status === 'running' ||
      r.status === 'pending' ||
      r.status === 'paused' ||
      r.status === 'awaiting-author',
  ).length;
  const activeReadings =
    readingStartingCount +
    readingSessions.filter((s) => s.status === 'running' || s.status === 'active').length;
  setActiveDeepInquiryCount(activeRuns + activeReadings);
}

export interface StreamHandlerDeps {
  get: () => DeepInquiryStoreState;
  set: DeepInquirySetFn;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  scheduleRefresh: (key: string, delayMs: number, fn: () => void) => void;
  schedulePersistStreaming: (projectPath: string, streaming: Record<string, string>) => void;
  nextCardBoardReqSeq: () => number;
  latestCardBoardSeqByRunId: Map<string, number>;
  retryingCardIdsByRunId: Map<string, Set<string>>;
}

export function createDeepInquiryStreamHandler(deps: StreamHandlerDeps) {
  const {
    get,
    set,
    getProjectEpoch,
    isCurrentProjectScope,
    scheduleRefresh,
    schedulePersistStreaming,
    nextCardBoardReqSeq,
    latestCardBoardSeqByRunId,
    retryingCardIdsByRunId,
  } = deps;

  return (event: DeepInquiryIncomingEvent, opts?: { debounceMs?: number }): void => {
    const activeProject = useAppStore.getState().currentProject?.path;
    if (!activeProject || !sameProjectPath(activeProject, event.projectPath)) return;
    const delayMs = opts?.debounceMs ?? 0;
    const schedule = (key: string, fn: () => void) => scheduleRefresh(key, delayMs, fn);

    if (event.kind === 'sister-delta') {
      if (!event.runId || !event.cardId || (!event.resetStream && !event.deltaText)) return;
      const runId = event.runId;
      const cardId = event.cardId;
      const key = sisterStreamKey(runId, cardId);
      const delta = event.deltaText ?? '';
      const retrySet = retryingCardIdsByRunId.get(runId);
      const wasRetrying = retrySet?.delete(cardId) ?? false;
      if (retrySet && retrySet.size === 0) retryingCardIdsByRunId.delete(runId);
      const bgRetryCount = wasRetrying ? (retrySet?.size ?? 0) : undefined;
      let nextStreamingForPersist: Record<string, string> | null = null;
      set((state) => {
        const targetDetail =
          state.diDetailByRunId[runId] ??
          (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
        const patch = applyDeepInquiryRetryEvent(
          targetDetail,
          state.diRuns,
          state.diCurrentRunId,
          event,
          bgRetryCount,
        );
        const prev = event.resetStream ? '' : (state.diStreamingByCard[key] ?? '');
        const nextStreaming = { ...state.diStreamingByCard, [key]: prev + delta };
        nextStreamingForPersist = nextStreaming;
        return {
          diStreamingByCard: nextStreaming,
          ...(patch.changed
            ? {
                diRuns: patch.runs,
                ...(patch.detail
                  ? {
                      diDetailByRunId: { ...state.diDetailByRunId, [runId]: patch.detail },
                      ...(state.diCurrentRunId === runId ? { diCurrentDetail: patch.detail } : {}),
                    }
                  : {}),
              }
            : {}),
        };
      });
      if (nextStreamingForPersist) schedulePersistStreaming(activeProject, nextStreamingForPersist);
      return;
    }

    if (event.kind === 'card-completed' && event.runId && event.cardId) {
      const runId = event.runId;
      const cardId = event.cardId;
      const key = sisterStreamKey(runId, cardId);
      const retrySet = retryingCardIdsByRunId.get(runId);
      const wasRetrying = retrySet?.delete(cardId) ?? false;
      if (retrySet && retrySet.size === 0) retryingCardIdsByRunId.delete(runId);
      const bgRetryCount = wasRetrying ? (retrySet?.size ?? 0) : undefined;
      let nextStreamingForPersist: Record<string, string> | null = null;
      set((state) => {
        const targetDetail =
          state.diDetailByRunId[runId] ??
          (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
        const retryPatch = applyDeepInquiryRetryEvent(
          targetDetail,
          state.diRuns,
          state.diCurrentRunId,
          event,
          bgRetryCount,
        );
        const hasStream = Object.prototype.hasOwnProperty.call(state.diStreamingByCard, key);
        if (!hasStream && !retryPatch.changed) return {};
        const nextStreaming = hasStream
          ? dropRecordKey(state.diStreamingByCard, key)
          : state.diStreamingByCard;
        if (hasStream) nextStreamingForPersist = nextStreaming;
        return {
          ...(hasStream ? { diStreamingByCard: nextStreaming } : {}),
          ...(retryPatch.changed
            ? {
                diRuns: retryPatch.runs,
                ...(retryPatch.detail
                  ? {
                      diDetailByRunId: { ...state.diDetailByRunId, [runId]: retryPatch.detail },
                      ...(state.diCurrentRunId === runId
                        ? { diCurrentDetail: retryPatch.detail }
                        : {}),
                    }
                  : {}),
              }
            : {}),
        };
      });
      if (nextStreamingForPersist) schedulePersistStreaming(activeProject, nextStreamingForPersist);
    }

    if ((event.kind === 'card-retrying' || event.kind === 'node-retrying') && event.runId) {
      const runId = event.runId;
      const retryKey = event.cardId ?? event.nodeId ?? '__run__';
      let setForRun = retryingCardIdsByRunId.get(runId);
      if (!setForRun) {
        setForRun = new Set<string>();
        retryingCardIdsByRunId.set(runId, setForRun);
      }
      setForRun.add(retryKey);
      const bgRetryCount = setForRun.size;
      set((state) => {
        const targetDetail =
          state.diDetailByRunId[runId] ??
          (state.diCurrentRunId === runId ? state.diCurrentDetail : null);
        const retryPatch = applyDeepInquiryRetryEvent(
          targetDetail,
          state.diRuns,
          state.diCurrentRunId,
          event,
          bgRetryCount,
        );
        if (!retryPatch.changed) return {};
        return {
          diRuns: retryPatch.runs,
          ...(retryPatch.detail
            ? {
                diDetailByRunId: { ...state.diDetailByRunId, [runId]: retryPatch.detail },
                ...(state.diCurrentRunId === runId ? { diCurrentDetail: retryPatch.detail } : {}),
              }
            : {}),
        };
      });
    }

    if (event.kind === 'reading-turn-updated') {
      schedule('readingList', () => {
        void get().diLoadReadingSessions();
      });
      if (event.readingSessionId) {
        const targetSid = event.readingSessionId;
        const tracked =
          get().diCurrentReadingId === targetSid ||
          Boolean(get().diReadingDetailBySessionId[targetSid]);
        if (tracked) {
          schedule(`reading:${targetSid}`, () => {
            void get().diOpenReadingSession(targetSid, undefined, { silent: true });
            if (hasWave18DeepInquiryBridge()) void get().diLoadReadingDagGraph(targetSid);
          });
        }
      }
      return;
    }

    const isWave18Milestone =
      event.kind === 'inquiry_milestone' ||
      event.kind === 'branch-awaiting-author' ||
      event.kind === 'limits-updated' ||
      event.kind === 'plan-changed' ||
      event.kind === 'gap-tree-updated';
    if (isWave18Milestone && event.runId) {
      set({
        diLastMilestoneEvent: {
          runId: event.runId,
          kind: event.kind,
          nodeId: event.nodeId,
          promptSummary: event.promptSummary,
          timestampMs: event.timestampMs ?? Date.now(),
        },
      });
    }

    schedule('listRuns', () => {
      void get().diLoadRuns();
    });
    if (!event.runId) return;
    const targetRunId = event.runId;
    if (get().diCurrentRunId === targetRunId) {
      schedule(`run:${targetRunId}`, () => {
        if (get().diCurrentRunId === targetRunId) {
          void get().diRefreshCurrentRun();
          if (isWave18Milestone && hasWave18DeepInquiryBridge()) {
            void get().diLoadLivingGapTree(targetRunId, { includeCoverageAudit: true });
          }
        }
      });
      return;
    }
    if (isWave18Milestone && hasWave18DeepInquiryBridge()) {
      schedule(`tree:${targetRunId}`, () => {
        void get().diLoadLivingGapTree(targetRunId, {
          includeCoverageAudit: false,
          focusOnly: true,
        });
      });
    }
    if (get().diCardBoardsByRunId[targetRunId]) {
      const originEpoch = getProjectEpoch();
      const refreshBoard = () => {
        const seq = nextCardBoardReqSeq();
        latestCardBoardSeqByRunId.set(targetRunId, seq);
        void (async () => {
          try {
            const detail = await deepInquiryApi.getRunDetail({
              projectPath: activeProject,
              runId: targetRunId,
              includeApplyPlanCandidates: true,
            });
            if (
              !detail.ok ||
              latestCardBoardSeqByRunId.get(targetRunId) !== seq ||
              !isCurrentProjectScope(originEpoch, activeProject)
            )
              return;
            set((state) => {
              const prevBoard = state.diCardBoardsByRunId[targetRunId];
              if (!prevBoard) return {};
              return {
                diDetailByRunId: { ...state.diDetailByRunId, [targetRunId]: detail },
                diCardBoardsByRunId: {
                  ...state.diCardBoardsByRunId,
                  [targetRunId]: {
                    ...prevBoard,
                    cards: detail.cards,
                    status:
                      detail.run?.status === 'completed'
                        ? 'completed'
                        : detail.run?.status === 'error'
                          ? 'partial_error'
                          : 'running',
                  },
                },
              };
            });
          } catch {
            // Ignore transient IPC failure during stream refresh
          }
        })();
      };
      schedule(`board:${targetRunId}`, refreshBoard);
    }
  };
}

let activeBoundBridge: DeepInquiryDesktopApi | null = null;
let activeBridgeUnsub: (() => void) | null = null;

export function ensureDeepInquiryEventSubscription(
  store: Pick<StoreApi<DeepInquiryStoreState>, 'getState'>,
): void {
  const currentBridge = getDeepInquiryBridgeOrNull();
  if (currentBridge === activeBoundBridge) return;
  if (activeBridgeUnsub) {
    try {
      activeBridgeUnsub();
    } catch {
      /* noop */
    }
    activeBridgeUnsub = null;
  }
  activeBoundBridge = currentBridge;
  if (currentBridge && typeof currentBridge.onEvent === 'function') {
    markDeepInquiryStoreEventBound();
    activeBridgeUnsub = currentBridge.onEvent((ev) => {
      store.getState().diApplyStreamEvent(ev, { debounceMs: 180 });
    });
  }
}
