/**
 * 「大纲」页视图态 slice（W11c design §16.6 + Wave 8A Batch 8A.3 Plot V3 沙盘升级）。
 *
 * 持有页面交互态：
 * - 选中阶段 id、详情栏开合、三个草稿块展开态、视图模式（默认 `'sandbox'` 中观沙盘 / `'grid'` 全书分卷鸟瞰）
 * - 右侧单层 `DetailPane` 战术检视目标 `inspectorTarget`（默认 `null`，收起不占屏）
 * - 跨页跳转通道 `outlineJumpTarget`（从结构页/情绪蓄水池/伏笔雷达一键定位到卷/故事单元/单章）
 *
 * 阶段数据本身仍在 creativeFieldsSlice.creativeFields.outline（本 slice 不缓存业务数据、不拉 IPC）。
 *
 * 持久化（mirror settingSlice / worldStateSlice）：按归一化项目路径键控写 localStorage
 * （切项目不复活他项目的视图态）；水合 fail-soft——storage 读回经元素级形态守卫，畸形 /
 * 旧版快照逐字段回落默认。项目切换 registerProjectReset 清空全部内存态与跳转目标。
 */
import type { StateCreator } from 'zustand';
import { registerProjectReset } from './resetRegistry';
import { storage } from './storage';
import { normalizeProjectPathForCompare } from './projectRunBusy';

/** 「草稿」分区的三个可折叠块。 */
export const OUTLINE_DRAFT_KEYS = ['characters', 'arc', 'pacing'] as const;
export type OutlineDraftKey = (typeof OUTLINE_DRAFT_KEYS)[number];

/** Wave 8A V3：大纲页主视图模式（默认直入当前卷中观沙盘；一键切换全书分卷鸟瞰）。 */
export type OutlineViewMode = 'sandbox' | 'grid';

/** Wave 8A V3：跨页定位大纲目标（结构页 / 蓄水池 / 伏笔雷达 → 大纲卷/单元/单章）。 */
export type OutlineJumpTarget =
  | { section: 'phase'; phaseId: string }
  | { section: 'storyUnit'; phaseId?: string; unitId: string }
  | { section: 'episode'; phaseId?: string; episodeId?: string; episodeIndex?: number };

/** Wave 8A V3：右侧单层 DetailPane 战术检视器目标（默认 null 不占屏）。 */
export type OutlineInspectorTarget =
  | { kind: 'phase'; phaseId: string }
  | { kind: 'storyUnit'; phaseId: string; unitId: string }
  | { kind: 'episode'; phaseId: string; episodeId: string }
  | null;

export type OutlineViewState = {
  /** 作者显式选中的阶段 id；null = 未选（页面按「最近改动的阶段 → 第一阶段」给软选中）。 */
  selectedPhaseId: string | null;
  /** 阶段详情栏是否打开（关闭只收栏，选中保留）。 */
  detailOpen: boolean;
  draftsOpen: Record<OutlineDraftKey, boolean>;
  /** 视图模式持久化快照（默认 'sandbox'）。 */
  viewMode: OutlineViewMode;
};

const DEFAULT_DRAFTS_OPEN: Record<OutlineDraftKey, boolean> = {
  characters: false,
  arc: false,
  pacing: false,
};

const DEFAULT_VIEW_STATE: OutlineViewState = {
  selectedPhaseId: null,
  detailOpen: false,
  draftsOpen: { ...DEFAULT_DRAFTS_OPEN },
  viewMode: 'sandbox',
};

function createDefaultViewState(): OutlineViewState {
  return {
    selectedPhaseId: null,
    detailOpen: false,
    draftsOpen: { ...DEFAULT_DRAFTS_OPEN },
    viewMode: 'sandbox',
  };
}

const VIEW_STATE_KEY_PREFIX = 'outline_view_state:';

function viewStateStorageKey(projectPath: string): string {
  return VIEW_STATE_KEY_PREFIX + normalizeProjectPathForCompare(projectPath);
}

function persistViewState(state: OutlineViewState, projectPath: string | null | undefined): void {
  if (!projectPath) return;
  storage.set(viewStateStorageKey(projectPath), state);
}

