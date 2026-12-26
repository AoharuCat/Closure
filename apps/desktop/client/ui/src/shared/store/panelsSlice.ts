import type { StateCreator } from 'zustand';
import type { WorkbenchDraftRef } from '@closure/shared-contracts';
import type { ActivePage, BottomPanelTab, SidebarPanel } from './types';
import { storage } from './storage';
import { registerProjectReset } from './resetRegistry';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import {
  PROJECT_TREE_WIDTH_DEFAULT,
  PROJECT_TREE_WIDTH_MIN,
  PROJECT_TREE_WIDTH_MAX,
  BOTTOM_PANEL_HEIGHT_DEFAULT,
  BOTTOM_PANEL_HEIGHT_MIN,
  BOTTOM_PANEL_HEIGHT_MAX,
  AGENT_PANEL_WIDTH_DEFAULT,
  AGENT_PANEL_WIDTH_MIN,
  AGENT_PANEL_WIDTH_MAX,
} from '../constants';

export type SplitDirection = 'none' | 'horizontal' | 'vertical' | 'outline';
export type MainView = 'page' | 'files';

/** Transient target for opening a section of the settings dialog. */
export type SettingsSection =
  | 'general'
  | 'appearance'
  | 'writing'
  | 'model'
  | 'agent'
  | 'persona'
  | 'kb-index'
  | 'research'
  | 'usage'
  | 'privacy'
  | 'cloud-sync'
  | 'about'
  | 'studio-service'
  | 'studio-preferences'
  | 'studio-dictionary';
export type SettingsSectionAnchor = 'doc-parser' | 'kb-index-sdk-nwm-section';
export type SettingsSectionTarget = {
  section: SettingsSection;
  requestId: number;
  anchor?: SettingsSectionAnchor;
};
export type WorkbenchDraftTarget = {
  projectPath: string;
  ref: WorkbenchDraftRef;
  requestId: number;
};

export type CharacterGraphTarget = { projectPath: string; assetCardId: string; requestId: number };
export type WorldMapEntryTarget =
  { kind: 'location-card'; assetCardId: string } | { kind: 'scene'; actualsceneId: string };
export type AtlasHorizonViewMode = 'author' | 'reader' | 'character';
export type AtlasReturnOrigin = { page: ActivePage; label?: string; contextId?: string };
export type WorldMapOpenOptions = {
  asOfStoryTime?: string | number;
  asOfChapterOrdinal?: number;
  horizonMode?: AtlasHorizonViewMode;
  viewpointId?: string;
  returnOrigin?: AtlasReturnOrigin;
};
export type WorldMapTarget = {
  projectPath: string;
  requestId: number;
  target: WorldMapEntryTarget;
  asOfStoryTime?: string | number;
  asOfChapterOrdinal?: number;
  horizonMode?: AtlasHorizonViewMode;
  viewpointId?: string;
  returnOrigin?: AtlasReturnOrigin;
};
export type WorldMapFocusTarget =
  | { kind: 'location-card'; assetCardId: string; mapId?: string }
  | { kind: 'scene'; actualsceneId: string }
  | { kind: 'object'; objectId: string; mapId?: string; floorId?: string }
  | {
      kind: 'connection';
      connectionId: string;
      fromObjectId?: string;
      toObjectId?: string;
      mapId?: string;
    }
  | { kind: 'story-unit-route'; phaseId: string; unitId: string; locationRefs?: string[] }
  | { kind: 'phase-stage'; phaseId: string; locationRefs?: string[] }
  | { kind: 'chapter-sandbox'; chapterId: string; chapterOrdinal?: number }
  | { kind: 'character-trail'; assetCardId: string }
  | { kind: 'faction-territory'; assetCardId: string }
  | { kind: 'inquiry-route-preview'; objectIds: string[]; label?: string }
  | { kind: 'system-table-metric'; tableId: string; metricColumn: string }
  | { kind: 'base-image-align'; assetRelativePath: string; mapId?: string }
  | { kind: 'time-slice' };
