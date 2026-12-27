import type {
  DeepInquiryReadingDagActionInput,
  DeleteDeepReadingSessionResult,
  ReadingDagGraphSnapshot,
} from '@closure/shared-contracts';
import {
  deepInquiryApi,
  hasDeepInquiryBridge,
  hasWave18DeepInquiryBridge,
} from '../api/deepInquiryApi';
import {
  deleteDeepReadingSessionApi,
  upsertOpenTabId,
  writePersistedOpenTabs,
} from './deepInquiryMultiOpenHelpers';
import {
  buildClosedReadingTabPatch,
  buildDeletedReadingStatePatch,
  buildPromoteReadingNotePatch,
  computeReadingStartDoneBusy,
  dropRecordKey,
  upsertReadingSessionSummary,
} from './deepInquiryStateHelpers';
import type { DeepInquiryStoreState } from './deepInquiryTypes';

export interface DeepInquiryReadingActionsHost {
  get: () => DeepInquiryStoreState & { currentProject?: { path: string } | null };
  set: (
    partial:
      | Partial<DeepInquiryStoreState>
      | ((state: DeepInquiryStoreState) => Partial<DeepInquiryStoreState>),
  ) => void;
  resolveProjectPath: (explicit?: string) => string | null;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  nextReadingSessionsReqSeq: () => number;
  getReadingSessionsReqSeq: () => number;
  nextReadingDetailReqSeq: (sessionId: string) => number;
  getReadingDetailReqSeq: (sessionId: string) => number;
  nextReadingDagReqSeq: (sessionId: string) => number;
  getReadingDagReqSeq: (sessionId: string) => number;
  bumpReadingDetailAndDagSeq: (sessionId?: string | null) => void;
}

export function createDeepInquiryReadingActions(
  host: DeepInquiryReadingActionsHost,
): Pick<
  DeepInquiryStoreState,
  | 'diLoadReadingSessions'
  | 'diStartReading'
  | 'diOpenReadingSession'
  | 'diCloseReadingSession'
  | 'diCloseReadingTab'
  | 'diDeleteReadingSession'
  | 'diRunReadingAction'
  | 'diLoadReadingDagGraph'
  | 'diRunReadingDagAction'
  | 'diPromoteNoteToInquiry'
