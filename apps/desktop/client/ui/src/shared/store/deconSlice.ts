/**
 * 「拆书」页 slice（E10.3b W6，design §8）——拆解会话清单/详情/进度/产物阅读的数据面。
 *
 * 数据面（机器级——closure_decon_* 表住 ~/.orison 引擎，跨项目存续）：job 清单（decon:list）
 * + 选中 job 详情（decon:get：passStates + canon + 词典/实体 + reviews + reportCounts）+
 * progress 进度图（decon:progress 事件）+ product/report 读面（闸门卡/产出阅读取数）。
 * IPC 全经 shared/api/decon（module-structure invariant）。
 *
 * **项目隔离（registerProjectReset）**：切项目或同路径重开时全量清空项目/双轨拆书缓存、
 * 选中态、报告/产物缓存、进度图、错误态与未消费材料预填意图，递增 `projectEpoch` 与全部
 * `reqSeq` 并取消 150ms 聚合定时器，防止旧项目（含 R18/私有拆书报告）在途响应写入新项目。
 *
 * 事件刷新三件套（spec/ui/state-management，mirror materialsSlice/craftSlice 全套）：
 * 1. **可见性门控**：decon:progress 事件入口先查 `activePage === 'decon'`，页面不可见即丢。
 * 2. **debounce 聚合窗**：终态事件（running 之外——done/paused/capped/stale/failed/cancelled）
 *    进固定 150ms 窗，到期 force 重拉清单 + 选中详情 + 报告 meta；运行中事件只 patch 进度图
 *    （廉价内存面——当前 pass/unit/elapsedMs 的徽章源）不开窗。
 * 3. **打开 force 补偿**：onDeconPageVisibility 只在关→开边沿 force 重拉（事件 best-effort
 *    可丢的读侧兜底）；App.tsx 按 activePage 接线。
 *
 * 进度图（deconProgress）持运行中事件；终态事件到达即删该 jobId 条目（状态/错误面回落
 * job 行——capped/failed 的 error 在 job 行，防双源分歧，mirror craftDistillProgress）。
 * **例外（CR-10 note 面）**：带非空 `note` 的终态事件（闸门暂停的「待人工确认」软提示）在图内
 * 留存供横幅消费——事件 best-effort 可丢，丢则回落 review 行判定的既有文案；续跑 running 事件
 * 自然覆盖。
 *
 * **闸门确认即续跑**（design §6 拍板①）：shell 的 decon:approve-review handler 是**唯一
 * start 所有者**（approve 成功即壳内自动 start + spawn 管线续跑——CR-3 单所有者纪律：正确性
 * 不靠幂等兜底）。slice 只做成功后刷新 detail（job 行翻 running 的可见反馈），**不再二次
 * invoke start**。
 */
import type { StateCreator } from 'zustand';
import type {
  DeconApproveReviewResult,
  DeconConfirmRerunResult,
  DeconCreateInput,
  DeconCreateResult,
  DeconDeleteResult,
  DeconExportStyleResult,
  DeconJob,
  DeconJobDetail,
  DeconProductRow,
  DeconProgressEvent,
  DeconReportKind,
  DeconReportMeta,
  DeconReportRow,
  DeconReviewCheckpoint,
  DeconStartResult,
  DeconTransitionResult,
} from '@closure/shared-contracts';
import type { DeconBudgetInput } from '@closure/shared-contracts';
import {
  approveDeconReview as approveDeconReviewApi,
  confirmRerunDecon as confirmRerunDeconApi,
  createDecon as createDeconApi,
  deleteDecon as deleteDeconApi,
  exportDeconStyle as exportDeconStyleApi,
  fetchDeconProducts as fetchDeconProductsApi,
  fetchDeconReports as fetchDeconReportsApi,
  getDecon as getDeconApi,
  listDeconJobs,
  pauseDecon as pauseDeconApi,
  cancelDecon as cancelDeconApi,
  startDecon as startDeconApi,
  subscribeDeconProgress,
} from '../api/decon';
import { createProjectEpochGuard } from '../hooks/createProjectResource';

