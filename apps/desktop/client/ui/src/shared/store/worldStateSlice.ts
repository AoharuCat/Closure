/**
 * 世界状态面板 slice（dogfood R2 #92，task 08-29-world-state-panel S3 + Wave 7 M6 系统表）。
 *
 * 三级视图状态机（design v2「视图模型」）：
 *   L1 overview（默认）→ L2 slice（某 storyTime 的世界切片）→ L3 subject（主体脊柱）。
 * 状态 = `{view, viewT, selectedSubjectId, asOfT, axisOn, pathFilter, segment,
 * collapsedSubjectTypes}`（嵌套单字段 `worldView`，便于整体持久化/重置；后两者 W11d 加：
 * 总览分段「时点 / 主体」+ 主体分组收起态）+ 三份数据缓存（overview / sliceDetail /
 * subjectDetail，各带 loading/error + **数据归属 projectId**）+ Wave 7 M6 自定义系统表状态面。
 */
import type { StateCreator } from 'zustand';
import type {
  CustomTableRow,
  CustomWorldTableDef,
  CustomWorldTableDetail,
  CustomWorldTableSummary,
  CustomWorldTablesRadarSummary,
  MutateCustomWorldTableResult,
  WorldChangedEvent,
  WorldCustomTableDetailResponse,
  WorldCustomTableMutateRequest,
  WorldOverview,
  WorldPatchAxis,
  WorldSimAuditLog,
  WorldSimAutonomyMode,
  WorldSimDashboardState,
  WorldSimV2OverrideItemInput,
  WorldSimV2OverrideItemResult,
  WorldSimV2PromoteCharacterInput,
  WorldSimV2PromoteCharacterResult,
  WorldSimV2RollbackLastTickResult,
  WorldSimV2RunManualTickInput,
  WorldSimV2RunManualTickResult,
  WorldSimV2SetAutonomyModeResult,
  WorldSliceDetail,
  WorldSimV2ApplyStarterPackResult,
  WorldSubjectDetail,
} from '@closure/shared-contracts';
import type { SidebarPanel } from './types';
import { registerProjectReset } from './resetRegistry';
import { storage } from './storage';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import {
  deleteWorldCustomTable as deleteWorldCustomTableApi,
  fetchWorldCustomTableDetail,
  fetchWorldCustomTablesList,
  fetchWorldOverview,
  fetchWorldSliceDetail,
  fetchWorldSubjectDetail,
  mutateWorldCustomTable as mutateWorldCustomTableApi,
  upsertWorldCustomTable as upsertWorldCustomTableApi,
} from '../api/worldState';
import {
  applyStarterPack as applyWorldSimStarterPackApi,
  getDashboardState as fetchWorldSimDashboardState,
  hasWorldSimV2Bridge,
  overrideItem as overrideWorldSimItemApi,
  promoteCharacterToActiveActor as promoteWorldSimActorApi,
  rollbackLastTick as rollbackWorldSimLastTickApi,
  runManualTick as runWorldSimManualTickApi,
  setAutonomyMode as setWorldSimAutonomyModeApi,
} from '../api/worldSim';

// ── 视图状态机 ──

/** 三级缩放视图（design「视图模型」；L2/L3 渲染在 S5，状态机本 slice 先行就位）。 */
export type WorldView = 'overview' | 'slice' | 'subject';

/**
 * 总览分段（W11d，task 09-29 design §16.7）：工具条分段切换「时点 / 主体」。决定 overview
 * 层显示哪张列表（时点脊柱 / 全高主体分组列表），也是 L2/L3「返回」回到的那张列表。
 * 导航 action（goWorldSlice/goWorldSubject）不改分段——分段只记「从哪张列表来」。
 */
export type WorldSegment = 'time' | 'subject';

/** Wave 7 M6 + Wave 9A：世界状态面板顶层标签页（演进轨迹 / 系统表 / 暗流时钟）。 */
export type WorldPanelTab = 'state' | 'tables' | 'undercurrent';

/** 五轴全集（镜像 worldPatchAxisSchema；UI 遍历用，避免散落字面量）。 */
export const WORLD_AXES: readonly WorldPatchAxis[] = [
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
];

/** 轴开关（Record 而非 Set——JSON 持久化天然安全，O(1) 判定）。 */
export type WorldAxisToggles = Record<WorldPatchAxis, boolean>;

const DEFAULT_AXIS_ON: WorldAxisToggles = {
  physical: true,
  cognitive: true,
  emotional: true,
  relational: true,
  factional: true,
};

export type WorldViewState = {
  view: WorldView;
  /** L2 锚定的 storyTime（场锚点，非章号）。 */
  viewT: number | null;
  /** L3 选中的主体 id。 */
  selectedSubjectId: string | null;
  /** L3 as-of 截断 storyTime；null = 现在（缺省语义单源在 worldSubjectDetailRequestSchema）。 */
  asOfT: number | null;
  /** L3 快照键钻取（JSON Pointer path；null = 无钻取）。 */
  pathFilter: string | null;
  axisOn: WorldAxisToggles;
  /** 总览分段（W11d）：overview 层显示时点脊柱还是主体列表。 */
  segment: WorldSegment;
  /** 主体列表里收起的类型分组（W11d：收起态随视图态持久化；值 = subject.type 原串）。 */
  collapsedSubjectTypes: string[];
};

const DEFAULT_VIEW_STATE: WorldViewState = {
  view: 'overview',
  viewT: null,
  selectedSubjectId: null,
  asOfT: null,
  pathFilter: null,
  axisOn: { ...DEFAULT_AXIS_ON },
  segment: 'time',
  collapsedSubjectTypes: [],
};

