import { create } from 'zustand';
import type {
  CraftCard,
  CraftCardDeleteResult,
  CraftCardPatchInput,
  CraftCardPatchResult,
  CraftCardReviewInput,
  CraftCardReviewResult,
  CraftCardSummary,
  CraftDistillLedger,
  CraftDistillProgressEvent,
  CraftDistillRunResult,
  CraftMergeReview,
  CraftMergeReviewResolveInput,
  CraftMergeReviewResolveResult,
  CraftTerm,
  CraftTermApproveResult,
  CraftTermMergeResult,
} from '@closure/shared-contracts';
import {
  approveCraftTermApi,
  deleteCraftCardApi,
  getCraftCard,
  getCraftDistillStatus,
  listCraftCards,
  listCraftMergeReviews,
  listCraftTerms,
  mergeCraftTermApi,
  patchCraftCardApi,
  resolveCraftMergeReviewApi,
  reviewCraftCardApi,
  runCraftDistillApi,
  subscribeCraftDistillProgress,
} from '../api/craft';
import { listMaterials } from '../api/materials';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { useAppStore } from './appStore';

export type CraftTab = 'queue' | 'all' | 'rejected' | 'terms';
export const CRAFT_EVENT_DEBOUNCE_MS = 150;

export type CraftState = {
  craftTab: CraftTab;
  craftTagFilter: string[];
  craftMaterialFilter: string | null;
  craftActiveReviewId: string | null;
  craftCardsLoaded: boolean;
  craftCards: CraftCardSummary[];
  craftCardsLoading: boolean;
  craftCardsError: string | null;
  craftCardDetail: CraftCard | null;
  craftCardDetailId: string | null;
  craftCardDetailLoading: boolean;
  craftCardDetailError: string | null;
  craftTermsLoaded: boolean;
  craftTerms: CraftTerm[];
  craftTermsLoading: boolean;
  craftMergeReviewsLoaded: boolean;
  craftMergeReviews: CraftMergeReview[];
  craftMergeReviewsLoading: boolean;
  craftDistillLedgersLoaded: boolean;
  craftDistillLedgers: CraftDistillLedger[];
  craftDistillProgress: Record<string, CraftDistillProgressEvent>;
  craftMaterialNamesLoadedForProjectId: string | null;
  craftMaterialNames: Record<string, string>;
  craftEventsSubscribed: boolean;
  craftSurfacesVisible: boolean;

  setCraftTab: (tab: CraftTab) => void;
  toggleCraftTagFilter: (tag: string) => void;
  clearCraftFilters: () => void;
  openCraftForMaterial: (materialId: string) => void;
  openCraftMergeReview: (reviewId: string) => void;
  closeCraftMergeReview: () => void;
  loadCraftCards: (force?: boolean) => Promise<void>;
  loadCraftCard: (cardId: string, force?: boolean) => Promise<void>;
  clearCraftCard: () => void;
  loadCraftTerms: (force?: boolean) => Promise<void>;
  loadCraftMergeReviews: (force?: boolean) => Promise<void>;
  loadCraftDistillLedgers: (force?: boolean) => Promise<void>;
  loadCraftMaterialNames: (force?: boolean) => Promise<void>;
  patchCraftCard: (
    cardId: string,
    patch: CraftCardPatchInput['patch'],
  ) => Promise<CraftCardPatchResult>;
  deleteCraftCard: (cardId: string) => Promise<CraftCardDeleteResult>;
  reviewCraftCard: (input: CraftCardReviewInput) => Promise<CraftCardReviewResult>;
  resolveCraftMergeReview: (
    input: CraftMergeReviewResolveInput,
  ) => Promise<CraftMergeReviewResolveResult>;
  approveCraftTerm: (termId: string) => Promise<CraftTermApproveResult>;
  mergeCraftTerm: (termId: string, mergeIntoTermId: string) => Promise<CraftTermMergeResult>;
  runCraftDistill: (materialIds: string[]) => Promise<CraftDistillRunResult>;
  subscribeCraftEvents: () => void;
  handleCraftDistillProgress: (event: CraftDistillProgressEvent) => void;
  onCraftSurfacesVisibility: (visible: boolean) => void;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let burstTimer: ReturnType<typeof setTimeout> | null = null;
let burstTerminal = false;
let burstEpoch = 0;

const cancelBurst = () => {
  if (burstTimer !== null) {
    clearTimeout(burstTimer);
    burstTimer = null;
  }
  burstTerminal = false;
};

const guard = createProjectEpochGuard({
  domainId: 'craft',
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    cancelBurst();
    useCraftStore.setState({
      craftMaterialFilter: null,
      craftActiveReviewId: null,
      craftCardsLoaded: false,
      craftCards: [],
      craftCardsLoading: false,
      craftCardsError: null,
      craftCardDetail: null,
      craftCardDetailId: null,
      craftCardDetailLoading: false,
      craftCardDetailError: null,
      craftTermsLoaded: false,
      craftTerms: [],
      craftTermsLoading: false,
      craftMergeReviewsLoaded: false,
      craftMergeReviews: [],
      craftMergeReviewsLoading: false,
      craftDistillLedgersLoaded: false,
      craftDistillLedgers: [],
      craftDistillProgress: {},
      craftMaterialNamesLoadedForProjectId: null,
      craftMaterialNames: {},
    });
  },
});