/** 「拆书」页产出阅读五 tab（design §8 ⑤——读法/章评/细批/风格/canon）。 */
export type DeconOutputTab = 'reading' | 'chapters' | 'scenes' | 'style' | 'canon';

/**
 * 材料 → 拆书 预填意图（F8 narrow exception——transient 导航态，design「Responsive and
 * integration seam」）：材料行动作携 materialId + scope + projectId 三元组进拆书页并向导。
 * **一次性消费**（向导真实材料池装载并校验合格后取走即清）；任何向导开合（`setDeconWizardOpen`）
 * 清未消费意图——普通「新建拆解」永远无意图起步。机器级 job 态零触及（无持久化零 IPC）。
 */
export type DeconMaterialIntent = {
  materialId: string;
  scope: 'project' | 'global';
  /** 意图产生时的项目身份（project 车道必填；global 为产生时所在项目或 null）——消费侧
   *  校验与当前项目一致才预填，项目已切 = 作废（stale projectId 不流入 createDeconJob）。 */
  projectId: string | null;
};

/** decon:progress 终态事件聚合窗时长（导出供测试对表，勿内联字面量）。 */
export const DECON_EVENT_DEBOUNCE_MS = 150;

export type DeconSlice = {
  // ── 视图态 ──
  /** 新建拆解向导开合。 */
  deconWizardOpen: boolean;
  setDeconWizardOpen: (open: boolean) => void;
  /**
   * 材料 → 拆书 预填意图（transient——见 DeconMaterialIntent；null = 无意图）。
   * 携意图开向导走 `requestDeconMaterialPrefill`；普通 `setDeconWizardOpen` 开合即清。
   */
  deconMaterialIntent: DeconMaterialIntent | null;
  /** 材料行动作入口：携意图开向导（原子 set——不经 setDeconWizardOpen，避免开合清意图）。 */
  requestDeconMaterialPrefill: (intent: DeconMaterialIntent) => void;
  /** 向导消费意图（真实池装载校验后取走即清；返回 null = 无意图/已清）。 */
  consumeDeconMaterialIntent: () => DeconMaterialIntent | null;
  /** 清未消费意图（向导内项目切换 belt 等防御面）。 */
  clearDeconMaterialIntent: () => void;
  deconSelectedJobId: string | null;
  /** 选中 job（null = 清选——联动清详情/报告面）。 */
  selectDeconJob: (jobId: string | null) => void;
  deconOutputTab: DeconOutputTab;
  setDeconOutputTab: (tab: DeconOutputTab) => void;

  // ── job 清单 ──
  deconJobsLoaded: boolean;
  deconJobs: DeconJob[];
  deconJobsLoading: boolean;
  deconJobsError: string | null;

  // ── 选中 job 详情（decon:get 聚合面）──
  deconDetail: DeconJobDetail | null;
  deconDetailLoading: boolean;
  deconDetailError: string | null;

  // ── 进度图（jobId → 最新运行中事件；终态事件即删条目）──
  deconProgress: Record<string, DeconProgressEvent>;

  // ── product 读面（闸门卡 findings / 产出阅读取数——`${jobId}:${pass ?? '*'}` 键控）──
  deconProducts: Record<string, DeconProductRow[]>;
  deconProductsLoading: boolean;

  // ── report 读面（列表 meta 只回 meta——内容经单取，design §8）──
  deconReportMetas: DeconReportMeta[];
  deconReportMetasLoadedFor: string | null;
  deconReportsLoading: boolean;
  /** 按 `${jobId}:${kind}:${unit}` 隔离的已取报告缓存（切 tab / 切卡往返零 IPC 瞬时恢复；终态事件刷新时清空）。 */
  deconReportCache: Record<string, DeconReportRow>;
  /** 单取全文（kind:unit 键控展示——null = 未取/清空）。 */
  deconReportContent: DeconReportRow | null;
  deconReportContentKey: string | null;
  deconReportContentLoading: boolean;

  deconEventsSubscribed: boolean;
  deconPageVisible: boolean;

  loadDeconJobs: (force?: boolean) => Promise<void>;
  loadDeconJobDetail: (jobId: string, force?: boolean) => Promise<void>;
  createDeconJob: (input: DeconCreateInput) => Promise<DeconCreateResult>;
  startDeconJob: (jobId: string, budget?: DeconBudgetInput) => Promise<DeconStartResult>;
  pauseDeconJob: (jobId: string) => Promise<DeconTransitionResult>;
  cancelDeconJob: (jobId: string) => Promise<DeconTransitionResult>;
  deleteDeconJob: (jobId: string) => Promise<DeconDeleteResult>;
  /**
   * 闸门确认（approve-review ok → **壳内自动 start 续跑**——CR-3 壳 handler 唯一 start
   * 所有者；slice 只刷新 detail，零二次 start）。返 approve 结果原样。
   */
  approveDeconReview: (
    jobId: string,
    checkpoint: DeconReviewCheckpoint,
  ) => Promise<
    DeconApproveReviewResult | { ok: false; error: 'operation-failed'; message: string }
  >;
  /** stale 确认重跑（W7 小补③——shell 侧 confirm+start 一体；成功后刷新清单/详情）。 */
  confirmRerunDecon: (jobId: string) => Promise<DeconConfirmRerunResult>;
  /**
   * product 行拉取（CR-8：`filter.pass` 全值精确 / `filter.passStem` pass 前缀——'p4' 匹配全部
   * p4:<dim> 含 p4:style，维内裁剪归 UI 消费面；缺省 = 全部）。成功回填缓存（键 =
   * `${jobId}:${pass ?? passStem ?? '*'}`——不同过滤面互不覆写）。
   */
  fetchDeconProducts: (
    jobId: string,
    filter?: { pass?: string; passStem?: string },
  ) => Promise<DeconProductRow[]>;
  loadDeconReportMetas: (jobId: string, force?: boolean) => Promise<void>;
  /** 报告单取全文（kind:unit 键控展示 + `${jobId}:${kind}:${unit}` 缓存；force=true 强拉更新缓存）。 */
  fetchDeconReport: (
    jobId: string,
    kind: DeconReportKind,
    unit: string,
    force?: boolean,
  ) => Promise<void>;
  clearDeconReportContent: () => void;
  exportDeconStyle: (jobId: string, projectId: string) => Promise<DeconExportStyleResult>;

  subscribeDeconEvents: () => void;
  /** 事件处理（订阅回调入口；独立暴露供测试直调）。 */
  handleDeconProgress: (event: DeconProgressEvent) => void;
  /** 页面可见性通知（App 按 activePage 接线；关→开边沿 force 重拉）。 */
  onDeconPageVisibility: (visible: boolean) => void;
};