export type WorldMapFocusRequest = {
  projectPath: string;
  requestId: number;
  focus: WorldMapFocusTarget;
  asOfStoryTime?: string | number;
  asOfChapterOrdinal?: number;
  horizonMode?: AtlasHorizonViewMode;
  viewpointId?: string;
  returnOrigin?: AtlasReturnOrigin;
};
export type AtlasHostTarget =
  | {
      host: 'writing';
      chapterId?: string;
      chapterOrdinal?: number;
      locationCardId?: string;
      objectId?: string;
      asOfStoryTime?: string | number;
    }
  | {
      host: 'outline';
      phaseId?: string;
      unitId?: string;
      episodeId?: string;
      locationCardId?: string;
      objectId?: string;
    }
  | {
      host: 'structure';
      sceneId?: string;
      phaseId?: string;
      unitId?: string;
      chapterOrdinal?: number;
      locationCardId?: string;
      objectId?: string;
    }
  | {
      host: 'setting';
      assetCardId?: string;
      cardType?: 'location' | 'character' | 'organization' | 'item' | 'lore';
      objectId?: string;
    }
  | {
      host: 'imageStudio';
      locationCardId?: string;
      objectId?: string;
      objectTitle?: string;
      storyStateSummary?: string;
      asOfStoryTime?: string | number;
      intent?: 'generate-landmark' | 'select-base-image';
    }
  | {
      host: 'deepInquiry';
      scenarioId?: 'continuity' | 'plot-fork' | 'worldbuilding' | 'spatial-tactics';
      fromObjectId?: string;
      toObjectId?: string;
      objectIds?: string[];
      mapId?: string;
      asOfStoryTime?: string | number;
      asOfChapterOrdinal?: number;
    }
  | {
      host: 'overview';
      phaseId?: string;
      locationCardId?: string;
    }
  | {
      host: 'worldState';
      subjectId?: string;
      locationCardId?: string;
      tableId?: string;
      asOfStoryTime?: string | number;
      asOfChapterOrdinal?: number;
    };
export type AtlasHostNavMeta = { sourceMapId?: string; sourceObjectId?: string };
export type AtlasHostNavRequest = {
  projectPath: string;
  requestId: number;
  target: AtlasHostTarget;
  sourceMapId?: string;
  sourceObjectId?: string;
};

function cloneWorldMapOpenOptions(options?: WorldMapOpenOptions): WorldMapOpenOptions {
  if (!options) return {};
  return {
    ...(options.asOfStoryTime !== undefined ? { asOfStoryTime: options.asOfStoryTime } : {}),
    ...(options.asOfChapterOrdinal !== undefined
      ? { asOfChapterOrdinal: options.asOfChapterOrdinal }
      : {}),
    ...(options.horizonMode !== undefined ? { horizonMode: options.horizonMode } : {}),
    ...(options.viewpointId !== undefined ? { viewpointId: options.viewpointId } : {}),
    ...(options.returnOrigin ? { returnOrigin: { ...options.returnOrigin } } : {}),
  };
}

function cloneWorldMapFocusTarget(focus: WorldMapFocusTarget): WorldMapFocusTarget {
  switch (focus.kind) {
    case 'story-unit-route':
      return { ...focus, ...(focus.locationRefs ? { locationRefs: [...focus.locationRefs] } : {}) };
    case 'phase-stage':
      return { ...focus, ...(focus.locationRefs ? { locationRefs: [...focus.locationRefs] } : {}) };
    case 'inquiry-route-preview':
      return { ...focus, objectIds: [...focus.objectIds] };
    default:
      return { ...focus };
  }
}

function cloneAtlasHostTarget(target: AtlasHostTarget): AtlasHostTarget {
  if (target.host === 'deepInquiry' && target.objectIds) {
    return { ...target, objectIds: [...target.objectIds] };
  }
  return { ...target };
}