const visiblePage = () => {
  const s = useAppStore.getState();
  return s.currentProject ? s.activePage : (s.homeSection ?? s.activePage);
};

export const useCraftStore = create<CraftState>()((set, get) => {
  const fireBurst = () => {
    burstTimer = null;
    if (!burstTerminal) return;
    burstTerminal = false;
    if (burstEpoch !== guard.epoch) return;
    const page = visiblePage();
    if (page !== 'craft' && page !== 'materials') return;
    void get().loadCraftDistillLedgers(true);
    if (page === 'craft') {
      void get().loadCraftCards(true);
      void get().loadCraftMergeReviews(true);
      void get().loadCraftTerms(true);
    }
  };

  return {
    craftTab: 'queue',
    craftTagFilter: [],
    craftMaterialFilter: null,
    craftActiveReviewId: null,
    craftCardsLoaded: false,
    craftCards: [],
    craftCardsLoading: false,
    craftCardsError: null,
    craftCardDetail: null,
    craftCardDetailId: null,
    craftCardDetailLoading: false,
    craftCardDetailError: null,
    craftTermsLoaded: false,
    craftTerms: [],
    craftTermsLoading: false,
    craftMergeReviewsLoaded: false,
    craftMergeReviews: [],
    craftMergeReviewsLoading: false,
    craftDistillLedgersLoaded: false,
    craftDistillLedgers: [],
    craftDistillProgress: {},
    craftMaterialNamesLoadedForProjectId: null,
    craftMaterialNames: {},
    craftEventsSubscribed: false,
    craftSurfacesVisible: false,

    setCraftTab: (tab) => set({ craftTab: tab }),
    toggleCraftTagFilter: (tag) => {
      const current = get().craftTagFilter;
      set({
        craftTagFilter: current.includes(tag)
          ? current.filter((t) => t !== tag)
          : [...current, tag],
      });
    },
    clearCraftFilters: () => set({ craftTagFilter: [], craftMaterialFilter: null }),
    openCraftForMaterial: (materialId) =>
      set({ craftMaterialFilter: materialId, craftTagFilter: [], craftTab: 'queue' }),
    openCraftMergeReview: (reviewId) => set({ craftActiveReviewId: reviewId }),
    closeCraftMergeReview: () => set({ craftActiveReviewId: null }),

    loadCraftCards: async (force = false) => {
      if (!force && (get().craftCardsLoaded || get().craftCardsLoading)) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('cards');
      set({ craftCardsLoading: true, craftCardsError: null });
      try {
        const rows = await listCraftCards({ sort: 'updated-desc' });
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftCards: rows, craftCardsLoading: false, craftCardsLoaded: true });
      } catch (err) {
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftCardsLoading: false, craftCardsError: errorReason(err) });
      }
    },

    loadCraftCard: async (cardId, force = false) => {
      const s = get();
      if (!force && s.craftCardDetailId === cardId && s.craftCardDetail !== null) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('detail');
      set({ craftCardDetailLoading: true, craftCardDetailId: cardId, craftCardDetailError: null });
      try {
        const card = await getCraftCard(cardId);
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftCardDetail: card, craftCardDetailLoading: false });
      } catch (err) {
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({
          craftCardDetail: null,
          craftCardDetailLoading: false,
          craftCardDetailError: errorReason(err),
        });
      }
    },

    clearCraftCard: () => {
      guard.cancelChannel('detail');
      set({
        craftCardDetail: null,
        craftCardDetailId: null,
        craftCardDetailLoading: false,
        craftCardDetailError: null,
      });
    },

    loadCraftTerms: async (force = false) => {
      if (!force && (get().craftTermsLoaded || get().craftTermsLoading)) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('terms');
      set({ craftTermsLoading: true });
      try {
        const terms = await listCraftTerms({});
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftTerms: terms, craftTermsLoading: false, craftTermsLoaded: true });
      } catch {
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftTermsLoading: false });
      }
    },

    loadCraftMergeReviews: async (force = false) => {
      if (!force && (get().craftMergeReviewsLoaded || get().craftMergeReviewsLoading)) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('mergeReviews');
      set({ craftMergeReviewsLoading: true });
      try {
        const reviews = await listCraftMergeReviews({});
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({
          craftMergeReviews: reviews,
          craftMergeReviewsLoading: false,
          craftMergeReviewsLoaded: true,
        });
      } catch {
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftMergeReviewsLoading: false });
      }
    },

    loadCraftDistillLedgers: async (force = false) => {
      if (!force && get().craftDistillLedgersLoaded) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('ledgers');
      try {
        const ledgers = await getCraftDistillStatus({});
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ craftDistillLedgers: ledgers, craftDistillLedgersLoaded: true });
      } catch {
        // Non-blocking fallback.
      }
    },

    loadCraftMaterialNames: async (force = false) => {
      const app = useAppStore.getState();
      const projectId = app.currentProject?.projectId ?? null;
      const openEpoch = app.projectOpenEpoch;
      const cacheKey = projectId ?? '__global__';
      if (!force && get().craftMaterialNamesLoadedForProjectId === cacheKey) return;
      const req = guard.begin('materialNames');
      const names: Record<string, string> = {};
      try {
        const globalRows = await listMaterials({ scope: 'global' });
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        for (const row of globalRows) names[row.materialId] = row.name;
        if (projectId !== null) {
          const projectRows = await listMaterials({ scope: 'project', projectId });
          for (const row of projectRows) names[row.materialId] = row.name;
        }
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        if ((useAppStore.getState().currentProject?.projectId ?? null) !== projectId) return;
        set({ craftMaterialNames: names, craftMaterialNamesLoadedForProjectId: cacheKey });
      } catch {
        // Cosmetic fallback.
      }
    },

    patchCraftCard: async (cardId, patch) => {
      const originEpoch = guard.epoch;
      const result = await patchCraftCardApi({ cardId, patch });
      if (result.ok && originEpoch === guard.epoch) {
        if (get().craftCardDetailId === result.card.cardId) {
          guard.cancelChannel('detail');
          set({ craftCardDetail: result.card, craftCardDetailId: result.card.cardId });
        }
        void get().loadCraftCards(true);
      }
      return result;
    },

    deleteCraftCard: async (cardId) => {
      const originEpoch = guard.epoch;
      const result = await deleteCraftCardApi({ cardId });
      if (result.ok && originEpoch === guard.epoch) {
        const isCurrentDetail = get().craftCardDetailId === cardId;
        if (isCurrentDetail) guard.cancelChannel('detail');
        set((s) => ({
          craftCards: s.craftCards.filter((c) => c.cardId !== cardId),
          ...(isCurrentDetail
            ? {
                craftCardDetail: null,
                craftCardDetailId: null,
                craftCardDetailLoading: false,
                craftCardDetailError: null,
              }
            : {}),
        }));
        void get().loadCraftCards(true);
      }
      return result;
    },

    reviewCraftCard: async (input) => {
      const originEpoch = guard.epoch;
      const result = await reviewCraftCardApi(input);
      if (result.ok && originEpoch === guard.epoch) {
        if (get().craftCardDetailId === result.card.cardId) {
          guard.cancelChannel('detail');
          set({ craftCardDetail: result.card, craftCardDetailId: result.card.cardId });
        }
        void get().loadCraftCards(true);
      }
      return result;
    },

    resolveCraftMergeReview: async (input) => {
      const originEpoch = guard.epoch;
      const result = await resolveCraftMergeReviewApi(input);
      if (result.ok && originEpoch === guard.epoch) {
        void get().loadCraftMergeReviews(true);
        void get().loadCraftCards(true);
      }
      return result;
    },

    approveCraftTerm: async (termId) => {
      const originEpoch = guard.epoch;
      const result = await approveCraftTermApi(termId);
      if (result.ok && originEpoch === guard.epoch) void get().loadCraftTerms(true);
      return result;
    },

    mergeCraftTerm: async (termId, mergeIntoTermId) => {
      const originEpoch = guard.epoch;
      const result = await mergeCraftTermApi({ termId, mergeIntoTermId });
      if (result.ok && originEpoch === guard.epoch) {
        void get().loadCraftTerms(true);
        void get().loadCraftCards(true);
      }
      return result;
    },

    runCraftDistill: async (materialIds) => {
      const originEpoch = guard.epoch;
      const result = await runCraftDistillApi({ materialIds });
      if (result.ok && result.queued.length > 0 && originEpoch === guard.epoch) {
        void get().loadCraftDistillLedgers(true);
      }
      return result;
    },

    subscribeCraftEvents: () => {
      if (get().craftEventsSubscribed) return;
      const unsubscribe = subscribeCraftDistillProgress((event) => {
        get().handleCraftDistillProgress(event);
      });
      if (unsubscribe === null) return;
      set({ craftEventsSubscribed: true });
    },

    handleCraftDistillProgress: (event) => {
      const page = visiblePage();
      if (page !== 'craft' && page !== 'materials') return;
      if (event.status === 'running' || event.status === 'pending') {
        set({ craftDistillProgress: { ...get().craftDistillProgress, [event.materialId]: event } });
        return;
      }
      const next = { ...get().craftDistillProgress };
      delete next[event.materialId];
      set({ craftDistillProgress: next });
      burstTerminal = true;
      burstEpoch = guard.epoch;
      if (burstTimer === null) {
        burstTimer = setTimeout(fireBurst, CRAFT_EVENT_DEBOUNCE_MS);
      }
    },

    onCraftSurfacesVisibility: (visible) => {
      if (visible === get().craftSurfacesVisible) return;
      set({ craftSurfacesVisible: visible });
      if (!visible) return;
      void get().loadCraftCards(true);
      void get().loadCraftTerms(true);
      void get().loadCraftMergeReviews(true);
      void get().loadCraftDistillLedgers(true);
      void get().loadCraftMaterialNames(true);
    },
  };
});
