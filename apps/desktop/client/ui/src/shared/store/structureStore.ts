import { create } from 'zustand';
import { registerDomainStoreReset } from './resetRegistry';
import type { SceneGraphIssue, ScenePlanChangeInput } from '@closure/shared-contracts';

export type StructureDrillLevel = 'overview' | 'line' | 'scene';
export type StructureLineGroupingMode = 'topology' | 'five-families';
export type StructureActiveTab = 'stream' | 'flow' | 'time' | 'promises';
export type StreamViewMode = 'tracks' | 'ribbon';

export type StreamFilterState = {
  query: string;
  characterId: string;
  locationId: string;
  promiseId: string;
  obsession: string;
  infoGap: string;
  hiddenLineIds: string[];
};

export const DEFAULT_STREAM_FILTERS: StreamFilterState = {
  query: '',
  characterId: '',
  locationId: '',
  promiseId: '',
  obsession: '',
  infoGap: '',
  hiddenLineIds: [],
};

export type StructureBandToggles = {
  storyUnits: boolean;
  reservoir: boolean;
  foreshadowRadar: boolean;
  supplyEdges: boolean;
};

export type StructureChapterFocusTarget = {
  phaseId?: string;
  unitId?: string;
  chapterFrom: number;
  chapterTo: number;
  episodeId?: string;
  lineIds?: string[];
  label?: string;
};

export const DEFAULT_BAND_TOGGLES = {
  storyUnits: false,
  reservoir: false,
  foreshadowRadar: false,
  supplyEdges: false,
} as const satisfies StructureBandToggles;

export type StructureOverlayToggles = {
  validation: boolean;
  displacement: boolean;
  visibility: boolean;
  emotion: boolean;
  pacing: boolean;
};

export type SceneTimePlanEditorRetention = {
  projectPath: string;
  epoch: number;
  value: unknown;
};

const DEFAULT_OVERLAY_TOGGLES = {
  validation: false,
  displacement: true,
  visibility: true,
  emotion: false,
  pacing: false,
} as const satisfies StructureOverlayToggles;

export const CANVAS_ZOOM_MIN = 0.05;
export const CANVAS_ZOOM_MAX = 1.5;
export const CANVAS_ZOOM_DEFAULT = 1;
export const CANVAS_ZOOM_STEP = 0.1;
const WHEEL_ZOOM_SENSITIVITY = 0.002;

export function clampCanvasZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return CANVAS_ZOOM_DEFAULT;
  return Math.min(CANVAS_ZOOM_MAX, Math.max(CANVAS_ZOOM_MIN, zoom));
}

export function stepCanvasZoom(current: number, direction: 1 | -1): number {
  const stepped = Math.round((clampCanvasZoom(current) + direction * CANVAS_ZOOM_STEP) * 100) / 100;
  return clampCanvasZoom(stepped);
}

export function zoomFromWheel(current: number, deltaY: number): number {
  if (!Number.isFinite(deltaY)) return clampCanvasZoom(current);
  const next = clampCanvasZoom(current) * Math.exp(-deltaY * WHEEL_ZOOM_SENSITIVITY);
  return Number.isFinite(next) ? clampCanvasZoom(next) : CANVAS_ZOOM_MAX;
}

export function fitCanvasZoom(
  currentZoom: number,
  viewportWidth: number,
  contentScreenWidth: number,
): number {
  if (!(viewportWidth > 0) || !(contentScreenWidth > 0)) return clampCanvasZoom(currentZoom);
  return clampCanvasZoom((viewportWidth / contentScreenWidth) * clampCanvasZoom(currentZoom));
}

export type StructureZone = 'causal' | 'workbench';
export type StructureZonesCollapsed = Record<StructureZone, boolean>;
const DEFAULT_ZONES_COLLAPSED = {
  causal: false,
  workbench: false,
} as const satisfies StructureZonesCollapsed;