export type PanelsSlice = {
  /** Null keeps the original responsive default until the author chooses. */
  navigationExpanded: boolean | null;
  setNavigationExpanded: (expanded: boolean) => void;
  projectTreeOpen: boolean;
  /** In-memory monotonic counter bumped only by explicit user-initiated sidebar open actions (preserves CR-16). */
  sidebarRevealSeq: number;
  toggleProjectTree: () => void;
  setProjectTreeOpen: (open: boolean) => void;
  projectTreeWidth: number;
  setProjectTreeWidth: (w: number) => void;
  activeSidebarPanel: SidebarPanel;
  setActiveSidebarPanel: (panel: SidebarPanel) => void;
  bottomPanelOpen: boolean;
  toggleBottomPanel: () => void;
  bottomPanelHeight: number;
  setBottomPanelHeight: (h: number) => void;
  activeBottomTab: BottomPanelTab;
  setActiveBottomTab: (tab: BottomPanelTab) => void;
  lintSubView: 'static' | 'radar' | 'exposure';
  setLintSubView: (view: 'static' | 'radar' | 'exposure') => void;
  openBottomPanelTab: (tab: BottomPanelTab) => void;
  openLintDepictionDriftView: () => void;
  agentPanelOpen: boolean;
  toggleAgentPanel: () => void;
  setAgentPanelOpen: (open: boolean) => void;
  workbenchDraftTarget: WorkbenchDraftTarget | null;
  openWorkbenchDraft: (projectPath: string, ref: WorkbenchDraftRef) => void;
  clearWorkbenchDraftTarget: (requestId: number) => void;
  agentPanelWidth: number;
  setAgentPanelWidth: (w: number) => void;
  // Story 3.2 — workbench mode. `agentExpanded` flips the docked side-panel
  // layout: when true (and the panel is open) the AgentPanel goes FULLSCREEN
  // over the main area (dogfood 2026-08-21 拍板：放大 = 占满到项目文件侧栏旁，
  // 原「主区/工作台分屏」形态退役——侧栏并排需求由 docked 模式拖宽覆盖)。
  // Orthogonal to activePage — the target panel reuses the existing page/files
  // routing, no new concept.
  //
  // `agentExpanded` is a project-scoped viewing state (like mainView /
  // splitDirection) — NOT persisted to localStorage, so a restart can't revive
  // an expanded mode that project isolation (registerProjectReset) cleared.
  agentExpanded: boolean;
  toggleAgentExpanded: () => void;
  setAgentExpanded: (expanded: boolean) => void;
  // Story 3.5 Step 8: per-batch folded/unfolded preference for `<BatchGroup>`
  // headers. Memory-only viewing state keyed by batchId — NOT persisted (a
  // restart re-collapses batches, which is the default anyway), but
  // project-scoped and therefore cleared on project switch so another
  // project's batch ids can't stay expanded (state-management spec: persisted
  // fields must sync storage on reset OR simply not persist — this one
  // doesn't persist). The grouping itself is pure derived state over the
  // message stream; only this viewing preference lives in the store.
  agentBatchExpanded: Record<string, boolean>;
  setAgentBatchExpanded: (batchId: string, open: boolean) => void;
  /** Transient navigation only; native resolves the card-to-node mapping and scope. */
  characterGraphTarget: CharacterGraphTarget | null;
  openCharacterGraph: (projectPath: string, assetCardId: string) => void;
  /** Transient locator only; native requalifies identity, scope and map bindings. */
  worldMapTarget: WorldMapTarget | null;
  openWorldMap: (
    projectPath: string,
    target: WorldMapEntryTarget,
    options?: WorldMapOpenOptions,
  ) => void;
  clearWorldMapTarget: (requestId: number) => void;
  /** Rich forward spatial focus request (location/connection/StoryUnit route/asOfStoryTime/etc.). */
  worldMapFocusTarget: WorldMapFocusRequest | null;
  focusWorldMap: (
    projectPath: string,
    focus: WorldMapFocusTarget,
    options?: WorldMapOpenOptions,
  ) => void;
  clearWorldMapFocusTarget: (requestId: number) => void;
  /** Reverse cross-page navigation payload launched from Atlas to host pages. */
  atlasHostTarget: AtlasHostNavRequest | null;
  navigateFromAtlas: (
    projectPath: string,
    target: AtlasHostTarget,
    meta?: AtlasHostNavMeta,
  ) => void;
  clearAtlasHostTarget: (requestId: number) => void;
  /** Transient origin remembered when jumping into Atlas so the top bar can offer a return pill. */
  atlasReturnOrigin: AtlasReturnOrigin | null;
  returnFromAtlas: () => boolean;
  clearAtlasReturnOrigin: () => void;
  activePage: ActivePage;
  setActivePage: (page: ActivePage) => void;
  mainView: MainView;
  setMainView: (view: MainView) => void;
  splitDirection: SplitDirection;
  splitFilePath: string | null;
  setSplit: (direction: SplitDirection, filePath?: string | null) => void;
  // Top-level dialogs. Lifted to the store so the command palette (and any other
  // entry point) can open them, not just the TopBar menu that used to own the
  // local useState. TopBar renders the dialogs driven by these flags.
  settingsDialogOpen: boolean;
  settingsSectionTarget: SettingsSectionTarget | null;
  aboutDialogOpen: boolean;
  newProjectDialogOpen: boolean;
  exportDialogOpen: boolean;
  setSettingsDialogOpen: (open: boolean) => void;
  openSettingsSection: (section: SettingsSection, anchor?: SettingsSectionAnchor) => void;
  setAboutDialogOpen: (open: boolean) => void;
  setNewProjectDialogOpen: (open: boolean) => void;
  setExportDialogOpen: (open: boolean) => void;
};

