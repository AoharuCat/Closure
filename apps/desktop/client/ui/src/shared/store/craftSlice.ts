/** 「手艺」页 slice：全局手艺卡库、词表、并排任务与蒸馏进度（IPC 经 shared/api/craft + materials）。 */
import type { StateCreator } from 'zustand';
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

/** 手艺页四 tab（design §3 mockup 定稿：审阅队列/全部卡/废弃区/词表管理）。 */
export type CraftTab = 'queue' | 'all' | 'rejected' | 'terms';

/** craft:distill-progress 终态事件聚合窗时长（导出供测试对表，勿内联字面量）。 */
export const CRAFT_EVENT_DEBOUNCE_MS = 150;

export type CraftSlice = {
  // ── 视图态 ──
  craftTab: CraftTab;
  /** 自由标签 OR 过滤（R10 chips 点击过滤）。 */
  craftTagFilter: string[];
  /** 来源材料过滤（材料页 N 卡跳转 / 按材料分批）。null = 不过滤。 */
  craftMaterialFilter: string | null;
  /** 并排对比打开态（merge review id；null = 关）。 */
  craftActiveReviewId: string | null;

  // ── 卡清单（全量一次装载，tab/tag/material 过滤客户端做——零重拉）──
  craftCardsLoaded: boolean;
  craftCards: CraftCardSummary[];
  craftCardsLoading: boolean;
  craftCardsError: string | null;

  // ── 卡详情（编辑表单数据源；cardId 键控竞态守卫）──
  craftCardDetail: CraftCard | null;
  craftCardDetailId: string | null;
  craftCardDetailLoading: boolean;
  craftCardDetailError: string | null;

  // ── 词表（补全 chips + 词表管理 tab + 待并词表统计）──
  craftTermsLoaded: boolean;
  craftTerms: CraftTerm[];
  craftTermsLoading: boolean;

  // ── 并排任务 ──
  craftMergeReviewsLoaded: boolean;
  craftMergeReviews: CraftMergeReview[];
  craftMergeReviewsLoading: boolean;

  // ── 蒸馏台账 + 进度图（材料页徽章共用）──
  craftDistillLedgersLoaded: boolean;
  craftDistillLedgers: CraftDistillLedger[];
  craftDistillProgress: Record<string, CraftDistillProgressEvent>;

  /** 材料名解析（materialId → name；卡分批组头/并排作者语境——查无名回落 id 短形）。 */
  craftMaterialNamesLoadedForProjectId: string | null;
  craftMaterialNames: Record<string, string>;

  craftEventsSubscribed: boolean;
  craftSurfacesVisible: boolean;

  setCraftTab: (tab: CraftTab) => void;
  /** 标签过滤切换（在过滤内 = 移除；不在 = 追加——OR 语义）。 */
  toggleCraftTagFilter: (tag: string) => void;
  clearCraftFilters: () => void;
  /** 材料页 N 卡跳转落点（过滤 + 队列 tab；页面导航 setActivePage 归调用方——slice 不跨 panels）。 */
  openCraftForMaterial: (materialId: string) => void;
  openCraftMergeReview: (reviewId: string) => void;
  closeCraftMergeReview: () => void;

  loadCraftCards: (force?: boolean) => Promise<void>;
  loadCraftCard: (cardId: string, force?: boolean) => Promise<void>;
  clearCraftCard: () => void;
  loadCraftTerms: (force?: boolean) => Promise<void>;
  loadCraftMergeReviews: (force?: boolean) => Promise<void>;
  loadCraftDistillLedgers: (force?: boolean) => Promise<void>;
  /** 材料名解析（全局 + 当前项目两车道清单合并——craft 卡可源自任一车道材料）。 */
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
  approveCraftTerm: (
    termId: string,
  ) => Promise<import('@closure/shared-contracts').CraftTermApproveResult>;
  /** 词目归并（挂它的卡改挂目标 + category 跟随——成功后卡清单亦重拉）。 */
  mergeCraftTerm: (
    termId: string,
    mergeIntoTermId: string,
  ) => Promise<import('@closure/shared-contracts').CraftTermMergeResult>;
  /** 材料页「蒸馏」按钮（单/批量入队；相位经 progress 事件，台账回读兜底）。 */
  runCraftDistill: (materialIds: string[]) => Promise<CraftDistillRunResult>;

  subscribeCraftEvents: () => void;
  /** 事件处理（订阅回调入口；独立暴露供测试直调）。 */
  handleCraftDistillProgress: (event: CraftDistillProgressEvent) => void;
  /** 两消费面可见性通知（App 按 activePage 接线；关→开边沿 force 重拉）。 */
  onCraftSurfacesVisibility: (visible: boolean) => void;
};