/** 新鲜默认视图态（嵌套 Record / 数组逐次新建——reset/初值不共享可变引用）。 */
function defaultViewState(): WorldViewState {
  return { ...DEFAULT_VIEW_STATE, axisOn: { ...DEFAULT_AXIS_ON }, collapsedSubjectTypes: [] };
}

/** 收起分组持久化上限（防畸形快照灌入超长数组；正常项目类型数个位数）。 */
const MAX_COLLAPSED_TYPES = 64;

// ── 持久化（视图状态过刷新存活，#86）──

const VIEW_STATE_KEY_PREFIX = 'world_view_state:';

function viewStateStorageKey(projectPath: string): string {
  return VIEW_STATE_KEY_PREFIX + normalizeProjectPathForCompare(projectPath);
}

function persistViewState(state: WorldViewState, projectPath: string | null | undefined): void {
  if (!projectPath) return;
  storage.set(viewStateStorageKey(projectPath), state);
}

function coerceSavedViewState(raw: unknown): WorldViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const viewT = typeof r.viewT === 'number' && Number.isInteger(r.viewT) ? r.viewT : null;
  const selectedSubjectId =
    typeof r.selectedSubjectId === 'string' && r.selectedSubjectId.length > 0
      ? r.selectedSubjectId
      : null;
  let view: WorldView = r.view === 'slice' || r.view === 'subject' ? r.view : 'overview';
  if (view === 'slice' && viewT === null) view = 'overview';
  if (view === 'subject' && selectedSubjectId === null) view = 'overview';
  const axisOn = { ...DEFAULT_AXIS_ON };
  if (r.axisOn && typeof r.axisOn === 'object') {
    const saved = r.axisOn as Record<string, unknown>;
    for (const axis of WORLD_AXES) {
      if (typeof saved[axis] === 'boolean') axisOn[axis] = saved[axis] as boolean;
    }
  }
  const segment: WorldSegment =
    r.segment === 'time' || r.segment === 'subject'
      ? r.segment
      : view === 'subject'
        ? 'subject'
        : 'time';
  const collapsedSubjectTypes: string[] = [];
  if (Array.isArray(r.collapsedSubjectTypes)) {
    for (const item of r.collapsedSubjectTypes) {
      if (typeof item !== 'string' || item.length === 0 || collapsedSubjectTypes.includes(item))
        continue;
      collapsedSubjectTypes.push(item);
      if (collapsedSubjectTypes.length >= MAX_COLLAPSED_TYPES) break;
    }
  }
  return {
    view,
    viewT,
    selectedSubjectId,
    asOfT: typeof r.asOfT === 'number' && Number.isInteger(r.asOfT) ? r.asOfT : null,
    pathFilter: typeof r.pathFilter === 'string' && r.pathFilter.length > 0 ? r.pathFilter : null,
    axisOn,
    segment,
    collapsedSubjectTypes,
  };
}

// ── 事件影响判定（design「面板响应」；纯函数便于单测与 Wave 3 复用）──

export function worldEventAffectsSlice(event: WorldChangedEvent, viewT: number): boolean {
  if (event.kind === 'backfill' || event.kind === 'reset') return true;
  return event.sliceT === viewT;
}

export function worldEventAffectsSubject(event: WorldChangedEvent, subjectId: string): boolean {
  if (event.kind === 'backfill' || event.kind === 'reset') return true;
  return event.subjectIds?.includes(subjectId) ?? false;
}

export const WORLD_EVENT_DEBOUNCE_MS = 150;

// ── slice ──

