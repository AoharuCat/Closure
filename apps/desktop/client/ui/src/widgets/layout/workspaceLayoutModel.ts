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
): { layout: WorkspaceLayoutModel; yieldWritingChapters: boolean } {
  const autoCompact =
    isWritingPage && projectTreeOpen && availableWidth >= 1180 && availableWidth < 1680;
  const layout = deriveWorkspaceLayout(
    availableWidth,
    projectTreeOpen,
    projectTreeWidth,
    agentPanelOpen,
    agentPanelWidth,
    previous,
    navigationExpanded ?? (autoCompact ? false : null),
    isWritingPage && !autoCompact ? 196 : 0,
  );
  return { layout, yieldWritingChapters: autoCompact && layout.treeDocked };
}
