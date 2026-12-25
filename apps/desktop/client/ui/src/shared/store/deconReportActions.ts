import type { DeconProductRow, DeconReportRow } from '@closure/shared-contracts';
import {
  fetchDeconProducts as fetchDeconProductsApi,
  fetchDeconReports as fetchDeconReportsApi,
} from '../api/decon';
import type { ProjectEpochGuard } from '../hooks/createProjectResource';
import { useAppStore } from './appStore';
import type { DeconState } from './deconStoreTypes';

export function createDeconReportActions(
  guard: ProjectEpochGuard,
  set: (partial: Partial<DeconState> | ((s: DeconState) => Partial<DeconState>)) => void,
  get: () => DeconState,
): Pick<
  DeconState,
  'fetchDeconProducts' | 'loadDeconReportMetas' | 'fetchDeconReport' | 'clearDeconReportContent'
> {
  return {
    fetchDeconProducts: async (jobId, filter) => {
      const key = `${jobId}:${filter?.pass ?? filter?.passStem ?? '*'}`;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const overall = guard.begin('products');
      const keyed = guard.begin(`products:${key}`);
      set({ deconProductsLoading: true });
      try {
        const result = await fetchDeconProductsApi({
          jobId,
          ...(filter?.pass !== undefined ? { pass: filter.pass } : {}),
          ...(filter?.passStem !== undefined ? { passStem: filter.passStem } : {}),
          ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
          ...(filter?.offset !== undefined ? { offset: filter.offset } : {}),
          ...(filter?.metaOnly !== undefined ? { metaOnly: filter.metaOnly } : {}),
        });
        if (!overall.isSameScope() || useAppStore.getState().projectOpenEpoch !== openEpoch) {
          return result.products;
        }
        const isLatestForKey = keyed.isCurrent();
        const isLatestOverall = overall.isCurrent();
        if (isLatestForKey || isLatestOverall) {
          const prevRows: DeconProductRow[] =
            (filter?.offset ?? 0) > 0 ? (get().deconProducts[key] ?? []) : [];
          set({
            ...(isLatestOverall ? { deconProductsLoading: false } : {}),
            ...(isLatestForKey
              ? {
                  deconProducts: {
                    ...get().deconProducts,
                    [key]:
                      prevRows.length > 0 ? [...prevRows, ...result.products] : result.products,
                  },
                  deconProductsMeta: {
                    ...get().deconProductsMeta,
                    [key]: { totalCount: result.totalCount, hasMore: result.hasMore },
                  },
                }
              : {}),
          });
        }
        return result.products;
      } catch (err) {
        if (overall.isCurrent()) set({ deconProductsLoading: false });
        throw err;
      }
    },

    loadDeconReportMetas: async (jobId, force = false) => {
      const s = get();
      if (!force && s.deconReportMetasLoadedFor === jobId) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const selectedAtStart = s.deconSelectedJobId;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('metas');
      set({ deconReportsLoading: true });
      try {
        const result = await fetchDeconReportsApi({ jobId });
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({
          deconReportMetas: result.list,
          deconReportMetasLoadedFor: jobId,
          deconReportsLoading: false,
        });
      } catch {
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({ deconReportsLoading: false });
      }
    },

    fetchDeconReport: async (jobId, kind, unit, force = false) => {
      const key = `${kind}:${unit}`;
      const cacheKey = `${jobId}:${key}`;
      const selectedAtStart = get().deconSelectedJobId;
      const isActiveTarget = () => {
        const cur = get().deconSelectedJobId;
        return cur === jobId || (selectedAtStart === null && cur === null);
      };
      const existingCache = get().deconReportCache ?? {};
      const cached = existingCache[cacheKey];
      if (!force && cached !== undefined) {
        if (isActiveTarget()) {
          set({
            deconReportContent: cached,
            deconReportContentKey: key,
            deconReportContentLoading: false,
          });
        }
        return;
      }
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const keyed = guard.begin(`report:${cacheKey}`);
      if (isActiveTarget()) {
        set({ deconReportContentLoading: true, deconReportContentKey: key });
      }
      try {
        const result = await fetchDeconReportsApi({ jobId, kind, unit });
        if (!keyed.isSameScope() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        const isLatestForKey = keyed.isCurrent();
        const prevCache: Record<string, DeconReportRow> = get().deconReportCache ?? {};
        const nextCache =
          isLatestForKey && result.report !== null
            ? { ...prevCache, [cacheKey]: result.report }
            : prevCache;
        if (!isActiveTarget() || get().deconReportContentKey !== key || !isLatestForKey) {
          if (isLatestForKey && result.report !== null) set({ deconReportCache: nextCache });
          return;
        }
        set({
          deconReportCache: nextCache,
          deconReportContent: result.report,
          deconReportContentLoading: false,
        });
      } catch (err) {
        if (keyed.isCurrent() && isActiveTarget() && get().deconReportContentKey === key) {
          set({ deconReportContent: null, deconReportContentLoading: false });
        }
        throw err;
      }
    },

    clearDeconReportContent: () =>
      set({
        deconReportContent: null,
        deconReportContentKey: null,
        deconReportContentLoading: false,
      }),
  };
}
