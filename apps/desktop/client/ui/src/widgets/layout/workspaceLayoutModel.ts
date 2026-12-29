import type { useAppStore } from '../../shared/store/appStore';

export type WorkspaceLayoutModel = {
  navWidth: number;
  treeDocked: boolean;
  singleSurface: boolean;
  drawerNavigation: boolean;
  agentWidth: number;
};

/**
 * CR-09-27-fluent2-shell-23: breakpoint hysteresis margin. Width jitter
 * around a breakpoint (drag-resize, fractional scaling) used to flip layout
 * modes on every pixel. With a previous model supplied, a mode is only
 * released after the width clears its breakpoint by this margin; entering
 * the mode still happens exactly at the breakpoint.
 */
export const LAYOUT_HYSTERESIS_PX = 16;

/** Project preferences are inputs only. Resizing the window never writes them. */
export function deriveWorkspaceLayout(
  width: number,
  treeOpen: boolean,
  treeWidth: number,
  agentOpen: boolean,
  preferredAgentWidth: number,
  previous?: WorkspaceLayoutModel | null,
  navigationExpanded: boolean | null = null,
  extraPrimaryFloorPx = 0,
): WorkspaceLayoutModel {
  const h = LAYOUT_HYSTERESIS_PX;
  // Enter a mode at the breakpoint; once on, hold it until the width has
  // cleared the breakpoint by the hysteresis margin in the other direction.
  // Without a previous model (first derivation) the plain thresholds apply.
  const autoNavWide =
    previous?.navWidth === 184
      ? width >= 1440 - h // hold the labelled rail until clearly narrower
      : width >= 1440;
  const singleSurface =
    previous?.singleSurface === true
      ? width < 1180 + h // hold single-surface until clearly wider
      : width < 1180;
  const drawerNavigation =
    previous?.drawerNavigation === true
      ? width < 900 + h // hold the drawer until clearly wider
      : width < 900;
  const navWide = !drawerNavigation && (navigationExpanded ?? autoNavWide);
  const navWidth = navWide ? 184 : 48;
  const agentWidth = Math.min(440, Math.max(320, preferredAgentWidth));
  // Primary floor pairs with the effective nav mode (§6: 184 nav ↔ 640 floor,
  // 48 rail ↔ 620), plus any page-owned persistent side column (e.g. WritingPage's
  // chapter sidebar), so docking never crushes the primary writing surface.
  const primaryFloor = (navWide ? 640 : 620) + Math.max(0, extraPrimaryFloorPx);
  const requiredAgent = !singleSurface && agentOpen ? agentWidth + 24 : 48;
  const treeDocked =
    treeOpen &&
    !drawerNavigation &&
    width - navWidth - treeWidth - 4 - requiredAgent >= primaryFloor;
  return { navWidth, treeDocked, singleSurface, drawerNavigation, agentWidth };
}

/**
 * On medium desktop widths (e.g. 1440px), opening a workspace sidebar on the Writing page
 * compacts the nav rail and yields the inner chapter column so the sidebar docks cleanly
 * instead of floating over the editor text.
 *
 * Wave #28-B: When `agentPanelOpen` is true on the Writing page at 1440–1599px with default
 * `navigationExpanded === null`, temporarily narrow the rail to 48px (never written back to
 * persisted `navigationExpanded`) so WritingPage keeps 946–1006px (Tier 2 with chapter bar).
 * Focus mode (`focusMode === true`) also narrows the rail in derived layout only.
 */
export function resolveWritingSidebarLayout(
  availableWidth: number,
  isWritingPage: boolean,
  projectTreeOpen: boolean,
  projectTreeWidth: number,
  agentPanelOpen: boolean,
  agentPanelWidth: number,
  previous: WorkspaceLayoutModel | null,
  navigationExpanded: boolean | null,
  focusMode = false,
): { layout: WorkspaceLayoutModel; yieldWritingChapters: boolean } {
  const autoCompactForTree =
    isWritingPage && projectTreeOpen && availableWidth >= 1180 && availableWidth < 1680;
  const autoCompactForWorkbench =
    isWritingPage &&
    agentPanelOpen &&
    navigationExpanded === null &&
    availableWidth >= 1440 &&
    availableWidth < 1600;
  const effectiveNavigationExpanded =
    isWritingPage && focusMode
      ? false
      : (navigationExpanded ?? (autoCompactForTree || autoCompactForWorkbench ? false : null));
  const layout = deriveWorkspaceLayout(
    availableWidth,
    projectTreeOpen,
    projectTreeWidth,
    agentPanelOpen,
    agentPanelWidth,
    previous,
    effectiveNavigationExpanded,
    isWritingPage && !autoCompactForTree && !focusMode ? 196 : 0,
  );
  return { layout, yieldWritingChapters: autoCompactForTree && layout.treeDocked };
}