export type StructureState = {
  activeTab: StructureActiveTab;
  streamViewMode: StreamViewMode;
  macroReviewOpen: boolean;
  pendingTrayOpen: boolean;
  streamFilters: StreamFilterState;
  collapsedUnitIds: string[];
  setActiveTab: (tab: StructureActiveTab) => void;
  setStreamViewMode: (mode: StreamViewMode) => void;
  setMacroReviewOpen: (open: boolean) => void;
  setPendingTrayOpen: (open: boolean) => void;
  setStreamFilters: (patch: Partial<StreamFilterState>) => void;
  resetStreamFilters: () => void;
  toggleStreamLineHidden: (lineId: string) => void;
  toggleUnitCollapsed: (unitId: string) => void;
  setCollapsedUnitIds: (ids: string[]) => void;

  // Backward-compatible state consumed by OutlineEditor, tourStore, and scene time editors.
  structureOrder: 'chapter' | 'story';
  lastAuthorTimeEdit: ScenePlanChangeInput['change'] | null;
  sceneTimePlanEditorDrafts: Record<string, SceneTimePlanEditorRetention>;
  setStructureOrder: (order: 'chapter' | 'story') => void;
  setLastAuthorTimeEdit: (change: ScenePlanChangeInput['change'] | null) => void;
  setSceneTimePlanEditorDraft: (
    key: string,
    projectPath: string,
    epoch: number,
    value: unknown,
  ) => void;
  clearSceneTimePlanEditorDraft: (key: string) => void;
  selectedNodeId: string | null;
  focusedLineId: string | null;
  drillLevel: StructureDrillLevel;
  overlayToggles: StructureOverlayToggles;
  focusIssueTargets: SceneGraphIssue['targets'] | null;
  highlightNodeIds: string[];
  editingLineId: string | null;
  drawerTitleFocus: boolean;
  canvasZoom: number;
  structureZonesCollapsed: StructureZonesCollapsed;
  lineGroupingMode: StructureLineGroupingMode;
  bandToggles: StructureBandToggles;
  structureChapterFocus: StructureChapterFocusTarget | null;

  setSelectedNodeId: (id: string | null) => void;
  setFocusedLineId: (id: string | null) => void;
  setDrillLevel: (level: StructureDrillLevel) => void;
  toggleOverlay: (key: keyof StructureOverlayToggles) => void;
  setOverlayToggles: (toggles: Partial<StructureOverlayToggles>) => void;
  setFocusIssueTargets: (targets: SceneGraphIssue['targets'] | null) => void;
  setHighlightNodeIds: (ids: string[]) => void;
  setEditingLineId: (id: string | null) => void;
  setDrawerTitleFocus: (focus: boolean) => void;
  setCanvasZoom: (zoom: number) => void;
  resetCanvasZoom: () => void;
  setStructureZoneCollapsed: (zone: StructureZone, collapsed: boolean) => void;
  toggleStructureZone: (zone: StructureZone) => void;
  setLineGroupingMode: (mode: StructureLineGroupingMode) => void;
  toggleBand: (key: keyof StructureBandToggles) => void;
  setBandToggles: (patch: Partial<StructureBandToggles>) => void;
  setStructureChapterFocus: (target: StructureChapterFocusTarget | null) => void;
  clearStructureChapterFocus: () => void;
};

