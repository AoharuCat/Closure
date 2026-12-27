import '../../shared/styles/layout/pages.css';
import '../../shared/styles/layout/statusbar.css';
import '../../shared/styles/layout/workspace-panes.css';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { SideNav } from '../../features/side-nav/SideNav';
import { ResizeHandle } from '../../shared/components/ResizeHandle';
import { PageSkeleton } from '../../shared/components/PageSkeleton';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { FadeRise, SlideIn } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { hasActiveBlockingModal } from '../../shared/store/modalStackStore';
import { ensureI18nDomains, useI18n } from '../../shared/i18n/useI18n';
import { useProjectTreeResize, useAgentPanelResize } from '../../shared/hooks/usePanelResize';
import { useBottomPanelLayout } from '../../features/bottom-panel/useBottomPanelLayout';
import { useAutoSave } from '../../shared/hooks/useAutoSave';
import { StatusBar } from '../../features/status-bar/StatusBar';
import { deriveWorkspaceLayout, type WorkspaceLayoutModel } from './workspaceLayoutModel';
import { useSidebarMotion } from './useSidebarMotion';
import type { SidebarPanel } from '../../shared/store/types';
import { WorkspaceProjectScope } from './WorkspaceProjectScope';
import { WorkspaceMainStage } from './WorkspaceMainStage';
import { WorkbenchRail } from './WorkbenchRail';
import type { ManuscriptInspectionOrigin } from '../../shared/store/writingPageSlice';
import { isSandboxShowcaseProject, useTourStore } from '../../features/tour/tourStore';
import { TOUR_STEPS } from '../../features/tour/tourSteps';

const AgentPanel = lazy(async () => {
  const [, m] = await Promise.all([
    import('../../features/agent-panel/agent-panel-core.css'),
    import('../../features/agent-panel/AgentPanel'),
  ]);
  return { default: m.AgentPanel };
});
const BottomPanel = lazy(() =>
  import('../../features/bottom-panel/BottomPanel').then((m) => ({ default: m.BottomPanel })),
);
const ShowcaseSandboxBanner = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['guide']),
    import('../../features/tour/ShowcaseSandboxBanner'),
  ]);
  return { default: m.ShowcaseSandboxBanner };
});
const SpotlightTourOverlay = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['guide']),
    import('../../features/tour/SpotlightTourOverlay'),
  ]);
  return { default: m.SpotlightTourOverlay };
});
const ProjectTree = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../features/project-tree/ProjectTree'),
  ]);
  return { default: m.ProjectTree };
});
const SearchPanel = lazy(() =>
  import('../../features/search-panel/SearchPanel').then((m) => ({ default: m.SearchPanel })),
);
const TimelinePanel = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['world']),
    import('../../shared/styles/editor/timeline.css'),
    import('../../features/timeline/TimelinePanel'),
  ]);
  return { default: m.TimelinePanel };
});

export function WorkspaceLayout() {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  return (
    <WorkspaceProjectScope projectPath={projectPath}>
      <WorkspaceContent />
    </WorkspaceProjectScope>
  );
}