/**
 * Pure derived Workbench visibility: Focus Mode and Tier 1 mutual exclusion never mutate
 * persisted `agentPanelOpen` or `navigationExpanded`.
 */
export function resolveEffectiveAgentPanelOpen(params: {
  isWritingPage: boolean;
  writingFocusMode: boolean;
  focusModeWorkbenchOverride: boolean | null;
  tier1WorkbenchYielded: boolean;
  agentPanelOpen: boolean;
}): boolean {
  const {
    isWritingPage,
    writingFocusMode,
    focusModeWorkbenchOverride,
    tier1WorkbenchYielded,
    agentPanelOpen,
  } = params;
  if (!isWritingPage) return agentPanelOpen;
  if (writingFocusMode) return focusModeWorkbenchOverride === true;
  return tier1WorkbenchYielded ? false : agentPanelOpen;
}

/** Handles Ctrl/Cmd+Shift+A override toggling while in Writing Focus Mode. */
export function computeFocusWorkbenchAction(params: {
  focusActive: boolean;
  focusModeWorkbenchOverride: boolean | null;
  isWritingPage: boolean;
  tier1WorkbenchYielded: boolean;
  agentPanelOpen: boolean;
  singleSurface: boolean;
}):
  | { kind: 'focus-override'; nextOpen: boolean }
  | { kind: 'restore-tier1'; shouldOpenPersisted: boolean }
  | { kind: 'default' } {
  const {
    focusActive,
    focusModeWorkbenchOverride,
    isWritingPage,
    tier1WorkbenchYielded,
    agentPanelOpen,
  } = params;
  if (focusActive) {
    return { kind: 'focus-override', nextOpen: focusModeWorkbenchOverride !== true };
  }
  if (isWritingPage && tier1WorkbenchYielded) {
    return { kind: 'restore-tier1', shouldOpenPersisted: !agentPanelOpen };
  }
  return { kind: 'default' };
}

export function isFocusWorkbenchShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
  const mod = event.ctrlKey || event.metaKey;
  if (!mod || !event.shiftKey || event.altKey) return false;
  return event.code === 'KeyA' || event.key.toLowerCase() === 'a';
}

export function bindFocusWorkbenchKeyListener(params: {
  isBlocked: () => boolean;
  onToggle: () => void;
}): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isFocusWorkbenchShortcut(event) || params.isBlocked()) return;
    event.preventDefault();
    event.stopPropagation();
    params.onToggle();
  };
  window.addEventListener('keydown', onKeyDown, true);
  return () => window.removeEventListener('keydown', onKeyDown, true);
}

export function observeElementWidth(
  element: HTMLElement | null,
  onWidth: (width: number) => void,
): () => void {
  if (!element) return () => {};
  const measure = () => onWidth(element.getBoundingClientRect().width || window.innerWidth);
  measure();
  window.addEventListener('resize', measure);
  if (typeof ResizeObserver === 'undefined') {
    return () => window.removeEventListener('resize', measure);
  }
  const observer = new ResizeObserver((entries) => {
    const nextWidth = Math.round(entries[0]?.contentRect.width || window.innerWidth);
    if (nextWidth > 0) onWidth(nextWidth);
  });
  observer.observe(element);
  return () => {
    window.removeEventListener('resize', measure);
    observer.disconnect();
  };
}

export function resolveManuscriptWorkbenchTransition<
  TOrigin extends {
    acceptedRequest?: number;
    returnRequested?: boolean;
    returnRequest?: number;
    activePage: string;
    mainView: string;
    isCurrent: () => boolean;
    returnIsCurrent?: () => boolean;
  },
>(params: {
  previous: { origin: TOrigin; visible: boolean } | null;
  bookmark: { origin: TOrigin } | null;
  isWritingPage: boolean;
  manuscriptRequest: number;
  singleSurface: boolean;
  temporaryWorkbench: boolean;
  activePage: string;
  mainView: string;
}): {
  nextSurface: { origin: TOrigin; visible: boolean } | null;
  nextTemporaryWorkbench?: boolean;
} {
  const {
    previous,
    bookmark,
    isWritingPage,
    manuscriptRequest,
    singleSurface,
    temporaryWorkbench,
    activePage,
    mainView,
  } = params;
  if (
    bookmark &&
    isWritingPage &&
    manuscriptRequest === bookmark.origin.acceptedRequest &&
    bookmark.origin.isCurrent() &&
    bookmark.origin.returnIsCurrent?.()
  ) {
    if (previous?.origin !== bookmark.origin) {
      return {
        nextSurface: { origin: bookmark.origin, visible: singleSurface && temporaryWorkbench },
        nextTemporaryWorkbench: false,
      };
    }
    return { nextSurface: previous };
  }
  if (
    singleSurface &&
    previous?.visible &&
    previous.origin.returnRequested &&
    manuscriptRequest === previous.origin.returnRequest &&
    activePage === previous.origin.activePage &&
    mainView === previous.origin.mainView &&
    previous.origin.isCurrent()
  ) {
    return { nextSurface: null, nextTemporaryWorkbench: true };
  }
  return { nextSurface: null };
}