export type WorldStateSlice = {
  /** 三级视图状态机（交互态全量；持久化面 = 本字段整体）。 */
  worldView: WorldViewState;
  /** 视图态已为哪个项目路径水合过（防重复读 storage；项目切换 reset 清空）。 */
  worldViewHydratedPath: string | null;

  // 三数据缓存（project-scoped，不持久化）。
  worldOverview: WorldOverview | null;
  worldOverviewProjectId: string | null;
  worldOverviewLoading: boolean;
  worldOverviewError: string | null;
  worldSliceDetail: WorldSliceDetail | null;
  worldSliceDetailT: number | null;
  worldSliceDetailProjectId: string | null;
  worldSliceDetailLoading: boolean;
  worldSliceDetailError: string | null;
  worldSubjectDetail: WorldSubjectDetail | null;
  worldSubjectDetailSubjectId: string | null;
  worldSubjectDetailProjectId: string | null;
  worldSubjectDetailLoading: boolean;
  worldSubjectDetailError: string | null;

  // Wave 7 M6：自定义系统表状态与缓存（project-scoped）
  worldActiveTab: WorldPanelTab;
  worldCustomTables: CustomWorldTableSummary[];
  worldCustomTablesRadar: CustomWorldTablesRadarSummary | null;
  worldCustomTablesProjectId: string | null;
  worldCustomTablesLoading: boolean;
  worldCustomTablesError: string | null;
  selectedCustomTableId: string | null;
  worldCustomTableDetail: WorldCustomTableDetailResponse;
  worldCustomTableDetailTableId: string | null;
  worldCustomTableAsOfT: number | null;
  worldCustomTableDetailAsOfT: number | null;
  worldCustomTableDetailProjectId: string | null;
  worldCustomTableDetailLoading: boolean;
  worldCustomTableDetailError: string | null;
  worldCustomTableMutating: boolean;
  worldCustomTableDryRunResult: MutateCustomWorldTableResult | null;

  // Wave 9A：世界模拟 V2（暗流时钟）状态与缓存（project-scoped，接入 registerProjectReset）
  worldSimDashboard: WorldSimDashboardState | null;
  worldSimDashboardProjectPath: string | null;
  worldSimDashboardLoading: boolean;
  worldSimDashboardError: string | null;
  worldSimTickRunning: boolean;
  worldSimMutating: boolean;
  worldSimLastBlockedLogs: WorldSimAuditLog[];
  worldSimHasUnreadUpdates: boolean;

  /** 事件订阅已挂（App 引导期一次；桥缺失时保持 false 不重试报错）。 */
  worldEventsSubscribed: boolean;
  worldPanelVisible: boolean;

  // 导航 actions（纯本地零 IPC——只改内存 + 写 storage）
  goWorldOverview: () => void;
  goWorldSlice: (t: number) => void;
  goWorldSubject: (subjectId: string) => void;
  setWorldAsOf: (t: number | null) => void;
  setWorldPathFilter: (path: string | null) => void;
  toggleWorldAxis: (axis: WorldPatchAxis) => void;
  setWorldSegment: (segment: WorldSegment) => void;
  toggleWorldSubjectGroup: (type: string) => void;

  // Wave 7 M6 导航与状态动作
  setWorldActiveTab: (tab: WorldPanelTab) => void;
  selectCustomWorldTable: (tableId: string | null) => void;
  setCustomWorldTableAsOf: (atStoryTime: number | null) => void;
  clearCustomWorldTableDryRun: () => void;

  // Wave 9A：暗流时钟数据与动作
  loadWorldSimDashboard: (force?: boolean) => Promise<WorldSimDashboardState | null>;
  applyWorldSimDashboard: (dashboard: WorldSimDashboardState, projectPath?: string) => void;
  setAutonomyMode: (mode: WorldSimAutonomyMode) => Promise<WorldSimV2SetAutonomyModeResult>;
  applyStarterPack: (
    packId: string,
    autonomyMode?: WorldSimAutonomyMode,
  ) => Promise<WorldSimV2ApplyStarterPackResult>;
  runManualTick: (
    options?: Omit<WorldSimV2RunManualTickInput, 'projectPath'>,
  ) => Promise<WorldSimV2RunManualTickResult>;
  rollbackLastTick: (simTickId?: string) => Promise<WorldSimV2RollbackLastTickResult>;
  overrideUndercurrentItem: (
    input: Omit<WorldSimV2OverrideItemInput, 'projectPath'>,
  ) => Promise<WorldSimV2OverrideItemResult>;
  promoteActorToActive: (
    input: Omit<WorldSimV2PromoteCharacterInput, 'projectPath'>,
  ) => Promise<WorldSimV2PromoteCharacterResult>;
  clearWorldSimUnreadUpdates: () => void;

  // 数据 actions
  loadWorldDataForView: () => void;
  loadWorldOverview: (force?: boolean) => Promise<void>;
  loadWorldSliceDetail: (t: number, force?: boolean) => Promise<void>;
  loadWorldSubjectDetail: (subjectId: string, force?: boolean) => Promise<void>;
  loadWorldCustomTables: (force?: boolean) => Promise<void>;
  loadWorldCustomTableDetail: (
    tableId: string,
    atStoryTime?: number | null,
    force?: boolean,
  ) => Promise<void>;
  upsertWorldCustomTable: (
    schema: CustomWorldTableDef,
    rows?: CustomTableRow[],
  ) => Promise<CustomWorldTableDetail>;
  mutateWorldCustomTable: (
    input: Omit<WorldCustomTableMutateRequest, 'projectId'>,
  ) => Promise<MutateCustomWorldTableResult>;
  deleteWorldCustomTable: (tableId: string) => Promise<boolean>;
  hydrateWorldViewState: () => void;
  subscribeWorldEvents: () => void;
  handleWorldChanged: (event: WorldChangedEvent) => void;
  onWorldPanelVisibility: (visible: boolean) => void;
};