function WorkspaceContent() {
  const {
    isWritingPage,
    navigationExpanded,
    setNavigationExpanded,
    projectTreeOpen,
    setProjectTreeOpen,
    projectTreeWidth,
    sidebarRevealSeq,
    activeSidebarPanel,
    agentPanelOpen,
    agentPanelWidth,
    agentExpanded,
    setAgentExpanded,
    toggleAgentPanel,
    setAgentPanelOpen,
    setActiveSidebarPanel,
    hasOpenFiles,
    mainView,
    activeFilePath,
    bottomPanelOpen,
    resolvedLocale,
    currentProject,
  } = useAppStore(
    useShallow((s) => ({
      isWritingPage: s.activePage === 'writing' && s.mainView === 'page',
      navigationExpanded: s.navigationExpanded,
      setNavigationExpanded: s.setNavigationExpanded,
      projectTreeOpen: s.projectTreeOpen,
      setProjectTreeOpen: s.setProjectTreeOpen,
      projectTreeWidth: s.projectTreeWidth,
      sidebarRevealSeq: s.sidebarRevealSeq,
      activeSidebarPanel: s.activeSidebarPanel,
      agentPanelOpen: s.agentPanelOpen,
      agentPanelWidth: s.agentPanelWidth,
      agentExpanded: s.agentExpanded,
      setAgentExpanded: s.setAgentExpanded,
      toggleAgentPanel: s.toggleAgentPanel,
      setAgentPanelOpen: s.setAgentPanelOpen,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
      hasOpenFiles: s.openFiles.length > 0,
      mainView: s.mainView,
      activeFilePath: s.activeFilePath,
      bottomPanelOpen: s.bottomPanelOpen,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
    })),
  );
  const projectPath = currentProject?.path;
  const isSandboxShowcase = isSandboxShowcaseProject(currentProject);

  const { t } = useI18n(resolvedLocale);
  const handleTreeResize = useProjectTreeResize();
  const handleAgentResize = useAgentPanelResize();
  const bp = useBottomPanelLayout();
  useAutoSave();
  const tourActive = useTourStore((s) => s.active);
  const tourStepIndex = useTourStore((s) => s.stepIndex);
  const spotlightTourActive = tourActive && (currentProject === null || isSandboxShowcase);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  );
  const [temporaryWorkbench, setTemporaryWorkbench] = useState(false);
  const manuscriptBookmark = useAppStore((s) => s.manuscriptInspection ?? s.savedManuscriptReturn);
  const manuscriptRequest = useAppStore((s) => s.manuscriptInspectionRequest);
  const manuscriptSurface = useRef<{ origin: ManuscriptInspectionOrigin; visible: boolean } | null>(
    null,
  );
  const [sidebarOverlayOpen, setSidebarOverlayOpen] = useState(false);
  const [workbenchMounted, setWorkbenchMounted] = useState(agentPanelOpen);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const workbenchPaneRef = useRef<HTMLDivElement>(null);
  const workbenchRailRef = useRef<HTMLButtonElement>(null);
  const workbenchFocusTarget = useRef<'rail' | 'pane' | null>(null);
  useEffect(() => {
    if (agentPanelOpen) setWorkbenchMounted(true);
  }, [agentPanelOpen]);
  useEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    const measure = () =>
      setAvailableWidth(element.getBoundingClientRect().width || window.innerWidth);
    measure();
    window.addEventListener('resize', measure);
    if (typeof ResizeObserver === 'undefined') {
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver((entries) =>
      setAvailableWidth(entries[0]?.contentRect.width || window.innerWidth),
    );
    observer.observe(element);
    return () => {
      window.removeEventListener('resize', measure);
      observer.disconnect();
    };
  }, []);
  const writingExtraFloor = isWritingPage ? 196 : 0;
  const previousLayoutRef = useRef<WorkspaceLayoutModel | null>(null);
  const layout = deriveWorkspaceLayout(
    availableWidth,
    projectTreeOpen,
    projectTreeWidth,
    agentPanelOpen,
    agentPanelWidth,
    previousLayoutRef.current,
    navigationExpanded,
    writingExtraFloor,
  );
  const { singleSurface } = layout;
  useEffect(() => {
    previousLayoutRef.current = layout;
  });
  useEffect(() => {
    if (!singleSurface) setTemporaryWorkbench(false);
  }, [singleSurface]);

  useEffect(() => {
    if (tourActive && singleSurface) {
      setTemporaryWorkbench(Boolean(TOUR_STEPS[tourStepIndex]?.agentPanelOpen));
    }
  }, [tourActive, tourStepIndex, singleSurface]);

  useLayoutEffect(() => {
    const previous = manuscriptSurface.current;
    if (
      manuscriptBookmark &&
      isWritingPage &&
      manuscriptRequest === manuscriptBookmark.origin.acceptedRequest &&
      manuscriptBookmark.origin.isCurrent() &&
      manuscriptBookmark.origin.returnIsCurrent?.()
    ) {
      // Keep the original panel mounted; only its temporary narrow surface yields to the manuscript.
      if (previous?.origin !== manuscriptBookmark.origin) {
        manuscriptSurface.current = {
          origin: manuscriptBookmark.origin,
          visible: singleSurface && temporaryWorkbench,
        };
        setTemporaryWorkbench(false);
      }
      return;
    }
    manuscriptSurface.current = null;
    if (
      singleSurface &&
      previous?.visible &&
      previous.origin.returnRequested &&
      manuscriptRequest === previous.origin.returnRequest &&
      useAppStore.getState().activePage === previous.origin.activePage &&
      mainView === previous.origin.mainView &&
      previous.origin.isCurrent()
    )
      setTemporaryWorkbench(true);
  }, [
    singleSurface,
    manuscriptBookmark,
    manuscriptRequest,
    isWritingPage,
    mainView,
    temporaryWorkbench,
  ]);

  const prevSidebarRef = useRef<{
    projectPath: string | undefined;
    open: boolean;
    docked: boolean;
    revealSeq: number;
  }>({
    projectPath,
    open: projectTreeOpen,
    docked: layout.treeDocked,
    revealSeq: sidebarRevealSeq,
  });
  useLayoutEffect(() => {
    const prev = prevSidebarRef.current;
    const sameProject = prev.projectPath === projectPath;
    if (!sameProject || !projectTreeOpen || layout.treeDocked) {
      setSidebarOverlayOpen(false);
    } else if ((prev.open && prev.docked) || sidebarRevealSeq !== prev.revealSeq) {
      setSidebarOverlayOpen(true);
    }
    prevSidebarRef.current = {
      projectPath,
      open: projectTreeOpen,
      docked: layout.treeDocked,
      revealSeq: sidebarRevealSeq,
    };
  }, [projectPath, projectTreeOpen, layout.treeDocked, sidebarRevealSeq]);

  useEffect(() => {
    if (mainView === 'files' && hasOpenFiles) setTemporaryWorkbench(false);
  }, [mainView, hasOpenFiles, activeFilePath]);
  const selectSidebar = useCallback(
    (panel: SidebarPanel) => setActiveSidebarPanel(panel),
    [setActiveSidebarPanel],
  );
  const closeSidebarOverlay = useCallback(() => {
    setSidebarOverlayOpen(false);
    setProjectTreeOpen(false);
  }, [setProjectTreeOpen]);

  const isExpanded = agentExpanded && agentPanelOpen;
  const showWorkbench =
    isExpanded || (layout.singleSurface && agentPanelOpen && temporaryWorkbench);
  const sidebarDocked = projectTreeOpen && layout.treeDocked;
  const sidebarVisible = sidebarDocked || (projectTreeOpen && sidebarOverlayOpen);
  const sidebarMotion = useSidebarMotion(
    sidebarDocked,
    projectTreeOpen,
    sidebarRef,
    'closure-workspace-sidebar-',
  );
  const sidebarClosing = sidebarMotion === 'closing';
  const sidebarAsDocked = sidebarDocked || sidebarClosing;
  const sidebarOverlayVisible = !sidebarAsDocked && sidebarVisible;
  const dismissSidebarOverlay = useCallback(
    () => (sidebarOverlayVisible ? closeSidebarOverlay() : setSidebarOverlayOpen(false)),
    [sidebarOverlayVisible, closeSidebarOverlay],
  );
  const toggleWorkbenchSurface = useCallback(() => {
    if (!layout.singleSurface) {
      toggleAgentPanel();
      return;
    }
    if (!agentPanelOpen) setAgentPanelOpen(true);
    setTemporaryWorkbench((visible) => !visible);
    dismissSidebarOverlay();
  }, [
    layout.singleSurface,
    toggleAgentPanel,
    agentPanelOpen,
    setAgentPanelOpen,
    dismissSidebarOverlay,
  ]);
  const expandWorkbenchSurface = useCallback(() => {
    if (!agentPanelOpen) setAgentPanelOpen(true);
    setAgentExpanded(true);
    if (layout.singleSurface) setTemporaryWorkbench(true);
    dismissSidebarOverlay();
  }, [
    agentPanelOpen,
    setAgentPanelOpen,
    setAgentExpanded,
    layout.singleSurface,
    dismissSidebarOverlay,
  ]);
  const toggleWorkbenchExpandedSurface = useCallback(
    () => (agentPanelOpen && agentExpanded ? setAgentExpanded(false) : expandWorkbenchSurface()),
    [agentPanelOpen, agentExpanded, setAgentExpanded, expandWorkbenchSurface],
  );
  const handleSelectPage = useCallback(() => {
    if (agentExpanded) setAgentExpanded(false);
    setTemporaryWorkbench(false);
    dismissSidebarOverlay();
  }, [agentExpanded, setAgentExpanded, dismissSidebarOverlay]);
  const handleToggleNavigation = useCallback(
    () => setNavigationExpanded(layout.navWidth <= 48),
    [setNavigationExpanded, layout.navWidth],
  );
  useEffect(() => {
    if (!sidebarOverlayVisible) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (hasActiveBlockingModal()) return;
      event.preventDefault();
      setSidebarOverlayOpen(false);
      setProjectTreeOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [sidebarOverlayVisible, setProjectTreeOpen]);
  const navMotion = useSidebarMotion(!layout.drawerNavigation, navigationExpanded ?? true, bodyRef);
  const workbenchVisible = agentPanelOpen && (showWorkbench || !layout.singleSurface);
  const workbenchMotion = useSidebarMotion(
    !isExpanded && !layout.singleSurface && agentPanelOpen,
    agentPanelOpen,
    workbenchPaneRef,
    'closure-workspace-agent-',
  );
  const workbenchClosing = workbenchMotion === 'closing';
  const workbenchExpandMotion = useSidebarMotion(
    isExpanded,
    isExpanded,
    workbenchPaneRef,
    'closure-workspace-workbench-',
  );
  useLayoutEffect(() => {
    const target = workbenchFocusTarget.current;
    if (target === 'rail' && !workbenchVisible) workbenchRailRef.current?.focus();
    if (target === 'pane' && workbenchVisible) workbenchPaneRef.current?.focus();
    workbenchFocusTarget.current = null;
  }, [workbenchVisible]);

  const sidebarTrackWidth = sidebarDocked ? projectTreeWidth + 4 : 0;
  const bodyStyle = {
    gridTemplateColumns: `${layout.navWidth}px ${sidebarTrackWidth}px minmax(0, 1fr)`,
    '--workspace-nav-width': `${layout.navWidth}px`,
    '--closure-sidebar-width': `${sidebarTrackWidth}px`,
  } as CSSProperties;

  return (
    <div className="workspace-shell">
      {isSandboxShowcase && (
        <Suspense fallback={null}>
          <ShowcaseSandboxBanner />
        </Suspense>
      )}
      <div
        ref={bodyRef}
        className={`workspace-body${sidebarMotion !== 'idle' || navMotion !== 'idle' ? ' workspace-body--sidebar-motion' : ''}`}
        style={bodyStyle}
      >
        <SideNav
          labelled={layout.navWidth > 48}
          drawer={layout.drawerNavigation}
          motionPhase={navMotion}
          sidebarVisible={sidebarVisible}
          workbenchVisible={workbenchVisible}
          mainVisible={!showWorkbench}
          onSelectPage={handleSelectPage}
          onSelectSidebar={selectSidebar}
          onToggleWorkbench={toggleWorkbenchSurface}
          onToggleWorkbenchExpanded={toggleWorkbenchExpandedSurface}
          onExpandWorkbench={expandWorkbenchSurface}
          onToggleNavigation={handleToggleNavigation}
        />
        {sidebarOverlayVisible && (
          <div
            className="workspace-sidebar-backdrop"
            aria-hidden="true"
            onClick={closeSidebarOverlay}
          />
        )}
        {(projectTreeOpen || sidebarClosing) && (
          <div
            ref={sidebarRef}
            className={`workspace-sidebar${sidebarAsDocked ? ' workspace-sidebar--docked' : sidebarVisible ? ' workspace-sidebar--overlay closure-acrylic' : ' workspace-sidebar--hidden'}${sidebarMotion !== 'idle' ? ` workspace-sidebar--${sidebarMotion}` : ''}`}
            data-sidebar-mode={sidebarAsDocked ? 'docked' : sidebarVisible ? 'overlay' : 'hidden'}
            data-sidebar-panel={activeSidebarPanel}
            style={
              sidebarAsDocked
                ? ({ '--sidebar-content-width': `${projectTreeWidth}px` } as CSSProperties)
                : { width: projectTreeWidth }
            }
            aria-hidden={!sidebarVisible}
            inert={!sidebarVisible}
          >
            <ErrorBoundary surfaceName="sidebar" resetKeys={[projectPath, activeSidebarPanel]}>
              <Suspense fallback={<PageSkeleton variant="sidebar" />}>
                <FadeRise key={`sidebar:${activeSidebarPanel}`} distance={4}>
                  <div className="workspace-sidebar-view">
                    {activeSidebarPanel === 'timeline' ? (
                      <TimelinePanel />
                    ) : activeSidebarPanel === 'search' ? (
                      <SearchPanel />
                    ) : (
                      <ProjectTree />
                    )}
                  </div>
                </FadeRise>
              </Suspense>
            </ErrorBoundary>
            {sidebarDocked && (
              <ResizeHandle onResize={handleTreeResize} aria-label={t('workspace.resizeSidebar')} />
            )}
            {!sidebarDocked && sidebarVisible && (
              <Button
                className="workspace-sidebar-close"
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('workspace.closeSidebar')}
                onClick={closeSidebarOverlay}
              />
            )}
          </div>
        )}
        <div className={`workspace-row${isExpanded ? ' workspace-row--expanded' : ''}`}>
          {layout.singleSurface && showWorkbench && !isExpanded && (
            <Button
              className="workspace-return-button"
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="back" />}
              onClick={() => {
                workbenchFocusTarget.current = 'rail';
                setTemporaryWorkbench(false);
              }}
            >
              {t('nav.backToMain')}
            </Button>
          )}
          <div
            id="main-content"
            tabIndex={-1}
            className={`workspace-main closure-layer${showWorkbench ? ' workspace-main--temporarily-hidden' : ''}${workbenchExpandMotion === 'closing' ? ' workspace-main--unexpanding' : ''}`}
            aria-hidden={showWorkbench || isExpanded}
            inert={showWorkbench || isExpanded}
            style={{
              display: isExpanded ? 'none' : 'flex',
              flexDirection: 'column',
              flex: 1,
              minWidth: 0,
              position: 'relative',
            }}
          >
            <WorkspaceMainStage isExpanded={isExpanded} />
            <SlideIn
              visible={!isExpanded && bottomPanelOpen}
              unmountOnExit
              from="down"
              distance={16}
            >
              <div
                className={`closure-bottom-panel-host${bp.maximized ? ' closure-bottom-panel-host--maximized' : ''}`}
                style={
                  {
                    '--closure-bottom-panel-height': `${bp.bottomPanelHeight}px`,
                  } as CSSProperties
                }
                data-closing={!isExpanded && bottomPanelOpen ? undefined : 'true'}
                inert={isExpanded || !bottomPanelOpen || undefined}
                aria-hidden={isExpanded || !bottomPanelOpen || undefined}
              >
                {!bp.maximized && (
                  <ResizeHandle
                    direction="vertical"
                    onResize={bp.handleResize}
                    aria-label={t('bottomPanel.resizeHandle')}
                  />
                )}
                <ErrorBoundary surfaceName="bottom-panel" resetKeys={[projectPath]}>
                  <Suspense fallback={null}>
                    <BottomPanel />
                  </Suspense>
                </ErrorBoundary>
              </div>
            </SlideIn>
          </div>
          {!isExpanded && !showWorkbench && workbenchVisible && (
            <Tooltip label={t('workspace.foldWorkbench')} placement="left">
              <Button
                appearance="subtle"
                className={`agent-side-tab closure-glass${agentPanelOpen ? ' is-open' : ''}`}
                onClick={() => {
                  workbenchFocusTarget.current = 'rail';
                  toggleWorkbenchSurface();
                }}
                aria-label={t('workspace.foldWorkbench')}
                icon={<FluentIcon name="chevronRight" />}
              />
            </Tooltip>
          )}
          {!workbenchVisible && (
            <WorkbenchRail
              buttonRef={workbenchRailRef}
              onOpen={() => {
                workbenchFocusTarget.current = 'pane';
                toggleWorkbenchSurface();
              }}
            />
          )}
          {(agentPanelOpen || workbenchMounted) && (
            <>
              {agentPanelOpen && !isExpanded && !layout.singleSurface && (
                <ResizeHandle
                  onResize={handleAgentResize}
                  aria-label={t('workspace.resizeWorkbench')}
                />
              )}
              <div
                ref={workbenchPaneRef}
                tabIndex={-1}
                role="complementary"
                aria-label={t('workspace.agentPanel')}
                className={`workspace-agent-pane${isExpanded ? ' workspace-workbench-dominant' : ''}${!workbenchVisible && !workbenchClosing ? (layout.singleSurface ? ' workspace-agent-pane--temporarily-hidden' : ' workspace-agent-pane--collapsed') : ''}${workbenchMotion !== 'idle' ? ` workspace-agent-pane--motion workspace-agent-pane--${workbenchMotion}` : ''}${workbenchExpandMotion === 'opening' ? ' workspace-agent-pane--expanding' : workbenchExpandMotion === 'closing' && workbenchVisible ? ' workspace-agent-pane--unexpanding' : ''}`}
                aria-hidden={!workbenchVisible}
                inert={!workbenchVisible}
                style={
                  isExpanded || layout.singleSurface
                    ? ({
                        flex: '1 1 0',
                        minWidth: 0,
                        '--agent-content-width': `${layout.agentWidth}px`,
                        '--closure-right-pane-width': `${layout.agentWidth}px`,
                      } as CSSProperties)
                    : ({
                        width: agentPanelOpen || workbenchClosing ? layout.agentWidth : 0,
                        flexShrink: 0,
                        '--agent-content-width': `${layout.agentWidth}px`,
                        '--closure-right-pane-width': agentPanelOpen
                          ? `${layout.agentWidth}px`
                          : '0px',
                      } as CSSProperties)
                }
              >
                <ErrorBoundary surfaceName="agent-panel" resetKeys={[projectPath]}>
                  <Suspense fallback={null}>
                    <AgentPanel panelVisible={workbenchVisible} />
                  </Suspense>
                </ErrorBoundary>
              </div>
            </>
          )}
        </div>
      </div>
      <StatusBar />
      {spotlightTourActive && (
        <Suspense fallback={null}>
          <SpotlightTourOverlay />
        </Suspense>
      )}
    </div>
  );
}