export function resolveSidebarOverlayTransition(params: {
  prev: { projectPath: string | undefined; open: boolean; docked: boolean; revealSeq: number };
  next: { projectPath: string | undefined; open: boolean; docked: boolean; revealSeq: number };
}): boolean | undefined {
  const { prev, next } = params;
  if (prev.projectPath !== next.projectPath || !next.open || next.docked) return false;
  if ((prev.open && prev.docked) || next.revealSeq !== prev.revealSeq) return true;
  return undefined;
}

export function selectWorkspaceLayoutState(st: ReturnType<typeof useAppStore.getState>) {
  return {
    isWritingPage: st.activePage === 'writing' && st.mainView === 'page',
    navigationExpanded: st.navigationExpanded,
    setNavigationExpanded: st.setNavigationExpanded,
    projectTreeOpen: st.projectTreeOpen,
    setProjectTreeOpen: st.setProjectTreeOpen,
    projectTreeWidth: st.projectTreeWidth,
    sidebarRevealSeq: st.sidebarRevealSeq,
    activeSidebarPanel: st.activeSidebarPanel,
    agentPanelOpen: st.agentPanelOpen,
    agentPanelWidth: st.agentPanelWidth,
    agentExpanded: st.agentExpanded,
    setAgentExpanded: st.setAgentExpanded,
    toggleAgentPanel: st.toggleAgentPanel,
    setAgentPanelOpen: st.setAgentPanelOpen,
    setActiveSidebarPanel: st.setActiveSidebarPanel,
    hasOpenFiles: st.openFiles.length > 0,
    mainView: st.mainView,
    activeFilePath: st.activeFilePath,
    bottomPanelOpen: st.bottomPanelOpen,
    resolvedLocale: st.resolvedLocale,
    currentProject: st.currentProject,
    writingFocusMode: st.writingFocusMode,
    focusModeWorkbenchOverride: st.focusModeWorkbenchOverride,
    tier1WorkbenchYielded: st.tier1WorkbenchYielded,
    setFocusModeWorkbenchOverride: st.setFocusModeWorkbenchOverride,
    setTier1WorkbenchYielded: st.setTier1WorkbenchYielded,
    setDirectorOverlayOpen: st.setDirectorOverlayOpen,
  };
}

export function resolveSidebarPaneClass(
  sidebarAsDocked: boolean,
  sidebarVisible: boolean,
  sidebarMotion: string,
): string {
  const mode = sidebarAsDocked
    ? 'workspace-sidebar--docked'
    : sidebarVisible
      ? 'workspace-sidebar--overlay closure-acrylic'
      : 'workspace-sidebar--hidden';
  return `workspace-sidebar ${mode}${sidebarMotion !== 'idle' ? ` workspace-sidebar--${sidebarMotion}` : ''}`;
}

export function resolveAgentPaneClass(params: {
  isExpanded: boolean;
  workbenchVisible: boolean;
  workbenchClosing: boolean;
  singleSurface: boolean;
  workbenchMotion: string;
  workbenchExpandMotion: string;
}): string {
  const {
    isExpanded,
    workbenchVisible,
    workbenchClosing,
    singleSurface,
    workbenchMotion,
    workbenchExpandMotion,
  } = params;
  const hidden =
    !workbenchVisible && !workbenchClosing
      ? singleSurface
        ? ' workspace-agent-pane--temporarily-hidden'
        : ' workspace-agent-pane--collapsed'
      : '';
  const motion =
    workbenchMotion !== 'idle'
      ? ` workspace-agent-pane--motion workspace-agent-pane--${workbenchMotion}`
      : '';
  const expand =
    workbenchExpandMotion === 'opening'
      ? ' workspace-agent-pane--expanding'
      : workbenchExpandMotion === 'closing' && workbenchVisible
        ? ' workspace-agent-pane--unexpanding'
        : '';
  return `workspace-agent-pane${isExpanded ? ' workspace-workbench-dominant' : ''}${hidden}${motion}${expand}`;
}