export const createPanelsSlice: StateCreator<PanelsSlice, [], [], PanelsSlice> = (set, get) => {
  let draftRequestCounter = 0;

  const CLEARED_NAV_TARGETS = {
    characterGraphTarget: null,
    worldMapTarget: null,
    worldMapFocusTarget: null,
    atlasHostTarget: null,
    atlasReturnOrigin: null,
  } as const;
  let graphRequestCounter = 0;
  let mapRequestCounter = 0;
  let mapFocusRequestCounter = 0;
  let atlasHostRequestCounter = 0;
  const readOpen = (key: string, fallback: boolean) => {
    const value = storage.get<unknown>(key, fallback);
    return typeof value === 'boolean' ? value : fallback;
  };
  const readWidth = (key: string, fallback: number, min: number, max: number) => {
    const value = storage.get<unknown>(key, fallback);
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, value))
      : fallback;
  };
  const savedNavigation = storage.get<unknown>('navigationExpanded', null);
  // The split view and file-editing mode are tied to the previous project's open
  // files. On project switch, collapse back to page mode with no split so the new
  // project doesn't inherit a split pointing at a file it doesn't have.
  // Story 3.2: also drop expanded workbench mode — it's a project-scoped viewing
  // state, and leaving it expanded would carry the previous project's direction
  // context into the new project. Width persists (user preference, like
  // agentPanelWidth — not project state).
  registerProjectReset(() => {
    set({
      mainView: 'page',
      splitDirection: 'none',
      splitFilePath: null,
      agentExpanded: false,
      activeSidebarPanel: 'explorer',
      exportDialogOpen: false,
    });
    // Story 3.5: batch fold prefs are keyed by the previous project's batch
    // ids — drop them so a new project starts with all groups collapsed.
    set({
      agentBatchExpanded: {},
      workbenchDraftTarget: null,
      characterGraphTarget: null,
      worldMapTarget: null,
      worldMapFocusTarget: null,
      atlasHostTarget: null,
      atlasReturnOrigin: null,
    });
  });

  return {
    // M-P1-28: default to null so <1440px viewports automatically collapse to the 48px
    // icon rail (+136px width) until the author explicitly pins expanded/collapsed.
    navigationExpanded: typeof savedNavigation === 'boolean' ? savedNavigation : null,
    setNavigationExpanded: (expanded) => {
      storage.set('navigationExpanded', expanded);
      set({ navigationExpanded: expanded });
    },
    projectTreeOpen: readOpen('projectTreeOpen', false),
    sidebarRevealSeq: 0,
    toggleProjectTree: () => get().setProjectTreeOpen(!get().projectTreeOpen),
    setProjectTreeOpen: (open) => {
      storage.set('projectTreeOpen', open);
      set((state) => ({
        projectTreeOpen: open,
        ...(open ? { sidebarRevealSeq: state.sidebarRevealSeq + 1 } : {}),
      }));
    },
    projectTreeWidth: readWidth(
      'projectTreeWidth',
      PROJECT_TREE_WIDTH_DEFAULT,
      PROJECT_TREE_WIDTH_MIN,
      PROJECT_TREE_WIDTH_MAX,
    ),
    setProjectTreeWidth: (w) => {
      if (!Number.isFinite(w)) return;
      const clamped = Math.max(PROJECT_TREE_WIDTH_MIN, Math.min(PROJECT_TREE_WIDTH_MAX, w));
      storage.set('projectTreeWidth', clamped);
      set({ projectTreeWidth: clamped });
    },
    activeSidebarPanel: 'explorer',
    setActiveSidebarPanel: (panel) => {
      storage.set('projectTreeOpen', true);
      set((state) => ({
        activeSidebarPanel: panel,
        projectTreeOpen: true,
        sidebarRevealSeq: state.sidebarRevealSeq + 1,
      }));
    },
    bottomPanelOpen: false,
    toggleBottomPanel: () => set((s) => ({ bottomPanelOpen: !s.bottomPanelOpen })),
    bottomPanelHeight: storage.get<number>('bottomPanelHeight', BOTTOM_PANEL_HEIGHT_DEFAULT),
    setBottomPanelHeight: (h) => {
      const clamped = Math.max(BOTTOM_PANEL_HEIGHT_MIN, Math.min(BOTTOM_PANEL_HEIGHT_MAX, h));
      storage.set('bottomPanelHeight', clamped);
      set({ bottomPanelHeight: clamped });
    },
    activeBottomTab: 'output',
    setActiveBottomTab: (tab) => set({ activeBottomTab: tab }),
    lintSubView: 'static',
    setLintSubView: (view) => set({ lintSubView: view }),
    openBottomPanelTab: (tab) => set({ bottomPanelOpen: true, activeBottomTab: tab }),
    openLintDepictionDriftView: () =>
      set({ bottomPanelOpen: true, activeBottomTab: 'lint', lintSubView: 'exposure' }),
    // 工作台（AgentPanel，冷启动邀请卡/leader 对话所在）默认可见——dogfood 2026-08-20
    // 实录：默认关着 + 唯一入口是右缘细 chevron 标签页，新作者找不到工作台=冷启动断路。
    agentPanelOpen: readOpen('agentPanelOpen', true),
    toggleAgentPanel: () => get().setAgentPanelOpen(!get().agentPanelOpen),
    setAgentPanelOpen: (open) => {
      storage.set('agentPanelOpen', open);
      set({ agentPanelOpen: open });
    },
    workbenchDraftTarget: null,
    openWorkbenchDraft: (projectPath, ref) =>
      set({
        agentPanelOpen: true,
        workbenchDraftTarget: { projectPath, ref: { ...ref }, requestId: ++draftRequestCounter },
      }),
    clearWorkbenchDraftTarget: (requestId) =>
      set((state) =>
        state.workbenchDraftTarget?.requestId === requestId ? { workbenchDraftTarget: null } : {},
      ),
    agentPanelWidth: readWidth(
      'agentPanelWidth',
      AGENT_PANEL_WIDTH_DEFAULT,
      AGENT_PANEL_WIDTH_MIN,
      AGENT_PANEL_WIDTH_MAX,
    ),
    setAgentPanelWidth: (w) => {
      if (!Number.isFinite(w)) return;
      const clamped = Math.max(AGENT_PANEL_WIDTH_MIN, Math.min(AGENT_PANEL_WIDTH_MAX, w));
      storage.set('agentPanelWidth', clamped);
      set({ agentPanelWidth: clamped });
    },
    agentExpanded: false,
    toggleAgentExpanded: () => get().setAgentExpanded(!get().agentExpanded),
    setAgentExpanded: (expanded) => {
      // agentExpanded is a viewing state, not persisted (see field note above) —
      // only the in-memory flag flips, so a restart can't revive an expanded mode
      // that project isolation cleared.
      // expanded ⊥ split: workbench (dominant) + target panel + split = three
      // panes, which is too cramped. Collapse any active split when entering
      // expanded mode (mirror setSplit's toast pattern by silently collapsing —
      // the expand affordance itself signals the mode change).
      if (expanded && get().splitDirection !== 'none') {
        set({ agentExpanded: expanded, splitDirection: 'none', splitFilePath: null });
        return;
      }
      set({ agentExpanded: expanded });
    },
    agentBatchExpanded: {},
    setAgentBatchExpanded: (batchId, open) => {
      set((s) => ({ agentBatchExpanded: { ...s.agentBatchExpanded, [batchId]: open } }));
    },
    characterGraphTarget: null,
    openCharacterGraph: (projectPath, assetCardId) => {
      storage.set('activePage', 'character_graph');
      set({
        activePage: 'character_graph',
        mainView: 'page',
        worldMapTarget: null,
        worldMapFocusTarget: null,
        atlasHostTarget: null,
        atlasReturnOrigin: null,
        characterGraphTarget: { projectPath, assetCardId, requestId: ++graphRequestCounter },
      });
    },
    worldMapTarget: null,
    openWorldMap: (projectPath, target, options) => {
      storage.set('activePage', 'world_map');
      const clonedOptions = cloneWorldMapOpenOptions(options);
      set({
        activePage: 'world_map',
        mainView: 'page',
        characterGraphTarget: null,
        worldMapFocusTarget: null,
        atlasHostTarget: null,
        atlasReturnOrigin: clonedOptions.returnOrigin ? { ...clonedOptions.returnOrigin } : null,
        worldMapTarget: {
          projectPath,
          requestId: ++mapRequestCounter,
          target: { ...target },
          ...clonedOptions,
        },
      });
    },
    clearWorldMapTarget: (requestId) =>
      set((state) =>
        state.worldMapTarget?.requestId === requestId ? { worldMapTarget: null } : {},
      ),
    worldMapFocusTarget: null,
    focusWorldMap: (projectPath, focus, options) => {
      storage.set('activePage', 'world_map');
      const clonedOptions = cloneWorldMapOpenOptions(options);
      const clonedFocus = cloneWorldMapFocusTarget(focus);
      const legacyEntryTarget: WorldMapEntryTarget | null =
        clonedFocus.kind === 'location-card'
          ? { kind: 'location-card', assetCardId: clonedFocus.assetCardId }
          : clonedFocus.kind === 'scene'
            ? { kind: 'scene', actualsceneId: clonedFocus.actualsceneId }
            : null;
      set({
        activePage: 'world_map',
        mainView: 'page',
        characterGraphTarget: null,
        atlasHostTarget: null,
        atlasReturnOrigin: clonedOptions.returnOrigin ? { ...clonedOptions.returnOrigin } : null,
        worldMapTarget: legacyEntryTarget
          ? {
              projectPath,
              requestId: ++mapRequestCounter,
              target: legacyEntryTarget,
              ...clonedOptions,
            }
          : null,
        worldMapFocusTarget: {
          projectPath,
          requestId: ++mapFocusRequestCounter,
          focus: clonedFocus,
          ...clonedOptions,
        },
      });
    },
    clearWorldMapFocusTarget: (requestId) =>
      set((state) =>
        state.worldMapFocusTarget?.requestId === requestId ? { worldMapFocusTarget: null } : {},
      ),
    atlasHostTarget: null,
    navigateFromAtlas: (projectPath, target, meta) => {
      const clonedTarget = cloneAtlasHostTarget(target);
      const request: AtlasHostNavRequest = {
        projectPath,
        requestId: ++atlasHostRequestCounter,
        target: clonedTarget,
        ...(meta?.sourceMapId !== undefined ? { sourceMapId: meta.sourceMapId } : {}),
        ...(meta?.sourceObjectId !== undefined ? { sourceObjectId: meta.sourceObjectId } : {}),
      };
      const baseClear = {
        characterGraphTarget: null,
        worldMapTarget: null,
        worldMapFocusTarget: null,
        atlasReturnOrigin: null,
        atlasHostTarget: request,
      };
      if (clonedTarget.host === 'deepInquiry') {
        storage.set('agentPanelOpen', true);
        set({ ...baseClear, agentPanelOpen: true });
        return;
      }
      if (clonedTarget.host === 'worldState') {
        storage.set('projectTreeOpen', true);
        set((state) => ({
          ...baseClear,
          activeSidebarPanel: 'world',
          projectTreeOpen: true,
          sidebarRevealSeq: state.sidebarRevealSeq + 1,
        }));
        return;
      }
      const hostPageMap: Record<
        Exclude<AtlasHostTarget['host'], 'deepInquiry' | 'worldState'>,
        ActivePage
      > = {
        writing: 'writing',
        outline: 'outline',
        structure: 'structure',
        setting: 'setting',
        imageStudio: 'image_gen',
        overview: 'overview',
      };
      const nextPage = hostPageMap[clonedTarget.host];
      storage.set('activePage', nextPage);
      set({ ...baseClear, activePage: nextPage, mainView: 'page' });
    },
    clearAtlasHostTarget: (requestId) =>
      set((state) =>
        state.atlasHostTarget?.requestId === requestId ? { atlasHostTarget: null } : {},
      ),
    atlasReturnOrigin: null,
    returnFromAtlas: () => {
      const origin = get().atlasReturnOrigin;
      if (!origin) return false;
      storage.set('activePage', origin.page);
      set({ activePage: origin.page, mainView: 'page', ...CLEARED_NAV_TARGETS });
      return true;
    },
    clearAtlasReturnOrigin: () => set({ atlasReturnOrigin: null }),
    activePage: storage.get<ActivePage>('activePage', 'overview'),
    setActivePage: (page) => {
      storage.set('activePage', page);
      set({ activePage: page, mainView: 'page', ...CLEARED_NAV_TARGETS });
    },
    mainView: 'page' as MainView,
    setMainView: (view) =>
      set({
        mainView: view,
        ...(view === 'files' ? { worldMapTarget: null, worldMapFocusTarget: null } : {}),
      }),
    splitDirection: 'none',
    splitFilePath: null,
    setSplit: (direction, filePath) => {
      if (direction === 'none' || direction === 'outline') {
        set({ splitDirection: direction, splitFilePath: null });
        return;
      }
      // Two live editors on the same document don't share state and overwrite
      // each other's edits (no shared doc model yet), so a split never shows the
      // active file. When asked to (TopBar's Split Right/Down passes the active
      // path), show another open tab instead; with no other tab there is
      // nothing safe to show.
      // Cross-slice read of the merged store (typed cleanup tracked in plan 4.3).
      const s = get() as unknown as {
        activeFilePath: string | null;
        openFiles: { path: string }[];
        resolvedLocale: string;
        agentExpanded: boolean;
      };
      // expanded ⊥ split (symmetric guard): entering expanded collapses split
      // (see setAgentExpanded); refuse to open a new split while expanded — three
      // panes (workbench + target + split) are too cramped. Mirror the second-file
      // toast pattern so the user knows to collapse the workbench first.
      if (s.agentExpanded) {
        useToastStore
          .getState()
          .showToast(translate(s.resolvedLocale, 'workspace.splitNeedsCollapseWorkbench'), 'info');
        return;
      }
      let target = filePath ?? null;
      if (!target || target === s.activeFilePath) {
        target = s.openFiles.find((f) => f.path !== s.activeFilePath)?.path ?? null;
      }
      if (!target) {
        useToastStore
          .getState()
          .showToast(translate(s.resolvedLocale, 'fileEditor.splitNeedsSecondFile'), 'info');
        return;
      }
      set({ splitDirection: direction, splitFilePath: target });
    },
    settingsDialogOpen: false,
    settingsSectionTarget: null,
    aboutDialogOpen: false,
    newProjectDialogOpen: false,
    exportDialogOpen: false,
    setSettingsDialogOpen: (open) =>
      set({ settingsDialogOpen: open, ...(open ? {} : { settingsSectionTarget: null }) }),
    openSettingsSection: (section, anchor) =>
      set((state) => ({
        settingsDialogOpen: true,
        settingsSectionTarget: {
          section,
          requestId: (state.settingsSectionTarget?.requestId ?? 0) + 1,
          ...(anchor ? { anchor } : {}),
        },
      })),
    setAboutDialogOpen: (open) => set({ aboutDialogOpen: open }),
    setNewProjectDialogOpen: (open) => set({ newProjectDialogOpen: open }),
    setExportDialogOpen: (open) => set({ exportDialogOpen: open }),
  };
};