function normalizeViewMode(raw: unknown): OutlineViewMode {
  return raw === 'grid' || raw === 'sandbox' ? raw : 'sandbox';
}

/** storage 读回形态守卫（fail-soft）：逐字段校验，缺失 / 类型错回落默认，未知键丢弃。 */
export function coerceSavedOutlineViewState(raw: unknown): OutlineViewState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const selectedPhaseId =
    typeof r.selectedPhaseId === 'string' && r.selectedPhaseId.length > 0
      ? r.selectedPhaseId
      : null;
  const draftsRaw =
    r.draftsOpen && typeof r.draftsOpen === 'object' && !Array.isArray(r.draftsOpen)
      ? (r.draftsOpen as Record<string, unknown>)
      : {};
  const draftsOpen = { ...DEFAULT_DRAFTS_OPEN };
  for (const key of OUTLINE_DRAFT_KEYS) draftsOpen[key] = draftsRaw[key] === true;
  return {
    selectedPhaseId,
    // 没有选中就没有可打开的详情栏。
    detailOpen: selectedPhaseId !== null && r.detailOpen === true,
    draftsOpen,
    viewMode: normalizeViewMode(r.viewMode),
  };
}

export type OutlineViewSlice = {
  outlineView: OutlineViewState;
  /** 视图态已为哪个项目路径水合过（防重复读 storage；项目切换 reset 清空）。 */
  outlineViewHydratedPath: string | null;
  /** Wave 8A V3：主视图模式（默认 'sandbox'，与 outlineView.viewMode 同步并按项目 fail-soft 持久化）。 */
  viewMode: OutlineViewMode;
  /** Wave 8A V3：右侧单层 DetailPane 战术检视对象（默认 null，收起不占屏）。 */
  inspectorTarget: OutlineInspectorTarget;
  /** Wave 8A V3：跨页定位通道（随 registerProjectReset 清空）。 */
  outlineJumpTarget: OutlineJumpTarget | null;

  /** 选中阶段；`open` 给出时同时设定详情栏开合（缺省保持）。id 为 null = 取消选中并收栏。 */
  selectOutlinePhase: (id: string | null, opts?: { open?: boolean }) => void;
  setOutlineDetailOpen: (open: boolean) => void;
  setOutlineDraftOpen: (key: OutlineDraftKey, open: boolean) => void;
  setOutlineViewMode: (mode: OutlineViewMode) => void;
  setOutlineInspectorTarget: (target: OutlineInspectorTarget) => void;
  setOutlineJumpTarget: (target: OutlineJumpTarget | null) => void;
  clearOutlineJumpTarget: () => void;
  /** 从 storage 水合当前项目的视图态（每项目一次幂等；无快照落默认值）。 */
  hydrateOutlineViewState: () => void;
};

type Deps = OutlineViewSlice & {
  currentProject: { path: string } | null;
};