type Deps = CraftSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activePage: string;
  homeSection?: string;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const createCraftSlice: StateCreator<Deps, [], [], CraftSlice> = (set, get) => {
  // Terminal distill-progress fixed debounce window.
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
    onReset: () => {
      cancelBurst();
      set({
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
    const s = get() as Deps;
    return s.currentProject ? s.activePage : (s.homeSection ?? s.activePage);
  };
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

    setCraftTab: (tab) => {
      set({ craftTab: tab });
    },

    toggleCraftTagFilter: (tag) => {
      const current = get().craftTagFilter;
      set({
        craftTagFilter: current.includes(tag)
          ? current.filter((t) => t !== tag)
          : [...current, tag],
      });
    },

    clearCraftFilters: () => {
      set({ craftTagFilter: [], craftMaterialFilter: null });
    },

    openCraftForMaterial: (materialId) => {
      set({ craftMaterialFilter: materialId, craftTagFilter: [], craftTab: 'queue' });
    },

    openCraftMergeReview: (reviewId) => {
      set({ craftActiveReviewId: reviewId });
    },

    closeCraftMergeReview: () => {
      set({ craftActiveReviewId: null });
    },

    loadCraftCards: async (force = false) => {
      if (!force && (get().craftCardsLoaded || get().craftCardsLoading)) return;
      const req = guard.begin('cards');
      set({ craftCardsLoading: true, craftCardsError: null });
      try {
        const rows = await listCraftCards({ sort: 'updated-desc' });
        if (!req.isCurrent()) return;
        set({ craftCards: rows, craftCardsLoading: false, craftCardsLoaded: true });
      } catch (err) {
        if (!req.isCurrent()) return;
        set({ craftCardsLoading: false, craftCardsError: errorReason(err) });
      }
    },

    loadCraftCard: async (cardId, force = false) => {
      const s = get();
      if (!force && s.craftCardDetailId === cardId && s.craftCardDetail !== null) return;
      const req = guard.begin('detail');
      set({ craftCardDetailLoading: true, craftCardDetailId: cardId, craftCardDetailError: null });
      try {
        const card = await getCraftCard(cardId);
        if (!req.isCurrent()) return;
        set({ craftCardDetail: card, craftCardDetailLoading: false });
      } catch (err) {
        if (!req.isCurrent()) return;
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
      const req = guard.begin('terms');
      set({ craftTermsLoading: true });
      try {
        const terms = await listCraftTerms({});
        if (!req.isCurrent()) return;
        set({ craftTerms: terms, craftTermsLoading: false, craftTermsLoaded: true });
      } catch {
        if (!req.isCurrent()) return;
        set({ craftTermsLoading: false });
      }
    },

    loadCraftMergeReviews: async (force = false) => {
      if (!force && (get().craftMergeReviewsLoaded || get().craftMergeReviewsLoading)) return;
      const req = guard.begin('mergeReviews');
      set({ craftMergeReviewsLoading: true });
      try {
        const reviews = await listCraftMergeReviews({});
        if (!req.isCurrent()) return;
        set({
          craftMergeReviews: reviews,
          craftMergeReviewsLoading: false,
          craftMergeReviewsLoaded: true,
        });
      } catch {
        if (!req.isCurrent()) return;
        set({ craftMergeReviewsLoading: false });
      }
    },

    loadCraftDistillLedgers: async (force = false) => {
      if (!force && get().craftDistillLedgersLoaded) return;
      const req = guard.begin('ledgers');
      try {
        const ledgers = await getCraftDistillStatus({});
        if (!req.isCurrent()) return;
        set({ craftDistillLedgers: ledgers, craftDistillLedgersLoaded: true });
      } catch {
        // Non-blocking fallback.
      }
    },

    loadCraftMaterialNames: async (force = false) => {
      const projectId = (get() as Deps).currentProject?.projectId ?? null;
      const cacheKey = projectId ?? '__global__';
      if (!force && get().craftMaterialNamesLoadedForProjectId === cacheKey) return;
      const req = guard.begin('materialNames');
      const names: Record<string, string> = {};
      try {
        const globalRows = await listMaterials({ scope: 'global' });
        if (!req.isCurrent()) return;
        for (const row of globalRows) names[row.materialId] = row.name;
        if (projectId !== null) {
          const projectRows = await listMaterials({ scope: 'project', projectId });
          for (const row of projectRows) names[row.materialId] = row.name;
        }
        if (!req.isCurrent()) return;
        if (((get() as Deps).currentProject?.projectId ?? null) !== projectId) return;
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
      if (unsubscribe === null) return; // 桥缺面（旧 preload）——静默，打开 force 补偿兜底
      set({ craftEventsSubscribed: true });
    },

    handleCraftDistillProgress: (event) => {
      // 可见性门控：两消费面（手艺页/材料页）都不可见不响应。
      const page = visiblePage();
      if (page !== 'craft' && page !== 'materials') return;
      if (event.status === 'running' || event.status === 'pending') {
        // 运行态：进度图 patch（廉价——两页徽章共用，无 IPC）。
        set({ craftDistillProgress: { ...get().craftDistillProgress, [event.materialId]: event } });
        return;
      }
      // 终态：进度图删条目（徽章回落台账行——stats/error 在台账侧）+ 聚合窗重拉。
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
      if (visible === get().craftSurfacesVisible) return; // 边沿触发（重复通知无动作）
      set({ craftSurfacesVisible: visible });
      if (!visible) return; // 开→关无动作
      // 关→开补偿：事件可丢的读侧兜底——force 重拉（craft 页四清单 + 台账）。
      void get().loadCraftCards(true);
      void get().loadCraftTerms(true);
      void get().loadCraftMergeReviews(true);
      void get().loadCraftDistillLedgers(true);
      void get().loadCraftMaterialNames(true);
    },
  };
};
