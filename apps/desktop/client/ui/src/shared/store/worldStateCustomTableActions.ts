import {
  deleteWorldCustomTable as deleteWorldCustomTableApi,
  fetchWorldCustomTableDetail,
  fetchWorldCustomTablesList,
  mutateWorldCustomTable as mutateWorldCustomTableApi,
  upsertWorldCustomTable as upsertWorldCustomTableApi,
} from '../api/worldState';
import { useAppStore } from './appStore';
import {
  ownedByCurrentWorldProject,
  worldErrorReason,
  type WorldStateStoreState,
} from './worldStateTypes';

export function createWorldCustomTableActionGroup(
  getEpoch: () => number,
  isTableScope: (epoch: number, openEpoch: number, projectId: string) => boolean,
) {
  let customListReqSeq = 0;
  let customListInFlight: { seq: number; projectId: string } | null = null;
  let customDetailReqSeq = 0;
  let customDetailInFlight: {
    seq: number;
    projectId: string;
    tableId: string;
    atStoryTime: number | null;
  } | null = null;
  let customTableUpsertSeq = 0;
  let customTableMutateSeq = 0;
  let customTableDeleteSeq = 0;
  let customTableInFlight = 0;

  return {
    reset: () => {
      customListReqSeq += 1;
      customListInFlight = null;
      customDetailReqSeq += 1;
      customDetailInFlight = null;
      customTableUpsertSeq += 1;
      customTableMutateSeq += 1;
      customTableDeleteSeq += 1;
      customTableInFlight = 0;
    },
    createActions: (
      set: (
        partial:
          | Partial<WorldStateStoreState>
          | ((s: WorldStateStoreState) => Partial<WorldStateStoreState>),
      ) => void,
      get: () => WorldStateStoreState,
    ): Pick<
      WorldStateStoreState,
      | 'loadWorldCustomTables'
      | 'loadWorldCustomTableDetail'
      | 'upsertWorldCustomTable'
      | 'mutateWorldCustomTable'
      | 'deleteWorldCustomTable'
    > => {
      const releaseBusy = (epoch: number, openEpoch: number, projectId: string) => {
        if (epoch !== getEpoch()) return;
        customTableInFlight = Math.max(0, customTableInFlight - 1);
        if (customTableInFlight === 0 && isTableScope(epoch, openEpoch, projectId)) {
          set({ worldCustomTableMutating: false });
        }
      };

      return {
        async loadWorldCustomTables(force = false) {
          const app = useAppStore.getState();
          const projectId = app.currentProject?.projectId;
          if (!projectId) return;
          const openEpoch = app.projectOpenEpoch;
          const s = get();
          if (
            !force &&
            s.worldCustomTablesProjectId === projectId &&
            s.worldCustomTablesRadar !== null
          )
            return;
          if (!force && customListInFlight !== null && customListInFlight.projectId === projectId)
            return;
          const capturedEpoch = getEpoch();
          const seq = ++customListReqSeq;
          customListInFlight = { seq, projectId };
          set({ worldCustomTablesLoading: true, worldCustomTablesError: null });
          try {
            const res = await fetchWorldCustomTablesList(projectId);
            if (seq !== customListReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId))
              return;
            const curSelected = get().selectedCustomTableId;
            const nextSelected =
              curSelected && res.tables.some((item) => item.tableId === curSelected)
                ? curSelected
                : (res.tables[0]?.tableId ?? null);
            set({
              worldCustomTables: res.tables,
              worldCustomTablesRadar: res.radar,
              worldCustomTablesProjectId: projectId,
              worldCustomTablesLoading: false,
              selectedCustomTableId: nextSelected,
            });
          } catch (err) {
            if (seq !== customListReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId))
              return;
            set({
              worldCustomTablesLoading: false,
              worldCustomTablesError: worldErrorReason(err),
            });
          } finally {
            if (customListInFlight?.seq === seq) customListInFlight = null;
          }
        },

        async loadWorldCustomTableDetail(tableId, atStoryTime = null, force = false) {
          const app = useAppStore.getState();
          const projectId = app.currentProject?.projectId;
          if (!projectId || !tableId) return;
          const openEpoch = app.projectOpenEpoch;
          const normalizedAsOf =
            typeof atStoryTime === 'number' && Number.isInteger(atStoryTime) ? atStoryTime : null;
          const s = get();
          if (
            !force &&
            s.worldCustomTableDetail !== null &&
            ownedByCurrentWorldProject(s.worldCustomTableDetailProjectId, projectId) &&
            s.worldCustomTableDetailTableId === tableId &&
            s.worldCustomTableDetailAsOfT === normalizedAsOf
          )
            return;
          if (
            !force &&
            customDetailInFlight !== null &&
            customDetailInFlight.projectId === projectId &&
            customDetailInFlight.tableId === tableId &&
            customDetailInFlight.atStoryTime === normalizedAsOf
          )
            return;
          const capturedEpoch = getEpoch();
          const seq = ++customDetailReqSeq;
          customDetailInFlight = { seq, projectId, tableId, atStoryTime: normalizedAsOf };
          set({ worldCustomTableDetailLoading: true, worldCustomTableDetailError: null });
          try {
            const detail = await fetchWorldCustomTableDetail(
              projectId,
              tableId,
              normalizedAsOf ?? undefined,
            );
            if (seq !== customDetailReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId))
              return;
            set({
              worldCustomTableDetail: detail,
              worldCustomTableDetailTableId: tableId,
              worldCustomTableDetailAsOfT: normalizedAsOf,
              worldCustomTableDetailProjectId: projectId,
              worldCustomTableDetailLoading: false,
            });
          } catch (err) {
            if (seq !== customDetailReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId))
              return;
            set({
              worldCustomTableDetailLoading: false,
              worldCustomTableDetailError: worldErrorReason(err),
            });
          } finally {
            if (customDetailInFlight?.seq === seq) customDetailInFlight = null;
          }
        },

        async upsertWorldCustomTable(schema, rows) {
          const app = useAppStore.getState();
          const projectId = app.currentProject?.projectId;
          if (!projectId) throw new Error('no active project');
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++customTableUpsertSeq;
          customTableInFlight += 1;
          set({ worldCustomTableMutating: true });
          try {
            const detail = await upsertWorldCustomTableApi({ projectId, schema, rows });
            if (isTableScope(capturedEpoch, openEpoch, projectId) && seq === customTableUpsertSeq) {
              set({
                selectedCustomTableId: detail.tableId,
                worldCustomTableAsOfT: null,
                worldCustomTableDetail: detail,
                worldCustomTableDetailTableId: detail.tableId,
                worldCustomTableDetailAsOfT: null,
                worldCustomTableDetailProjectId: projectId,
                worldCustomTableDryRunResult: null,
              });
              await get().loadWorldCustomTables(true);
            }
            return detail;
          } finally {
            releaseBusy(capturedEpoch, openEpoch, projectId);
          }
        },

        async mutateWorldCustomTable(input) {
          const app = useAppStore.getState();
          const projectId = app.currentProject?.projectId;
          if (!projectId) throw new Error('no active project');
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++customTableMutateSeq;
          customTableInFlight += 1;
          set({ worldCustomTableMutating: true });
          try {
            const result = await mutateWorldCustomTableApi({ ...input, projectId });
            if (isTableScope(capturedEpoch, openEpoch, projectId) && seq === customTableMutateSeq) {
              if (input.dryRun) set({ worldCustomTableDryRunResult: result });
              else if (result.committed) {
                set({ worldCustomTableDryRunResult: null });
                await Promise.all([
                  get().loadWorldCustomTables(true),
                  get().loadWorldCustomTableDetail(
                    input.tableId,
                    get().worldCustomTableAsOfT,
                    true,
                  ),
                ]);
              } else set({ worldCustomTableDryRunResult: result });
            }
            return result;
          } finally {
            releaseBusy(capturedEpoch, openEpoch, projectId);
          }
        },

        async deleteWorldCustomTable(tableId) {
          const app = useAppStore.getState();
          const projectId = app.currentProject?.projectId;
          if (!projectId) throw new Error('no active project');
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++customTableDeleteSeq;
          customTableInFlight += 1;
          set({ worldCustomTableMutating: true });
          try {
            const res = await deleteWorldCustomTableApi(projectId, tableId);
            if (
              res.deleted &&
              isTableScope(capturedEpoch, openEpoch, projectId) &&
              seq === customTableDeleteSeq
            ) {
              const remaining = get().worldCustomTables.filter((t) => t.tableId !== tableId);
              const nextSelected =
                get().selectedCustomTableId === tableId
                  ? (remaining[0]?.tableId ?? null)
                  : get().selectedCustomTableId;
              set({
                worldCustomTables: remaining,
                selectedCustomTableId: nextSelected,
                worldCustomTableDetail:
                  get().worldCustomTableDetailTableId === tableId
                    ? null
                    : get().worldCustomTableDetail,
                worldCustomTableDetailTableId:
                  get().worldCustomTableDetailTableId === tableId
                    ? null
                    : get().worldCustomTableDetailTableId,
                worldCustomTableAsOfT: null,
                worldCustomTableDryRunResult: null,
              });
              await get().loadWorldCustomTables(true);
            }
            return res.deleted;
          } finally {
            releaseBusy(capturedEpoch, openEpoch, projectId);
          }
        },
      };
    },
  };
}