export const createOutlineViewSlice: StateCreator<Deps, [], [], OutlineViewSlice> = (set, get) => {
  /**
   * 交互 action 公共落点：改视图态 + 同步持久化。未水合时（外部跳转先于页面挂载，例如
   * 审阅面板「到大纲面板查看」）先读回本项目 storage 基线再叠加，避免默认态覆盖已存快照。
   */
  const applyView = (
    patch: (prev: OutlineViewState) => OutlineViewState,
    extra?: Partial<Pick<OutlineViewSlice, 'inspectorTarget'>>,
  ) => {
    const projectPath = (get() as Deps).currentProject?.path;
    const hydrated =
      typeof projectPath === 'string' && get().outlineViewHydratedPath === projectPath;
    const rawCurrent = get().outlineView;
    const base: OutlineViewState = hydrated
      ? {
          ...rawCurrent,
          viewMode: normalizeViewMode(rawCurrent.viewMode ?? get().viewMode),
        }
      : ((projectPath
          ? coerceSavedOutlineViewState(
              storage.get<unknown>(viewStateStorageKey(projectPath), null),
            )
          : null) ?? createDefaultViewState());
    const outlineView = patch(base);
    persistViewState(outlineView, projectPath);
    set({
      outlineView,
      viewMode: outlineView.viewMode,
      ...(extra ?? {}),
      ...(projectPath && !hydrated ? { outlineViewHydratedPath: projectPath } : {}),
    });
  };

  // 项目隔离：选中阶段 / 草稿展开 / 视图模式 / 战术检视器 / 跳转目标均为 project-scoped，
  // 切项目归位默认；storage 按项目键控，他项目只读自己的键。
  registerProjectReset(() => {
    set({
      outlineView: createDefaultViewState(),
      outlineViewHydratedPath: null,
      viewMode: 'sandbox',
      inspectorTarget: null,
      outlineJumpTarget: null,
    });
  });

  return {
    outlineView: { ...DEFAULT_VIEW_STATE, draftsOpen: { ...DEFAULT_DRAFTS_OPEN } },
    outlineViewHydratedPath: null,
    viewMode: 'sandbox',
    inspectorTarget: null,
    outlineJumpTarget: null,

    selectOutlinePhase: (id, opts) => {
      const prevInspector = get().inspectorTarget;
      let nextInspector: OutlineInspectorTarget;
      if (id === null) {
        nextInspector = null;
      } else if (opts?.open === true) {
        nextInspector = { kind: 'phase', phaseId: id };
      } else if (opts?.open === false) {
        nextInspector = null;
      } else if (prevInspector?.kind === 'phase') {
        nextInspector = { kind: 'phase', phaseId: id };
      } else if (prevInspector && prevInspector.phaseId !== id) {
        nextInspector = null;
      } else {
        nextInspector = prevInspector;
      }

      applyView(
        (prev) => ({
          ...prev,
          selectedPhaseId: id,
          detailOpen: id === null ? false : (opts?.open ?? prev.detailOpen),
        }),
        { inspectorTarget: nextInspector },
      );
    },

    setOutlineDetailOpen: (open) => {
      const prevInspector = get().inspectorTarget;
      applyView((prev) => {
        const nextOpen = prev.selectedPhaseId === null ? false : open;
        return {
          ...prev,
          detailOpen: nextOpen,
        };
      });
      const updated = get().outlineView;
      if (!open || updated.selectedPhaseId === null) {
        set({ inspectorTarget: null });
      } else if (prevInspector === null) {
        set({ inspectorTarget: { kind: 'phase', phaseId: updated.selectedPhaseId } });
      }
    },

    setOutlineDraftOpen: (key, open) =>
      applyView((prev) => ({
        ...prev,
        draftsOpen: { ...prev.draftsOpen, [key]: open },
      })),

    setOutlineViewMode: (mode) => {
      const nextMode = normalizeViewMode(mode);
      applyView((prev) => ({
        ...prev,
        viewMode: nextMode,
      }));
    },

    setOutlineInspectorTarget: (target) => {
      if (target === null) {
        applyView(
          (prev) => ({
            ...prev,
            detailOpen: false,
          }),
          { inspectorTarget: null },
        );
        return;
      }
      applyView(
        (prev) => ({
          ...prev,
          selectedPhaseId: target.phaseId,
          detailOpen: target.kind === 'phase',
        }),
        { inspectorTarget: target },
      );
    },

    setOutlineJumpTarget: (target) => set({ outlineJumpTarget: target }),

    clearOutlineJumpTarget: () =>
      set((s) => (s.outlineJumpTarget === null ? s : { outlineJumpTarget: null })),

    hydrateOutlineViewState: () => {
      const projectPath = (get() as Deps).currentProject?.path;
      if (!projectPath) return;
      if (get().outlineViewHydratedPath === projectPath) return;
      const saved = coerceSavedOutlineViewState(
        storage.get<unknown>(viewStateStorageKey(projectPath), null),
      );
      const nextView = saved ?? createDefaultViewState();
      set({
        outlineViewHydratedPath: projectPath,
        outlineView: nextView,
        viewMode: nextView.viewMode,
        inspectorTarget:
          nextView.detailOpen && nextView.selectedPhaseId
            ? { kind: 'phase', phaseId: nextView.selectedPhaseId }
            : null,
      });
    },
  };
};