export const useStructureStore = create<StructureState>()((set) => ({
  activeTab: 'stream',
  streamViewMode: 'tracks',
  macroReviewOpen: false,
  pendingTrayOpen: false,
  streamFilters: { ...DEFAULT_STREAM_FILTERS, hiddenLineIds: [] },
  collapsedUnitIds: [],
  setActiveTab: (activeTab) =>
    set((s) => ({
      activeTab,
      structureOrder:
        activeTab === 'time' ? 'story' : activeTab === 'stream' ? 'chapter' : s.structureOrder,
    })),
  setStreamViewMode: (streamViewMode) => set({ streamViewMode }),
  setMacroReviewOpen: (macroReviewOpen) => set({ macroReviewOpen }),
  setPendingTrayOpen: (pendingTrayOpen) => set({ pendingTrayOpen }),
  setStreamFilters: (patch) =>
    set((s) => ({
      streamFilters: {
        ...s.streamFilters,
        ...patch,
      },
    })),
  resetStreamFilters: () =>
    set({ streamFilters: { ...DEFAULT_STREAM_FILTERS, hiddenLineIds: [] } }),
  toggleStreamLineHidden: (lineId) =>
    set((s) => {
      const exists = s.streamFilters.hiddenLineIds.includes(lineId);
      const hiddenLineIds = exists
        ? s.streamFilters.hiddenLineIds.filter((id) => id !== lineId)
        : [...s.streamFilters.hiddenLineIds, lineId];
      return { streamFilters: { ...s.streamFilters, hiddenLineIds } };
    }),
  toggleUnitCollapsed: (unitId) =>
    set((s) => ({
      collapsedUnitIds: s.collapsedUnitIds.includes(unitId)
        ? s.collapsedUnitIds.filter((id) => id !== unitId)
        : [...s.collapsedUnitIds, unitId],
    })),
  setCollapsedUnitIds: (collapsedUnitIds) => set({ collapsedUnitIds }),

  structureOrder: 'chapter',
  lastAuthorTimeEdit: null,
  sceneTimePlanEditorDrafts: {},
  setStructureOrder: (order) =>
    set((s) => ({
      structureOrder: order,
      activeTab: order === 'story' ? 'time' : s.activeTab === 'time' ? 'stream' : s.activeTab,
    })),
  setLastAuthorTimeEdit: (change) => set({ lastAuthorTimeEdit: change }),
  setSceneTimePlanEditorDraft: (key, projectPath, epoch, value) =>
    set((state) => ({
      sceneTimePlanEditorDrafts: {
        ...Object.fromEntries(
          Object.entries(state.sceneTimePlanEditorDrafts).filter(
            ([, draft]) => draft.projectPath === projectPath && draft.epoch === epoch,
          ),
        ),
        [key]: { projectPath, epoch, value },
      },
    })),
  clearSceneTimePlanEditorDraft: (key) =>
    set((state) => {
      if (!(key in state.sceneTimePlanEditorDrafts)) return state;
      const sceneTimePlanEditorDrafts = { ...state.sceneTimePlanEditorDrafts };
      delete sceneTimePlanEditorDrafts[key];
      return { sceneTimePlanEditorDrafts };
    }),
  selectedNodeId: null,
  focusedLineId: null,
  drillLevel: 'overview',
  overlayToggles: { ...DEFAULT_OVERLAY_TOGGLES },
  focusIssueTargets: null,
  highlightNodeIds: [],
  editingLineId: null,
  drawerTitleFocus: false,
  canvasZoom: CANVAS_ZOOM_DEFAULT,
  structureZonesCollapsed: { ...DEFAULT_ZONES_COLLAPSED },
  lineGroupingMode: 'topology',
  bandToggles: { ...DEFAULT_BAND_TOGGLES },
  structureChapterFocus: null,

  setSelectedNodeId: (id) => set({ selectedNodeId: id }),
  setFocusedLineId: (id) => set({ focusedLineId: id }),
  setDrillLevel: (level) => set({ drillLevel: level }),
  toggleOverlay: (key) =>
    set((s) => ({
      overlayToggles: { ...s.overlayToggles, [key]: !s.overlayToggles[key] },
    })),
  setOverlayToggles: (toggles) =>
    set((s) => ({
      overlayToggles: { ...s.overlayToggles, ...toggles },
    })),
  setFocusIssueTargets: (targets) => set({ focusIssueTargets: targets }),
  setHighlightNodeIds: (ids) => set({ highlightNodeIds: ids }),
  setEditingLineId: (id) => set({ editingLineId: id }),
  setDrawerTitleFocus: (focus) => set({ drawerTitleFocus: focus }),
  setCanvasZoom: (zoom) => set({ canvasZoom: clampCanvasZoom(zoom) }),
  resetCanvasZoom: () => set({ canvasZoom: CANVAS_ZOOM_DEFAULT }),
  setStructureZoneCollapsed: (zone, collapsed) =>
    set((s) =>
      s.structureZonesCollapsed[zone] === collapsed
        ? s
        : { structureZonesCollapsed: { ...s.structureZonesCollapsed, [zone]: collapsed } },
    ),
  toggleStructureZone: (zone) =>
    set((s) => ({
      structureZonesCollapsed: {
        ...s.structureZonesCollapsed,
        [zone]: !s.structureZonesCollapsed[zone],
      },
    })),
  setLineGroupingMode: (mode) => set({ lineGroupingMode: mode }),
  toggleBand: (key) =>
    set((s) => ({
      bandToggles: { ...s.bandToggles, [key]: !s.bandToggles[key] },
    })),
  setBandToggles: (patch) =>
    set((s) => ({
      bandToggles: { ...s.bandToggles, ...patch },
    })),
  setStructureChapterFocus: (target) => set({ structureChapterFocus: target }),
  clearStructureChapterFocus: () => set({ structureChapterFocus: null }),
}));

registerDomainStoreReset('structure', () => {
  useStructureStore.setState({
    activeTab: 'stream',
    streamViewMode: 'tracks',
    macroReviewOpen: false,
    pendingTrayOpen: false,
    streamFilters: { ...DEFAULT_STREAM_FILTERS, hiddenLineIds: [] },
    collapsedUnitIds: [],
    structureOrder: 'chapter',
    lastAuthorTimeEdit: null,
    sceneTimePlanEditorDrafts: {},
    selectedNodeId: null,
    focusedLineId: null,
    drillLevel: 'overview',
    overlayToggles: { ...DEFAULT_OVERLAY_TOGGLES },
    focusIssueTargets: null,
    highlightNodeIds: [],
    editingLineId: null,
    drawerTitleFocus: false,
    lineGroupingMode: 'topology',
    bandToggles: { ...DEFAULT_BAND_TOGGLES },
    structureChapterFocus: null,
  });
});