type Deps = WorldStateSlice & {
  currentProject: { projectId?: string; path: string } | null;
  activeSidebarPanel: SidebarPanel;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ownedByCurrent(cachedProjectId: string | null, projectId: string): boolean {
  return cachedProjectId === null || cachedProjectId === projectId;
}

export const createWorldStateSlice: StateCreator<Deps, [], [], WorldStateSlice> = (set, get) => {
  let projectEpoch = 0;
  let overviewReqSeq = 0;
  let overviewInFlight: { seq: number; projectId: string } | null = null;
  let sliceReqSeq = 0;
  let sliceInFlight: { seq: number; projectId: string; t: number } | null = null;
  let subjectReqSeq = 0;
  let subjectInFlight: { seq: number; projectId: string; subjectId: string } | null = null;
  let customListReqSeq = 0;
  let customListInFlight: { seq: number; projectId: string } | null = null;
  let customDetailReqSeq = 0;
  let customDetailInFlight: {
    seq: number;
    projectId: string;
    tableId: string;
    atStoryTime: number | null;
  } | null = null;
  let simDashReqSeq = 0;
  let simDashInFlight: { seq: number; projectPath: string } | null = null;
  let customTableUpsertSeq = 0,
    customTableMutateSeq = 0,
    customTableDeleteSeq = 0,
    customTableInFlight = 0;
  let autonomyModeSeq = 0,
    starterPackSeq = 0,
    manualTickSeq = 0,
    rollbackTickSeq = 0;
  let overrideItemSeq = 0,
    promoteActorSeq = 0,
    simMutatingInFlight = 0;
  const isTableScope = (epoch: number, projectId: string) =>
    epoch === projectEpoch && (get() as Deps).currentProject?.projectId === projectId;
  const isSimScope = (epoch: number, normalizedPath: string) => {
    if (epoch !== projectEpoch) return false;
    const curPath = (get() as Deps).currentProject?.path;
    return Boolean(curPath && normalizeProjectPathForCompare(curPath) === normalizedPath);
  };
  const releaseCustomTableBusy = (epoch: number, projectId: string) => {
    if (epoch !== projectEpoch) return;
    customTableInFlight = Math.max(0, customTableInFlight - 1);
    if (customTableInFlight === 0 && isTableScope(epoch, projectId))
      set({ worldCustomTableMutating: false });
  };
  const releaseSimMutatingBusy = (epoch: number, normalizedPath: string) => {
    if (epoch !== projectEpoch) return;
    simMutatingInFlight = Math.max(0, simMutatingInFlight - 1);
    if (simMutatingInFlight === 0 && isSimScope(epoch, normalizedPath))
      set({ worldSimMutating: false });
  };

  let burstEvents: WorldChangedEvent[] | null = null;
  let burstTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelBurst = () => {
    if (burstTimer !== null) {
      clearTimeout(burstTimer);
      burstTimer = null;
    }
    burstEvents = null;
  };

  const refreshCustomTablesIfActive = (force: boolean) => {
    const s = get();
    if (s.worldActiveTab !== 'tables') return;
    if (!window.closureDesktop?.world?.worldCustomTablesList) return;
    void get().loadWorldCustomTables(force);
    if (s.selectedCustomTableId !== null) {
      void get().loadWorldCustomTableDetail(
        s.selectedCustomTableId,
        s.worldCustomTableAsOfT,
        force,
      );
    }
  };

  const refreshUndercurrentIfAvailable = (force: boolean) => {
    if (!hasWorldSimV2Bridge()) return;
    const s = get();
    if (s.worldActiveTab === 'undercurrent' || force || s.worldSimDashboard === null) {
      void get().loadWorldSimDashboard(force);
    }
  };

  const fireBurst = () => {
    burstTimer = null;
    const events = burstEvents;
    burstEvents = null;
    if (events === null || events.length === 0) return;
    if ((get() as Deps).activeSidebarPanel !== 'world') return;
    const s = get();
    void get().loadWorldOverview(true);
    const viewT = s.worldView.viewT;
    const selectedSubjectId = s.worldView.selectedSubjectId;
    if (
      s.worldView.view === 'slice' &&
      viewT !== null &&
      events.some((e) => worldEventAffectsSlice(e, viewT))
    ) {
      void get().loadWorldSliceDetail(viewT, true);
    }
    if (
      s.worldView.view === 'subject' &&
      selectedSubjectId !== null &&
      events.some((e) => worldEventAffectsSubject(e, selectedSubjectId))
    ) {
      void get().loadWorldSubjectDetail(selectedSubjectId, true);
    }
    refreshCustomTablesIfActive(true);
    refreshUndercurrentIfAvailable(true);
  };

  const refreshForCurrentView = (force: boolean) => {
    void get().loadWorldOverview(force);
    const s = get();
    if (s.worldView.view === 'slice' && s.worldView.viewT !== null) {
      void get().loadWorldSliceDetail(s.worldView.viewT, force);
    }
    if (s.worldView.view === 'subject' && s.worldView.selectedSubjectId !== null) {
      void get().loadWorldSubjectDetail(s.worldView.selectedSubjectId, force);
    }
    refreshCustomTablesIfActive(force);
    refreshUndercurrentIfAvailable(force);
  };

  const applyView = (partial: Partial<WorldViewState>) => {
    const projectPath = (get() as Deps).currentProject?.path;
    set((s) => {
      const worldView = { ...s.worldView, ...partial };
      persistViewState(worldView, projectPath);
      return { worldView };
    });
  };

  registerProjectReset(() => {
    cancelBurst();
    projectEpoch += 1;
    overviewReqSeq += 1;
    overviewInFlight = null;
    sliceReqSeq += 1;
    sliceInFlight = null;
    subjectReqSeq += 1;
    subjectInFlight = null;
    customListReqSeq += 1;
    customListInFlight = null;
    customDetailReqSeq += 1;
    customDetailInFlight = null;
    simDashReqSeq += 1;
    simDashInFlight = null;
    customTableUpsertSeq += 1;
    customTableMutateSeq += 1;
    customTableDeleteSeq += 1;
    customTableInFlight = 0;
    autonomyModeSeq += 1;
    starterPackSeq += 1;
    manualTickSeq += 1;
    rollbackTickSeq += 1;
    overrideItemSeq += 1;
    promoteActorSeq += 1;
    simMutatingInFlight = 0;
    set({
      worldView: defaultViewState(),
      worldViewHydratedPath: null,
      worldOverview: null,
      worldOverviewProjectId: null,
      worldOverviewLoading: false,
      worldOverviewError: null,
      worldSliceDetail: null,
      worldSliceDetailT: null,
      worldSliceDetailProjectId: null,
      worldSliceDetailLoading: false,
      worldSliceDetailError: null,
      worldSubjectDetail: null,
      worldSubjectDetailSubjectId: null,
      worldSubjectDetailProjectId: null,
      worldSubjectDetailLoading: false,
      worldSubjectDetailError: null,
      worldActiveTab: 'state',
      worldCustomTables: [],
      worldCustomTablesRadar: null,
      worldCustomTablesProjectId: null,
      worldCustomTablesLoading: false,
      worldCustomTablesError: null,
      selectedCustomTableId: null,
      worldCustomTableDetail: null,
      worldCustomTableDetailTableId: null,
      worldCustomTableAsOfT: null,
      worldCustomTableDetailAsOfT: null,
      worldCustomTableDetailProjectId: null,
      worldCustomTableDetailLoading: false,
      worldCustomTableDetailError: null,
      worldCustomTableMutating: false,
      worldCustomTableDryRunResult: null,
      worldSimDashboard: null,
      worldSimDashboardProjectPath: null,
      worldSimDashboardLoading: false,
      worldSimDashboardError: null,
      worldSimTickRunning: false,
      worldSimMutating: false,
      worldSimLastBlockedLogs: [],
      worldSimHasUnreadUpdates: false,
    });
  });

  return {
    worldView: defaultViewState(),
    worldViewHydratedPath: null,

    worldOverview: null,
    worldOverviewProjectId: null,
    worldOverviewLoading: false,
    worldOverviewError: null,
    worldSliceDetail: null,
    worldSliceDetailT: null,
    worldSliceDetailProjectId: null,
    worldSliceDetailLoading: false,
    worldSliceDetailError: null,
    worldSubjectDetail: null,
    worldSubjectDetailSubjectId: null,
    worldSubjectDetailProjectId: null,
    worldSubjectDetailLoading: false,
    worldSubjectDetailError: null,

    worldActiveTab: 'state',
    worldCustomTables: [],
    worldCustomTablesRadar: null,
    worldCustomTablesProjectId: null,
    worldCustomTablesLoading: false,
    worldCustomTablesError: null,
    selectedCustomTableId: null,
    worldCustomTableDetail: null,
    worldCustomTableDetailTableId: null,
    worldCustomTableAsOfT: null,
    worldCustomTableDetailAsOfT: null,
    worldCustomTableDetailProjectId: null,
    worldCustomTableDetailLoading: false,
    worldCustomTableDetailError: null,
    worldCustomTableMutating: false,
    worldCustomTableDryRunResult: null,

    worldSimDashboard: null,
    worldSimDashboardProjectPath: null,
    worldSimDashboardLoading: false,
    worldSimDashboardError: null,
    worldSimTickRunning: false,
    worldSimMutating: false,
    worldSimLastBlockedLogs: [],
    worldSimHasUnreadUpdates: false,

    worldEventsSubscribed: false,
    worldPanelVisible: false,

    goWorldOverview: () => applyView({ view: 'overview' }),
    goWorldSlice: (t) => applyView({ view: 'slice', viewT: t, asOfT: null, pathFilter: null }),
    goWorldSubject: (subjectId) =>
      applyView({ view: 'subject', selectedSubjectId: subjectId, asOfT: null, pathFilter: null }),
    setWorldAsOf: (t) => applyView({ asOfT: t }),
    setWorldPathFilter: (path) => applyView({ pathFilter: path }),
    toggleWorldAxis: (axis) => {
      const cur = get().worldView.axisOn;
      applyView({ axisOn: { ...cur, [axis]: !cur[axis] } });
    },
    setWorldSegment: (segment) => applyView({ segment, view: 'overview' }),
    toggleWorldSubjectGroup: (type) => {
      const cur = get().worldView.collapsedSubjectTypes ?? [];
      const next = cur.includes(type)
        ? cur.filter((x) => x !== type)
        : [...cur, type].slice(-MAX_COLLAPSED_TYPES);
      applyView({ collapsedSubjectTypes: next });
    },

    setWorldActiveTab: (tab) => {
      set({
        worldActiveTab: tab,
        ...(tab === 'undercurrent' ? { worldSimHasUnreadUpdates: false } : {}),
      });
    },

    selectCustomWorldTable: (tableId) => {
      set({
        selectedCustomTableId: tableId,
        worldCustomTableAsOfT: null,
        worldCustomTableDryRunResult: null,
      });
    },

    setCustomWorldTableAsOf: (atStoryTime) => {
      const normalized =
        typeof atStoryTime === 'number' && Number.isInteger(atStoryTime) ? atStoryTime : null;
      set({
        worldCustomTableAsOfT: normalized,
        worldCustomTableDryRunResult: null,
      });
    },

    clearCustomWorldTableDryRun: () => {
      set({ worldCustomTableDryRunResult: null });
    },

    hydrateWorldViewState: () => {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return;
      if (get().worldViewHydratedPath === projectPath) return;
      const saved = coerceSavedViewState(
        storage.get<unknown>(viewStateStorageKey(projectPath), null),
      );
      set({
        worldViewHydratedPath: projectPath,
        worldView: saved ?? defaultViewState(),
      });
    },

    loadWorldDataForView: () => {
      get().hydrateWorldViewState();
      refreshForCurrentView(false);
    },

    async loadWorldOverview(force = false) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) return;
      const s = get();
      if (!force && s.worldOverview !== null && ownedByCurrent(s.worldOverviewProjectId, projectId))
        return;
      if (!force && overviewInFlight !== null && overviewInFlight.projectId === projectId) return;
      const seq = ++overviewReqSeq;
      overviewInFlight = { seq, projectId };
      set({ worldOverviewLoading: true, worldOverviewError: null });
      try {
        const overview = await fetchWorldOverview(projectId);
        if (seq !== overviewReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldOverview: overview,
          worldOverviewProjectId: projectId,
          worldOverviewLoading: false,
        });
      } catch (err) {
        if (seq !== overviewReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({ worldOverviewLoading: false, worldOverviewError: errorReason(err) });
      } finally {
        if (overviewInFlight?.seq === seq) overviewInFlight = null;
      }
    },

    async loadWorldSliceDetail(t, force = false) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) return;
      const s = get();
      if (
        !force &&
        s.worldSliceDetail !== null &&
        s.worldSliceDetailT === t &&
        ownedByCurrent(s.worldSliceDetailProjectId, projectId)
      )
        return;
      if (
        !force &&
        sliceInFlight !== null &&
        sliceInFlight.projectId === projectId &&
        sliceInFlight.t === t
      ) {
        return;
      }
      const seq = ++sliceReqSeq;
      sliceInFlight = { seq, projectId, t };
      set({ worldSliceDetailLoading: true, worldSliceDetailError: null });
      try {
        const detail = await fetchWorldSliceDetail(projectId, t);
        if (seq !== sliceReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldSliceDetail: detail,
          worldSliceDetailT: t,
          worldSliceDetailProjectId: projectId,
          worldSliceDetailLoading: false,
        });
      } catch (err) {
        if (seq !== sliceReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({ worldSliceDetailLoading: false, worldSliceDetailError: errorReason(err) });
      } finally {
        if (sliceInFlight?.seq === seq) sliceInFlight = null;
      }
    },

    async loadWorldSubjectDetail(subjectId, force = false) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) return;
      const s = get();
      if (
        !force &&
        s.worldSubjectDetail !== null &&
        ownedByCurrent(s.worldSubjectDetailProjectId, projectId) &&
        s.worldSubjectDetailSubjectId === subjectId
      )
        return;
      if (
        !force &&
        subjectInFlight !== null &&
        subjectInFlight.projectId === projectId &&
        subjectInFlight.subjectId === subjectId
      )
        return;
      const seq = ++subjectReqSeq;
      subjectInFlight = { seq, projectId, subjectId };
      set({ worldSubjectDetailLoading: true, worldSubjectDetailError: null });
      try {
        const detail = await fetchWorldSubjectDetail(projectId, subjectId);
        if (seq !== subjectReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldSubjectDetail: detail,
          worldSubjectDetailSubjectId: subjectId,
          worldSubjectDetailProjectId: projectId,
          worldSubjectDetailLoading: false,
        });
      } catch (err) {
        if (seq !== subjectReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({ worldSubjectDetailLoading: false, worldSubjectDetailError: errorReason(err) });
      } finally {
        if (subjectInFlight?.seq === seq) subjectInFlight = null;
      }
    },

    async loadWorldCustomTables(force = false) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) return;
      const s = get();
      if (
        !force &&
        s.worldCustomTablesProjectId === projectId &&
        s.worldCustomTablesRadar !== null
      ) {
        return;
      }
      if (!force && customListInFlight !== null && customListInFlight.projectId === projectId) {
        return;
      }
      const seq = ++customListReqSeq;
      customListInFlight = { seq, projectId };
      set({ worldCustomTablesLoading: true, worldCustomTablesError: null });
      try {
        const res = await fetchWorldCustomTablesList(projectId);
        if (seq !== customListReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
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
        if (seq !== customListReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldCustomTablesLoading: false,
          worldCustomTablesError: errorReason(err),
        });
      } finally {
        if (customListInFlight?.seq === seq) customListInFlight = null;
      }
    },

    async loadWorldCustomTableDetail(tableId, atStoryTime = null, force = false) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId || !tableId) return;
      const normalizedAsOf =
        typeof atStoryTime === 'number' && Number.isInteger(atStoryTime) ? atStoryTime : null;
      const s = get();
      if (
        !force &&
        s.worldCustomTableDetail !== null &&
        ownedByCurrent(s.worldCustomTableDetailProjectId, projectId) &&
        s.worldCustomTableDetailTableId === tableId &&
        s.worldCustomTableDetailAsOfT === normalizedAsOf
      ) {
        return;
      }
      if (
        !force &&
        customDetailInFlight !== null &&
        customDetailInFlight.projectId === projectId &&
        customDetailInFlight.tableId === tableId &&
        customDetailInFlight.atStoryTime === normalizedAsOf
      ) {
        return;
      }
      const seq = ++customDetailReqSeq;
      customDetailInFlight = { seq, projectId, tableId, atStoryTime: normalizedAsOf };
      set({ worldCustomTableDetailLoading: true, worldCustomTableDetailError: null });
      try {
        const detail = await fetchWorldCustomTableDetail(
          projectId,
          tableId,
          normalizedAsOf ?? undefined,
        );
        if (seq !== customDetailReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldCustomTableDetail: detail,
          worldCustomTableDetailTableId: tableId,
          worldCustomTableDetailAsOfT: normalizedAsOf,
          worldCustomTableDetailProjectId: projectId,
          worldCustomTableDetailLoading: false,
        });
      } catch (err) {
        if (seq !== customDetailReqSeq) return;
        if ((get() as Deps).currentProject?.projectId !== projectId) return;
        set({
          worldCustomTableDetailLoading: false,
          worldCustomTableDetailError: errorReason(err),
        });
      } finally {
        if (customDetailInFlight?.seq === seq) customDetailInFlight = null;
      }
    },

    async upsertWorldCustomTable(schema, rows) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) throw new Error('no active project');
      const capturedEpoch = projectEpoch,
        seq = ++customTableUpsertSeq;
      customTableInFlight += 1;
      set({ worldCustomTableMutating: true });
      try {
        const detail = await upsertWorldCustomTableApi({ projectId, schema, rows });
        if (isTableScope(capturedEpoch, projectId) && seq === customTableUpsertSeq) {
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
        releaseCustomTableBusy(capturedEpoch, projectId);
      }
    },

    async mutateWorldCustomTable(input) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) throw new Error('no active project');
      const capturedEpoch = projectEpoch,
        seq = ++customTableMutateSeq;
      customTableInFlight += 1;
      set({ worldCustomTableMutating: true });
      try {
        const result = await mutateWorldCustomTableApi({ ...input, projectId });
        if (isTableScope(capturedEpoch, projectId) && seq === customTableMutateSeq) {
          if (input.dryRun) {
            set({ worldCustomTableDryRunResult: result });
          } else if (result.committed) {
            set({ worldCustomTableDryRunResult: null });
            await Promise.all([
              get().loadWorldCustomTables(true),
              get().loadWorldCustomTableDetail(input.tableId, get().worldCustomTableAsOfT, true),
            ]);
          } else {
            set({ worldCustomTableDryRunResult: result });
          }
        }
        return result;
      } finally {
        releaseCustomTableBusy(capturedEpoch, projectId);
      }
    },

    async deleteWorldCustomTable(tableId) {
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId) throw new Error('no active project');
      const capturedEpoch = projectEpoch,
        seq = ++customTableDeleteSeq;
      customTableInFlight += 1;
      set({ worldCustomTableMutating: true });
      try {
        const res = await deleteWorldCustomTableApi(projectId, tableId);
        if (res.deleted && isTableScope(capturedEpoch, projectId) && seq === customTableDeleteSeq) {
          const remaining = get().worldCustomTables.filter((t) => t.tableId !== tableId);
          const nextSelected =
            get().selectedCustomTableId === tableId
              ? (remaining[0]?.tableId ?? null)
              : get().selectedCustomTableId;
          set({
            worldCustomTables: remaining,
            selectedCustomTableId: nextSelected,
            worldCustomTableDetail:
              get().worldCustomTableDetailTableId === tableId ? null : get().worldCustomTableDetail,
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
        releaseCustomTableBusy(capturedEpoch, projectId);
      }
    },

    clearWorldSimUnreadUpdates: () => {
      if (get().worldSimHasUnreadUpdates) {
        set({ worldSimHasUnreadUpdates: false });
      }
    },

    applyWorldSimDashboard: (dashboard, projectPathOverride) => {
      const activePath = (get() as Deps).currentProject?.path;
      const targetPath = projectPathOverride ?? activePath ?? null;
      if (
        activePath &&
        targetPath &&
        normalizeProjectPathForCompare(activePath) !== normalizeProjectPathForCompare(targetPath)
      ) {
        return;
      }
      set((s) => ({
        worldSimDashboard: dashboard,
        worldSimDashboardProjectPath: targetPath,
        worldSimDashboardError: null,
        worldSimHasUnreadUpdates: s.worldActiveTab === 'undercurrent' ? false : true,
      }));
    },

    async loadWorldSimDashboard(force = false) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return null;
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const s = get();
      if (
        !force &&
        s.worldSimDashboard !== null &&
        s.worldSimDashboardProjectPath !== null &&
        normalizeProjectPathForCompare(s.worldSimDashboardProjectPath) === normalizedPath
      ) {
        return s.worldSimDashboard;
      }
      if (
        !force &&
        simDashInFlight !== null &&
        normalizeProjectPathForCompare(simDashInFlight.projectPath) === normalizedPath
      ) {
        return s.worldSimDashboard;
      }
      const seq = ++simDashReqSeq;
      simDashInFlight = { seq, projectPath };
      set({ worldSimDashboardLoading: true, worldSimDashboardError: null });
      try {
        const res = await fetchWorldSimDashboardState({ projectPath });
        if (seq !== simDashReqSeq) return null;
        const curPath = (get() as Deps).currentProject?.path;
        if (!curPath || normalizeProjectPathForCompare(curPath) !== normalizedPath) return null;
        if (res.ok && res.state) {
          set({
            worldSimDashboard: res.state,
            worldSimDashboardProjectPath: projectPath,
            worldSimDashboardLoading: false,
            worldSimDashboardError: null,
          });
          return res.state;
        }
        set({
          worldSimDashboardLoading: false,
          worldSimDashboardError: res.error ?? 'failed to load world simulation dashboard',
        });
        return null;
      } catch (err) {
        if (seq !== simDashReqSeq) return null;
        const curPath = (get() as Deps).currentProject?.path;
        if (!curPath || normalizeProjectPathForCompare(curPath) !== normalizedPath) return null;
        set({
          worldSimDashboardLoading: false,
          worldSimDashboardError: errorReason(err),
        });
        return null;
      } finally {
        if (simDashInFlight?.seq === seq) simDashInFlight = null;
      }
    },

    async setAutonomyMode(mode) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++autonomyModeSeq;
      simMutatingInFlight += 1;
      set({ worldSimMutating: true, worldSimDashboardError: null });
      try {
        const res = await setWorldSimAutonomyModeApi({ projectPath, mode });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== autonomyModeSeq) return res;
        if (res.ok) {
          const prev = get().worldSimDashboard;
          if (prev) {
            set({
              worldSimDashboard: {
                ...prev,
                configuredAutonomyMode: res.configuredMode ?? mode,
                effectiveAutonomyMode: res.effectiveMode ?? mode,
                isLegacySilentFallback: false,
              },
            });
          }
          void get().loadWorldSimDashboard(true);
        } else {
          set({ worldSimDashboardError: res.error ?? null });
        }
        return res;
      } finally {
        releaseSimMutatingBusy(capturedEpoch, normalizedPath);
      }
    },

    async applyStarterPack(packId, autonomyMode) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++starterPackSeq;
      simMutatingInFlight += 1;
      set({ worldSimMutating: true, worldSimDashboardError: null });
      try {
        const res = await applyWorldSimStarterPackApi({
          projectPath,
          packId,
          ...(autonomyMode ? { autonomyMode } : {}),
        });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== starterPackSeq) return res;
        if (res.ok) {
          if (res.dashboard) {
            set({
              worldSimDashboard: res.dashboard,
              worldSimDashboardProjectPath: projectPath,
              worldSimDashboardError: null,
            });
          } else {
            await get().loadWorldSimDashboard(true);
          }
        } else {
          set({ worldSimDashboardError: res.error ?? null });
        }
        return res;
      } finally {
        releaseSimMutatingBusy(capturedEpoch, normalizedPath);
      }
    },

    async runManualTick(options) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      if (get().worldSimTickRunning) return { ok: false, error: 'simulation tick already running' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++manualTickSeq;
      set({ worldSimTickRunning: true, worldSimDashboardError: null });
      try {
        const res = await runWorldSimManualTickApi({ projectPath, ...(options ?? {}) });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== manualTickSeq) return res;
        if (res.ok) {
          set((s) => ({
            ...(res.dashboard
              ? { worldSimDashboard: res.dashboard, worldSimDashboardProjectPath: projectPath }
              : {}),
            worldSimLastBlockedLogs: res.blockedAuditLogs ?? [],
            worldSimHasUnreadUpdates: s.worldActiveTab === 'undercurrent' ? false : true,
          }));
          if (!res.dashboard) {
            await get().loadWorldSimDashboard(true);
            if (!isSimScope(capturedEpoch, normalizedPath) || seq !== manualTickSeq) return res;
          }
          if (typeof window.closureDesktop?.world?.worldCustomTablesList === 'function') {
            void get().loadWorldCustomTables(true);
          }
        } else {
          set({
            worldSimLastBlockedLogs: res.blockedAuditLogs ?? [],
            worldSimDashboardError: res.error ?? null,
          });
        }
        return res;
      } finally {
        if (isSimScope(capturedEpoch, normalizedPath) && seq === manualTickSeq)
          set({ worldSimTickRunning: false });
      }
    },

    async rollbackLastTick(simTickId) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++rollbackTickSeq;
      simMutatingInFlight += 1;
      set({ worldSimMutating: true, worldSimDashboardError: null });
      try {
        const res = await rollbackWorldSimLastTickApi({
          projectPath,
          ...(simTickId ? { simTickId } : {}),
        });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== rollbackTickSeq) return res;
        if (res.ok) {
          set({
            ...(res.dashboard
              ? { worldSimDashboard: res.dashboard, worldSimDashboardProjectPath: projectPath }
              : {}),
            worldSimLastBlockedLogs: [],
          });
          if (!res.dashboard) {
            await get().loadWorldSimDashboard(true);
            if (!isSimScope(capturedEpoch, normalizedPath) || seq !== rollbackTickSeq) return res;
          }
          if (typeof window.closureDesktop?.world?.worldCustomTablesList === 'function') {
            void get().loadWorldCustomTables(true);
          }
        } else {
          set({ worldSimDashboardError: res.error ?? null });
        }
        return res;
      } finally {
        releaseSimMutatingBusy(capturedEpoch, normalizedPath);
      }
    },

    async overrideUndercurrentItem(input) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++overrideItemSeq;
      simMutatingInFlight += 1;
      set({ worldSimMutating: true, worldSimDashboardError: null });
      try {
        const res = await overrideWorldSimItemApi({ ...input, projectPath });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== overrideItemSeq) return res;
        if (res.ok) {
          if (res.dashboard) {
            set({ worldSimDashboard: res.dashboard, worldSimDashboardProjectPath: projectPath });
          } else {
            await get().loadWorldSimDashboard(true);
          }
        } else {
          set({ worldSimDashboardError: res.error ?? null });
        }
        return res;
      } finally {
        releaseSimMutatingBusy(capturedEpoch, normalizedPath);
      }
    },

    async promoteActorToActive(input) {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return { ok: false, error: 'no active project' };
      const normalizedPath = normalizeProjectPathForCompare(projectPath);
      const capturedEpoch = projectEpoch,
        seq = ++promoteActorSeq;
      simMutatingInFlight += 1;
      set({ worldSimMutating: true, worldSimDashboardError: null });
      try {
        const res = await promoteWorldSimActorApi({ ...input, projectPath });
        if (!isSimScope(capturedEpoch, normalizedPath) || seq !== promoteActorSeq) return res;
        if (res.ok) {
          await get().loadWorldSimDashboard(true);
        } else if (!res.blockedByLock) {
          set({ worldSimDashboardError: res.error ?? null });
        }
        return res;
      } finally {
        releaseSimMutatingBusy(capturedEpoch, normalizedPath);
      }
    },

    subscribeWorldEvents: () => {
      if (get().worldEventsSubscribed) return;
      const bridge = window.closureDesktop;
      if (!bridge?.world?.onWorldChanged) return;
      try {
        bridge.world.onWorldChanged((event) => {
          get().handleWorldChanged(event);
        });
        set({ worldEventsSubscribed: true });
      } catch {
        // 吞错不炸 App 引导 effect（与桥缺面同策略：读侧手动刷新兜底；下次调用可重试）。
      }
    },

    handleWorldChanged: (event) => {
      if ((get() as Deps).activeSidebarPanel !== 'world') return;
      const projectId = (get() as Deps).currentProject?.projectId;
      if (!projectId || event.projectId !== projectId) return;
      if (event.kind === 'backfill' || event.kind === 'reset') {
        cancelBurst();
        refreshForCurrentView(true);
        return;
      }
      (burstEvents ??= []).push(event);
      if (burstTimer === null) {
        burstTimer = setTimeout(fireBurst, WORLD_EVENT_DEBOUNCE_MS);
      }
    },

    onWorldPanelVisibility: (visible) => {
      if (visible === get().worldPanelVisible) return;
      set({ worldPanelVisible: visible });
      if (!visible) return;
      get().hydrateWorldViewState();
      refreshForCurrentView(true);
    },
  };
};