type Deps = DeconSlice & {
  /** panelsSlice 状态（事件可见性门控单源；最小组合测试 store 须随附本字段）。 */
  activePage: string;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 终态刷新族（清单 + 选中详情 + 报告 meta——capped/stale 状态面都在 job 行/detail）。
 * **products 与 report 缓存一并清空**（CR-9 + 终态失效刷新）：confirm-rerun / 终态事件到达后
 * 产物面可能已更新，清空缓存并在当前已打开某篇报告时后台 force 重拉该篇。
 */
function refreshAfterJobMutation(
  set: (partial: Partial<DeconSlice>) => void,
  get: () => DeconSlice,
): void {
  const id = get().deconSelectedJobId;
  const activeKey = get().deconReportContentKey;
  const activeReport = get().deconReportContent;
  set({ deconProducts: {}, deconReportCache: {} });
  void get().loadDeconJobs(true);
  if (id !== null) {
    void get().loadDeconJobDetail(id, true);
    void get().loadDeconReportMetas(id, true);
    if (
      activeKey !== null &&
      activeReport !== null &&
      activeReport.jobId === id &&
      `${activeReport.kind}:${activeReport.unit}` === activeKey
    ) {
      void get()
        .fetchDeconReport(id, activeReport.kind, activeReport.unit, true)
        .catch(() => {
          // 终态后台重拉失败静默降级，不抛未捕获异常。
        });
    }
  }
}

export const createDeconSlice: StateCreator<Deps, [], [], DeconSlice> = (set, get) => {
  // Terminal decon:progress fixed debounce window.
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
        deconWizardOpen: false,
        deconMaterialIntent: null,
        deconSelectedJobId: null,
        deconJobsLoaded: false,
        deconJobs: [],
        deconJobsLoading: false,
        deconJobsError: null,
        deconDetail: null,
        deconDetailLoading: false,
        deconDetailError: null,
        deconProgress: {},
        deconProducts: {},
        deconProductsLoading: false,
        deconReportMetas: [],
        deconReportMetasLoadedFor: null,
        deconReportsLoading: false,
        deconReportCache: {},
        deconReportContent: null,
        deconReportContentKey: null,
        deconReportContentLoading: false,
      });
    },
  });

  const fireBurst = () => {
    burstTimer = null;
    if (!burstTerminal) return;
    burstTerminal = false;
    if (burstEpoch !== guard.epoch) return;
    if ((get() as Deps).activePage !== 'decon') return;
    refreshAfterJobMutation(set, get);
  };

  return {
    deconWizardOpen: false,
    deconMaterialIntent: null,
    deconSelectedJobId: null,
    deconOutputTab: 'reading',

    deconJobsLoaded: false,
    deconJobs: [],
    deconJobsLoading: false,
    deconJobsError: null,

    deconDetail: null,
    deconDetailLoading: false,
    deconDetailError: null,

    deconProgress: {},

    deconProducts: {},
    deconProductsLoading: false,

    deconReportMetas: [],
    deconReportMetasLoadedFor: null,
    deconReportsLoading: false,
    deconReportCache: {},
    deconReportContent: null,
    deconReportContentKey: null,
    deconReportContentLoading: false,

    deconEventsSubscribed: false,
    deconPageVisible: false,

    setDeconWizardOpen: (open) => {
      // 任何向导开合清未消费意图：普通「新建拆解」开 = 无意图起步（F8 design——手动开清
      // 先前意图）；关 = 未消费意图作废（不跨开合残留）。
      set({ deconWizardOpen: open, deconMaterialIntent: null });
    },

    requestDeconMaterialPrefill: (intent) => {
      // 原子 set（不开 setDeconWizardOpen——那会先清掉本意图）。页内切换由调用方
      // （MaterialsPage）setActivePage('decon') 承担。
      set({ deconWizardOpen: true, deconMaterialIntent: intent });
    },

    consumeDeconMaterialIntent: () => {
      const intent = get().deconMaterialIntent;
      if (intent !== null) set({ deconMaterialIntent: null });
      return intent;
    },

    clearDeconMaterialIntent: () => {
      if (get().deconMaterialIntent !== null) set({ deconMaterialIntent: null });
    },

    selectDeconJob: (jobId) => {
      if (jobId === null) {
        guard.cancelChannel('detail');
        guard.cancelChannel('metas');
        set({
          deconSelectedJobId: null,
          deconDetail: null,
          deconDetailLoading: false,
          deconDetailError: null,
          deconReportMetas: [],
          deconReportMetasLoadedFor: null,
          deconReportsLoading: false,
          deconReportContent: null,
          deconReportContentKey: null,
          deconReportContentLoading: false,
        });
        return;
      }
      const s = get();
      if (jobId === s.deconSelectedJobId && s.deconDetail?.job.jobId === jobId) {
        if (s.deconReportMetasLoadedFor !== jobId && !s.deconReportsLoading) {
          void get().loadDeconReportMetas(jobId, false);
        }
        return;
      }
      guard.cancelChannel('detail');
      guard.cancelChannel('metas');
      set({
        deconSelectedJobId: jobId,
        deconDetail: null,
        deconDetailLoading: false,
        deconDetailError: null,
        deconReportMetas: [],
        deconReportMetasLoadedFor: null,
        deconReportsLoading: false,
        deconReportContent: null,
        deconReportContentKey: null,
        deconReportContentLoading: false,
      });
      void get().loadDeconJobDetail(jobId, false);
      void get().loadDeconReportMetas(jobId, false);
    },

    setDeconOutputTab: (tab) => {
      set({ deconOutputTab: tab });
    },

    loadDeconJobs: async (force = false) => {
      if (!force && (get().deconJobsLoaded || get().deconJobsLoading)) return;
      const req = guard.begin('jobs');
      set({ deconJobsLoading: true, deconJobsError: null });
      try {
        const rows = await listDeconJobs({});
        if (!req.isCurrent()) return;
        set({ deconJobs: rows, deconJobsLoading: false, deconJobsLoaded: true });
      } catch (err) {
        if (!req.isCurrent()) return;
        set({ deconJobsLoading: false, deconJobsError: errorReason(err) });
      }
    },

    loadDeconJobDetail: async (jobId, force = false) => {
      const s = get();
      if (!force && s.deconDetail?.job.jobId === jobId) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const selectedAtStart = s.deconSelectedJobId;
      const req = guard.begin('detail');
      set({ deconDetailLoading: true, deconDetailError: null });
      try {
        const detail = await getDeconApi(jobId);
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({ deconDetail: detail, deconDetailLoading: false });
      } catch (err) {
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({ deconDetail: null, deconDetailLoading: false, deconDetailError: errorReason(err) });
      }
    },

    createDeconJob: async (input) => {
      const originEpoch = guard.epoch;
      const result = await createDeconApi(input);
      if (result.ok && originEpoch === guard.epoch) {
        guard.cancelChannel('detail');
        guard.cancelChannel('metas');
        set({
          deconSelectedJobId: result.job.jobId,
          deconDetail: null,
          deconDetailError: null,
          deconReportMetas: [],
          deconReportMetasLoadedFor: null,
          deconReportContent: null,
          deconReportContentKey: null,
          deconReportContentLoading: false,
        });
        void get().loadDeconJobs(true);
        void get().loadDeconJobDetail(result.job.jobId, true);
      }
      return result;
    },

    startDeconJob: async (jobId, budget) => {
      const originEpoch = guard.epoch;
      const result = await startDeconApi({ jobId, ...(budget !== undefined ? { budget } : {}) });
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    pauseDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await pauseDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    cancelDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await cancelDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    deleteDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await deleteDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) {
        const prefix = `${jobId}:`;
        const nextProducts: Record<string, DeconProductRow[]> = {};
        for (const [k, v] of Object.entries(get().deconProducts ?? {})) {
          if (!k.startsWith(prefix)) nextProducts[k] = v;
        }
        const nextReportCache: Record<string, DeconReportRow> = {};
        for (const [k, v] of Object.entries(get().deconReportCache ?? {})) {
          if (!k.startsWith(prefix)) nextReportCache[k] = v;
        }
        set({ deconProducts: nextProducts, deconReportCache: nextReportCache });
        if (get().deconSelectedJobId === jobId) get().selectDeconJob(null);
        void get().loadDeconJobs(true);
      }
      return result;
    },

    approveDeconReview: async (jobId, checkpoint) => {
      const originEpoch = guard.epoch;
      let approve: DeconApproveReviewResult;
      try {
        approve = await approveDeconReviewApi({ jobId, checkpoint });
      } catch (err) {
        return { ok: false, error: 'operation-failed', message: errorReason(err) };
      }
      if (approve.ok && originEpoch === guard.epoch) {
        const nextProgress = { ...get().deconProgress };
        delete nextProgress[jobId];
        set({ deconProgress: nextProgress });
        refreshAfterJobMutation(set, get);
      }
      return approve;
    },

    confirmRerunDecon: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await confirmRerunDeconApi({ jobId });
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    fetchDeconProducts: async (jobId, filter) => {
      const key = `${jobId}:${filter?.pass ?? filter?.passStem ?? '*'}`;
      const overall = guard.begin('products');
      const keyed = guard.begin(`products:${key}`);
      set({ deconProductsLoading: true });
      try {
        const result = await fetchDeconProductsApi({
          jobId,
          ...(filter?.pass !== undefined ? { pass: filter.pass } : {}),
          ...(filter?.passStem !== undefined ? { passStem: filter.passStem } : {}),
        });
        if (!overall.isSameScope()) return result.products;
        const isLatestForKey = keyed.isCurrent();
        const isLatestOverall = overall.isCurrent();
        if (isLatestForKey || isLatestOverall) {
          set({
            ...(isLatestOverall ? { deconProductsLoading: false } : {}),
            ...(isLatestForKey
              ? { deconProducts: { ...get().deconProducts, [key]: result.products } }
              : {}),
          });
        }
        return result.products;
      } catch (err) {
        if (overall.isCurrent()) {
          set({ deconProductsLoading: false });
        }
        throw err;
      }
    },

    loadDeconReportMetas: async (jobId, force = false) => {
      const s = get();
      if (!force && s.deconReportMetasLoadedFor === jobId) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const selectedAtStart = s.deconSelectedJobId;
      const req = guard.begin('metas');
      set({ deconReportsLoading: true });
      try {
        const result = await fetchDeconReportsApi({ jobId });
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({
          deconReportMetas: result.list,
          deconReportMetasLoadedFor: jobId,
          deconReportsLoading: false,
        });
      } catch {
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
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

      const keyed = guard.begin(`report:${cacheKey}`);
      if (isActiveTarget()) {
        set({ deconReportContentLoading: true, deconReportContentKey: key });
      }
      try {
        const result = await fetchDeconReportsApi({ jobId, kind, unit });
        if (!keyed.isSameScope()) return;
        const isLatestForKey = keyed.isCurrent();
        const prevCache = get().deconReportCache ?? {};
        const nextCache =
          isLatestForKey && result.report !== null
            ? { ...prevCache, [cacheKey]: result.report }
            : prevCache;
        if (!isActiveTarget() || get().deconReportContentKey !== key || !isLatestForKey) {
          if (isLatestForKey && result.report !== null) {
            set({ deconReportCache: nextCache });
          }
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

    clearDeconReportContent: () => {
      set({
        deconReportContent: null,
        deconReportContentKey: null,
        deconReportContentLoading: false,
      });
    },

    exportDeconStyle: async (jobId, projectId) => exportDeconStyleApi({ jobId, projectId }),

    subscribeDeconEvents: () => {
      if (get().deconEventsSubscribed) return;
      const unsubscribe = subscribeDeconProgress((event) => {
        get().handleDeconProgress(event);
      });
      if (unsubscribe === null) return; // 桥缺面（旧 preload）——静默，打开 force 补偿兜底
      set({ deconEventsSubscribed: true });
    },

    handleDeconProgress: (event) => {
      // 可见性门控：页面不可见不响应（管线逐 pass/逐章广播不触发面板外重拉）。
      if ((get() as Deps).activePage !== 'decon') return;
      if (event.status === 'running') {
        // 运行态：进度图 patch（当前 pass/unit + elapsedMs——廉价内存面）。
        set({ deconProgress: { ...get().deconProgress, [event.jobId]: event } });
        return;
      }
      // 终态：进度图删条目（状态/错误面回落 job 行）+ 聚合窗重拉。带非空 note 的事件例外
      // 留存（CR-10：闸门暂停软提示——横幅消费面；running 续跑事件自然覆盖）。
      const next = { ...get().deconProgress };
      if (event.note !== undefined && event.note !== '') {
        next[event.jobId] = event;
      } else {
        delete next[event.jobId];
      }
      set({ deconProgress: next });
      burstTerminal = true;
      burstEpoch = guard.epoch;
      if (burstTimer === null) {
        burstTimer = setTimeout(fireBurst, DECON_EVENT_DEBOUNCE_MS);
      }
    },

    onDeconPageVisibility: (visible) => {
      if (visible === get().deconPageVisible) return; // 边沿触发（重复通知无动作）
      set({ deconPageVisible: visible });
      if (!visible) return; // 开→关无动作
      // 关→开补偿：事件可丢的读侧兜底——force 重拉清单 + 选中详情 + 报告 meta。
      void get().loadDeconJobs(true);
      const id = get().deconSelectedJobId;
      if (id !== null) {
        void get().loadDeconJobDetail(id, true);
        void get().loadDeconReportMetas(id, true);
      }
    },
  };
};