export function buildWorkspaceBodyStyle(navWidth: number, sidebarTrackWidth: number) {
  return {
    gridTemplateColumns: `${navWidth}px ${sidebarTrackWidth}px minmax(0, 1fr)`,
    '--workspace-nav-width': `${navWidth}px`,
    '--closure-sidebar-width': `${sidebarTrackWidth}px`,
  };
}

export function buildAgentPaneStyle(params: {
  isExpanded: boolean;
  singleSurface: boolean;
  agentWidth: number;
  effectiveAgentPanelOpen: boolean;
}) {
  const { isExpanded, singleSurface, agentWidth, effectiveAgentPanelOpen } = params;
  if (isExpanded || singleSurface) {
    return {
      flex: '1 1 0',
      minWidth: 0,
      '--agent-content-width': `${agentWidth}px`,
      '--closure-right-pane-width': `${agentWidth}px`,
    };
  }
  return {
    width: agentWidth,
    flexShrink: 0,
    '--agent-content-width': `${agentWidth}px`,
    '--closure-right-pane-width': effectiveAgentPanelOpen ? `${agentWidth}px` : '0px',
  };
}

export function bindSidebarOverlayEscape(params: {
  isBlocked: () => boolean;
  onDismiss: () => void;
}): () => void {
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || params.isBlocked()) return;
    event.preventDefault();
    params.onDismiss();
  };
  window.addEventListener('keydown', handleKeyDown);
  return () => window.removeEventListener('keydown', handleKeyDown);
}

export type WritingWorkbenchFocusSlice = {
  writingFocusMode: boolean;
  focusModeWorkbenchOverride: boolean | null;
  tier1WorkbenchYielded: boolean;
  setFocusModeWorkbenchOverride: (override: boolean | null) => void;
  setTier1WorkbenchYielded: (yielded: boolean) => void;
  setDirectorOverlayOpen: (open: boolean) => void;
};

/** Dispatches focus/tier-1 workbench transitions without mutating persisted preferences. */
export function runWorkbenchFocusToggle(params: {
  focusActive: boolean;
  isWritingPage: boolean;
  agentPanelOpen: boolean;
  singleSurface: boolean;
  focus: WritingWorkbenchFocusSlice;
  onPrepareCollapse: () => void;
  onTogglePersisted: () => void;
  onOpenPersisted: () => void;
  onSetTemporary: (next: boolean) => void;
  onDismissSidebar: () => void;
}): boolean {
  const action = computeFocusWorkbenchAction({
    focusActive: params.focusActive,
    focusModeWorkbenchOverride: params.focus.focusModeWorkbenchOverride,
    isWritingPage: params.isWritingPage,
    tier1WorkbenchYielded: params.focus.tier1WorkbenchYielded,
    agentPanelOpen: params.agentPanelOpen,
    singleSurface: params.singleSurface,
  });
  if (action.kind === 'focus-override') {
    if (!action.nextOpen) params.onPrepareCollapse();
    params.focus.setFocusModeWorkbenchOverride(action.nextOpen);
    if (action.nextOpen && params.singleSurface) params.onSetTemporary(true);
    params.onDismissSidebar();
    return true;
  }
  if (action.kind === 'restore-tier1') {
    params.focus.setTier1WorkbenchYielded(false);
    params.focus.setDirectorOverlayOpen(false);
    if (action.shouldOpenPersisted) params.onOpenPersisted();
    if (params.singleSurface) params.onSetTemporary(true);
    params.onDismissSidebar();
    return true;
  }
  return false;
}

/** Handles Ctrl/Cmd+Shift+A in Writing Focus Mode or Tier 1 yielded-workbench state. */
export function runFocusShortcutAction(params: {
  focusActive: boolean;
  tier1WorkbenchYielded: boolean;
  focusModeWorkbenchOverride: boolean | null;
  agentPanelOpen: boolean;
  singleSurface: boolean;
  setTier1WorkbenchYielded: (yielded: boolean) => void;
  setDirectorOverlayOpen: (open: boolean) => void;
  setAgentPanelOpen: (open: boolean) => void;
  setFocusModeWorkbenchOverride: (override: boolean | null) => void;
  setTemporaryWorkbench: (next: boolean) => void;
}): void {
  if (!params.focusActive && params.tier1WorkbenchYielded) {
    params.setTier1WorkbenchYielded(false);
    params.setDirectorOverlayOpen(false);
    if (!params.agentPanelOpen) params.setAgentPanelOpen(true);
    if (params.singleSurface) params.setTemporaryWorkbench(true);
    return;
  }
  const nextOpen = params.focusModeWorkbenchOverride !== true;
  params.setFocusModeWorkbenchOverride(nextOpen);
  if (nextOpen && params.singleSurface) params.setTemporaryWorkbench(true);
}