> {
  const {
    get,
    set,
    resolveProjectPath,
    getProjectEpoch,
    isCurrentProjectScope,
    nextReadingSessionsReqSeq,
    getReadingSessionsReqSeq,
    nextReadingDetailReqSeq,
    getReadingDetailReqSeq,
    nextReadingDagReqSeq,
    getReadingDagReqSeq,
    bumpReadingDetailAndDagSeq,
  } = host;

  const persistTabs = (projectPath: string | null, runIds: string[], readingIds: string[]) => {
    writePersistedOpenTabs(projectPath, { runIds, readingIds });
  };

  const setSessionBusy = (sid: string, busy: boolean, errMsg?: string | null) => {
    set((state) => {
      const nextBusyById = busy
        ? { ...state.diReadingActionBusyBySessionId, [sid]: true }
        : dropRecordKey(state.diReadingActionBusyBySessionId, sid);
      const nextErrById =
        errMsg === undefined
          ? state.diReadingErrorBySessionId
          : errMsg
            ? { ...state.diReadingErrorBySessionId, [sid]: errMsg }
            : dropRecordKey(state.diReadingErrorBySessionId, sid);
      const isActive = state.diCurrentReadingId === sid;
      return {
        diReadingActionBusyBySessionId: nextBusyById,
        diReadingErrorBySessionId: nextErrById,
        ...(isActive
          ? {
              diReadingActionBusy: busy,
              ...(errMsg !== undefined ? { diReadingError: errMsg } : {}),
            }
          : {}),
      };
    });
  };

  const finishStartFailure = (errMsg: string | null) => {
    set((state) => {
      const nextStarting = Math.max(0, state.diReadingStartingCount - 1);
      return {
        diReadingStartingCount: nextStarting,
        diReadingActionBusy: computeReadingStartDoneBusy(state, nextStarting),
        diReadingError: errMsg,
      };
    });
  };

  return {
    diLoadReadingSessions: async () => {
      const seq = nextReadingSessionsReqSeq();
      const originEpoch = getProjectEpoch();
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) {
        set({ diReadingSessions: [], diReadingLoading: false, diReadingError: null });
        return;
      }
      set({ diReadingLoading: true, diReadingError: null });
      try {
        const res = await deepInquiryApi.listReadingSessions({ projectPath });
        if (seq !== getReadingSessionsReqSeq() || !isCurrentProjectScope(originEpoch, projectPath))
          return;
        set({
          diReadingSessions: Array.isArray(res?.sessions) ? res.sessions : [],
          diReadingLoading: false,
          diReadingError: null,
        });
      } catch (err) {
        if (seq !== getReadingSessionsReqSeq() || !isCurrentProjectScope(originEpoch, projectPath))
          return;
        set({
          diReadingLoading: false,
          diReadingError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    diStartReading: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const startSnap = {
        mode: get().diWorkbenchMode,
        runId: get().diCurrentRunId,
        readingId: get().diCurrentReadingId,
      };
      if (isCurrentProjectScope(originEpoch, projectPath)) {
        set((state) => ({
          diReadingStartingCount: state.diReadingStartingCount + 1,
          diReadingActionBusy: true,
          diReadingError: null,
        }));
      }
      try {
        const sourceSessionId = input.sourceSessionId?.trim() || undefined;
        const res = await deepInquiryApi.startReading({ ...input, projectPath, sourceSessionId });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.session) {
          const newSession = res.session;
          const sid = newSession.sessionId;
          set((state) => {
            const nextReadingIds = upsertOpenTabId(state.diOpenReadingIds, sid);
            persistTabs(projectPath, state.diOpenRunIds, nextReadingIds);
            const stayed =
              state.diWorkbenchMode === startSnap.mode &&
              state.diCurrentRunId === startSnap.runId &&
              state.diCurrentReadingId === startSnap.readingId;
            const activateNew =
              stayed || (state.diWorkbenchMode === 'read' && !state.diCurrentReadingId);
            const nextStarting = Math.max(0, state.diReadingStartingCount - 1);
            const nextBusy = activateNew
              ? Boolean(state.diReadingActionBusyBySessionId[sid])
              : computeReadingStartDoneBusy(state, nextStarting);
            return {
              diOpenReadingIds: nextReadingIds,
              diReadingDetailBySessionId: { ...state.diReadingDetailBySessionId, [sid]: res },
              diReadingSessions: [
                newSession,
                ...state.diReadingSessions.filter((s) => s.sessionId !== sid),
              ],
              diReadingStartingCount: nextStarting,
              diReadingActionBusy: nextBusy,
              diReadingErrorBySessionId: dropRecordKey(state.diReadingErrorBySessionId, sid),
              ...(activateNew
                ? {
                    diWorkbenchMode: 'read' as const,
                    diCurrentReadingId: sid,
                    diCurrentReadingDetail: res,
                    diReadingDagGraph: null,
                    diReadingError: null,
                  }
                : {}),
            };
          });
          if (hasWave18DeepInquiryBridge()) void get().diLoadReadingDagGraph(sid);
        } else {
          finishStartFailure(res.error ?? null);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        finishStartFailure(err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diOpenReadingSession: async (sessionId, physicalPage, opts) => {
      const silent = Boolean(opts?.silent);
      const seq = nextReadingDetailReqSeq(sessionId);
      const originEpoch = getProjectEpoch();
      const projectPath = resolveProjectPath();
      if (!silent) {
        set((state) => {
          const nextOpenReadingIds = upsertOpenTabId(state.diOpenReadingIds, sessionId);
          persistTabs(projectPath, state.diOpenRunIds, nextOpenReadingIds);
          return {
            diWorkbenchMode: 'read' as const,
            diCurrentReadingId: sessionId,
            diOpenReadingIds: nextOpenReadingIds,
            diCurrentReadingDetail: state.diReadingDetailBySessionId[sessionId] ?? null,
            diReadingDagGraph: state.diReadingDagGraphBySessionId[sessionId] ?? null,
            diReadingError: state.diReadingErrorBySessionId[sessionId] ?? null,
            diReadingActionBusy: Boolean(state.diReadingActionBusyBySessionId[sessionId]),
          };
        });
      }
      if (!projectPath || !hasDeepInquiryBridge()) return;
      try {
        const detail = await deepInquiryApi.getReadingDetail({
          projectPath,
          sessionId,
          physicalPage,
        });
        if (
          seq !== getReadingDetailReqSeq(sessionId) ||
          !isCurrentProjectScope(originEpoch, projectPath)
        )
          return;
        if (detail.ok) {
          set((state) => ({
            diReadingDetailBySessionId: {
              ...state.diReadingDetailBySessionId,
              [sessionId]: detail,
            },
            diReadingErrorBySessionId: dropRecordKey(state.diReadingErrorBySessionId, sessionId),
            ...(state.diCurrentReadingId === sessionId
              ? { diCurrentReadingDetail: detail, diReadingError: null }
              : {}),
            diReadingSessions: upsertReadingSessionSummary(state.diReadingSessions, detail.session),
          }));
          if (!silent && hasWave18DeepInquiryBridge()) void get().diLoadReadingDagGraph(sessionId);
        } else {
          const errMsg = detail.error ?? null;
          set((state) => ({
            ...(errMsg
              ? {
                  diReadingErrorBySessionId: {
                    ...state.diReadingErrorBySessionId,
                    [sessionId]: errMsg,
                  },
                }
              : {}),
            ...(state.diCurrentReadingId === sessionId ? { diReadingError: errMsg } : {}),
          }));
        }
      } catch (err) {
        if (
          seq !== getReadingDetailReqSeq(sessionId) ||
          !isCurrentProjectScope(originEpoch, projectPath)
        )
          return;
        const errMsg = err instanceof Error ? err.message : String(err);
        set((state) => ({
          diReadingErrorBySessionId: { ...state.diReadingErrorBySessionId, [sessionId]: errMsg },
          ...(state.diCurrentReadingId === sessionId ? { diReadingError: errMsg } : {}),
        }));
      }
    },

    diCloseReadingSession: () => {
      bumpReadingDetailAndDagSeq(get().diCurrentReadingId);
      set({
        diCurrentReadingId: null,
        diCurrentReadingDetail: null,
        diReadingError: null,
        diReadingDagGraph: null,
        diReadingDagLoading: false,
        diReadingActionBusy: false,
      });
    },

    diCloseReadingTab: (sessionId) => {
      const projectPath = resolveProjectPath();
      let nextReadingToOpen: string | null = null;
      let nextRunToOpen: string | null = null;
      set((state) => {
        const res = buildClosedReadingTabPatch(state, sessionId, projectPath);
        if (res.closingCurrent) bumpReadingDetailAndDagSeq(sessionId);
        nextReadingToOpen = res.nextReadingToOpen;
        nextRunToOpen = res.nextRunToOpen;
        return res.patch;
      });
      if (nextReadingToOpen) void get().diOpenReadingSession(nextReadingToOpen);
      else if (nextRunToOpen) void get().diOpenRun(nextRunToOpen);
    },

    diDeleteReadingSession: async (sessionId): Promise<DeleteDeepReadingSessionResult | null> => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deleteDeepReadingSessionApi(projectPath, sessionId);
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          let nextReadingToOpen: string | null = null;
          set((state) => {
            if (state.diCurrentReadingId === sessionId) bumpReadingDetailAndDagSeq(sessionId);
            const built = buildDeletedReadingStatePatch(state, sessionId, projectPath);
            nextReadingToOpen = built.nextReadingToOpen;
            return built.patch;
          });
          if (nextReadingToOpen) void get().diOpenReadingSession(nextReadingToOpen);
          void get().diLoadReadingSessions();
        } else if (res.error) {
          set({ diReadingError: res.error });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diReadingError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diRunReadingAction: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const sid = input.sessionId;
      if (isCurrentProjectScope(originEpoch, projectPath)) setSessionBusy(sid, true, null);
      try {
        const detail = await deepInquiryApi.runReadingAction({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return detail;
        if (detail.ok) {
          set((state) => ({
            diReadingDetailBySessionId: { ...state.diReadingDetailBySessionId, [sid]: detail },
            diReadingActionBusyBySessionId: dropRecordKey(
              state.diReadingActionBusyBySessionId,
              sid,
            ),
            diReadingErrorBySessionId: dropRecordKey(state.diReadingErrorBySessionId, sid),
            ...(state.diCurrentReadingId === sid
              ? { diCurrentReadingDetail: detail, diReadingActionBusy: false, diReadingError: null }
              : {}),
            diReadingSessions: upsertReadingSessionSummary(state.diReadingSessions, detail.session),
          }));
          if (hasWave18DeepInquiryBridge()) void get().diLoadReadingDagGraph(sid);
        } else {
          setSessionBusy(sid, false, detail.error ?? null);
        }
        return detail;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setSessionBusy(sid, false, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diLoadReadingDagGraph: async (explicitSessionId): Promise<ReadingDagGraphSnapshot | null> => {
      const sessionId = explicitSessionId ?? get().diCurrentReadingId;
      const projectPath = resolveProjectPath();
      if (!projectPath || !sessionId || !hasDeepInquiryBridge()) return null;
      const seq = nextReadingDagReqSeq(sessionId);
      const originEpoch = getProjectEpoch();
      if (get().diCurrentReadingId === sessionId) set({ diReadingDagLoading: true });
      try {
        const res = await deepInquiryApi.readingDagAction({
          action: 'graph',
          projectPath,
          sessionId,
        });
        if (
          seq !== getReadingDagReqSeq(sessionId) ||
          !isCurrentProjectScope(originEpoch, projectPath)
        )
          return res.graph ?? null;
        if (res.ok && res.graph) {
          set((state) => ({
            diReadingDagGraphBySessionId: {
              ...state.diReadingDagGraphBySessionId,
              [sessionId]: res.graph!,
            },
            ...(state.diCurrentReadingId === sessionId
              ? { diReadingDagGraph: res.graph!, diReadingDagLoading: false }
              : {}),
          }));
          return res.graph;
        }
        if (get().diCurrentReadingId === sessionId) set({ diReadingDagLoading: false });
        return null;
      } catch {
        if (
          seq === getReadingDagReqSeq(sessionId) &&
          isCurrentProjectScope(originEpoch, projectPath) &&
          get().diCurrentReadingId === sessionId
        ) {
          set({ diReadingDagLoading: false });
        }
        return null;
      }
    },

    diRunReadingDagAction: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const sid = input.sessionId;
      if (isCurrentProjectScope(originEpoch, projectPath)) setSessionBusy(sid, true, null);
      try {
        const res = await deepInquiryApi.readingDagAction({
          ...input,
          projectPath,
        } as DeepInquiryReadingDagActionInput);
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          set((state) => ({
            ...(res.graph
              ? {
                  diReadingDagGraphBySessionId: {
                    ...state.diReadingDagGraphBySessionId,
                    [sid]: res.graph,
                  },
                  ...(state.diCurrentReadingId === sid ? { diReadingDagGraph: res.graph } : {}),
                }
              : {}),
            diReadingSessions: res.session
              ? state.diReadingSessions.map((s) =>
                  s.sessionId === res.session!.sessionId ? res.session! : s,
                )
              : state.diReadingSessions,
            diReadingActionBusyBySessionId: dropRecordKey(
              state.diReadingActionBusyBySessionId,
              sid,
            ),
            ...(state.diCurrentReadingId === sid ? { diReadingActionBusy: false } : {}),
          }));
          if (get().diCurrentReadingId === sid || get().diReadingDetailBySessionId[sid]) {
            void get().diOpenReadingSession(sid, undefined, { silent: true });
          }
        } else {
          setSessionBusy(sid, false, res.error ?? null);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setSessionBusy(sid, false, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diPromoteNoteToInquiry: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.promoteNoteToInquiry({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.run) {
          const promotedRun = res.run;
          set((state) =>
            buildPromoteReadingNotePatch(
              state,
              promotedRun,
              input.sessionId,
              input.turnId,
              projectPath,
              upsertOpenTabId(state.diOpenRunIds, promotedRun.runId),
            ),
          );
          await get().diOpenRun(promotedRun.runId);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diReadingError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },
  };
}
