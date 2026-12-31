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
import { useConfirmStore } from '../../shared/store/confirmStore';
import { ensureI18nDomains, useI18n } from '../../shared/i18n/useI18n';
import { useProjectTreeResize, useAgentPanelResize } from '../../shared/hooks/usePanelResize';
import { useBottomPanelLayout } from '../../features/bottom-panel/useBottomPanelLayout';
import { useAutoSave } from '../../shared/hooks/useAutoSave';
import { StatusBar } from '../../features/status-bar/StatusBar';
import {
  bindFocusWorkbenchKeyListener,
  bindSidebarOverlayEscape,
  buildAgentPaneStyle,
  buildWorkspaceBodyStyle,
  observeElementWidth,
  resolveAgentPaneClass,
  resolveEffectiveAgentPanelOpen,
  resolveManuscriptWorkbenchTransition,
  resolveSidebarOverlayTransition,
  resolveSidebarPaneClass,
  resolveWritingSidebarLayout,
  runFocusShortcutAction,
  runWorkbenchFocusToggle,
  selectWorkspaceLayoutState,
  type WorkspaceLayoutModel,
} from './workspaceLayoutModel';
import { useSidebarMotion } from './useSidebarMotion';
import { useWorkbenchFocus } from './useWorkbenchFocus';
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
  const s = useAppStore(useShallow(selectWorkspaceLayoutState));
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
  } = s;
  const projectPath = currentProject?.path;
  const isSandboxShowcase = isSandboxShowcaseProject(currentProject);
  const focusActive = isWritingPage && s.writingFocusMode;
  const effectiveAgentPanelOpen = resolveEffectiveAgentPanelOpen({
    isWritingPage,
    writingFocusMode: s.writingFocusMode,
    focusModeWorkbenchOverride: s.focusModeWorkbenchOverride,
    tier1WorkbenchYielded: s.tier1WorkbenchYielded,
    agentPanelOpen,
  });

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
  const [workbenchMounted, setWorkbenchMounted] = useState(
    agentPanelOpen || effectiveAgentPanelOpen,
  );
  const prevRawAgentOpenRef = useRef(agentPanelOpen);
  const sidebarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (agentPanelOpen || effectiveAgentPanelOpen) setWorkbenchMounted(true);
    const wasOpen = prevRawAgentOpenRef.current;
    prevRawAgentOpenRef.current = agentPanelOpen;
    if (!wasOpen && agentPanelOpen && s.tier1WorkbenchYielded) s.setTier1WorkbenchYielded(false);
    if (!isWritingPage && s.focusModeWorkbenchOverride !== null)
      s.setFocusModeWorkbenchOverride(null);
    if (!isWritingPage && s.tier1WorkbenchYielded) s.setTier1WorkbenchYielded(false);
  }, [agentPanelOpen, effectiveAgentPanelOpen, isWritingPage, s]);
  useEffect(
    () =>
      observeElementWidth(bodyRef.current, (next) =>
        setAvailableWidth((prev) => (prev === next ? prev : next)),
      ),
    [],
  );
  const previousLayoutRef = useRef<WorkspaceLayoutModel | null>(null);
  const { layout, yieldWritingChapters } = resolveWritingSidebarLayout(
    availableWidth,
    isWritingPage,
    projectTreeOpen,
    projectTreeWidth,
    effectiveAgentPanelOpen,
    agentPanelWidth,
    previousLayoutRef.current,
    navigationExpanded,
    focusActive,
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
    const next = resolveManuscriptWorkbenchTransition({
      previous: manuscriptSurface.current,
      bookmark: manuscriptBookmark,
      isWritingPage,
      manuscriptRequest,
      singleSurface,
      temporaryWorkbench,
      activePage: useAppStore.getState().activePage,
      mainView,
    });
    manuscriptSurface.current = next.nextSurface;
    if (next.nextTemporaryWorkbench !== undefined) {
      setTemporaryWorkbench(next.nextTemporaryWorkbench);
    }
  }, [
    singleSurface,
    manuscriptBookmark,
    manuscriptRequest,
    isWritingPage,
    mainView,
    temporaryWorkbench,
  ]);

  const prevSidebarRef = useRef({
    projectPath,
    open: projectTreeOpen,
    docked: layout.treeDocked,
    revealSeq: sidebarRevealSeq,
  });
  useLayoutEffect(() => {
    const next = {
      projectPath,
      open: projectTreeOpen,
      docked: layout.treeDocked,
      revealSeq: sidebarRevealSeq,
    };
    const overlay = resolveSidebarOverlayTransition({ prev: prevSidebarRef.current, next });
    if (overlay !== undefined) setSidebarOverlayOpen(overlay);
    prevSidebarRef.current = next;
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

  const isExpanded = agentExpanded && effectiveAgentPanelOpen;
  const showWorkbench =
    isExpanded || (layout.singleSurface && effectiveAgentPanelOpen && temporaryWorkbench);
  const workbenchVisible = effectiveAgentPanelOpen && (showWorkbench || !layout.singleSurface);
  const wbFocus = useWorkbenchFocus(workbenchVisible);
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
    if (
      runWorkbenchFocusToggle({
        focusActive,
        isWritingPage,
        agentPanelOpen,
        singleSurface: layout.singleSurface,
        focus: s,
        onPrepareCollapse: wbFocus.prepareCollapse,
        onTogglePersisted: toggleAgentPanel,
        onOpenPersisted: () => setAgentPanelOpen(true),
        onSetTemporary: setTemporaryWorkbench,
        onDismissSidebar: dismissSidebarOverlay,
      })
    )
      return;
    if (!layout.singleSurface) {
      if (effectiveAgentPanelOpen) wbFocus.prepareCollapse();
      toggleAgentPanel();
      return;
    }
    if (!agentPanelOpen) setAgentPanelOpen(true);
    setTemporaryWorkbench((v) => (v && wbFocus.prepareCollapse(), !v));
    dismissSidebarOverlay();
  }, [
    focusActive,
    s,
    layout.singleSurface,
    effectiveAgentPanelOpen,
    dismissSidebarOverlay,
    wbFocus.prepareCollapse,
  ]);
  const expandWorkbenchSurface = useCallback(() => {
    if (focusActive) s.setFocusModeWorkbenchOverride(true);
    else {
      if (s.tier1WorkbenchYielded) s.setTier1WorkbenchYielded(false);
      if (!agentPanelOpen) setAgentPanelOpen(true);
    }
    setAgentExpanded(true);
    if (layout.singleSurface) setTemporaryWorkbench(true);
    dismissSidebarOverlay();
  }, [focusActive, s, layout.singleSurface, dismissSidebarOverlay]);
  const toggleWorkbenchExpandedSurface = useCallback(
    () =>
      effectiveAgentPanelOpen && agentExpanded ? setAgentExpanded(false) : expandWorkbenchSurface(),
    [effectiveAgentPanelOpen, agentExpanded, setAgentExpanded, expandWorkbenchSurface],
  );
  const handleSelectPage = useCallback(() => {
    if (agentExpanded) setAgentExpanded(false);
    setTemporaryWorkbench(false);
    dismissSidebarOverlay();
  }, [agentExpanded, setAgentExpanded, dismissSidebarOverlay]);
  const handleToggleNavigation = () => setNavigationExpanded(layout.navWidth <= 48);
  useEffect(() => {
    if (!sidebarOverlayVisible) return;
    return bindSidebarOverlayEscape({
      isBlocked: hasActiveBlockingModal,
      onDismiss: () => {
        setSidebarOverlayOpen(false);
        setProjectTreeOpen(false);
      },
    });
  }, [sidebarOverlayVisible, setProjectTreeOpen]);
  useEffect(() => {
    if (!focusActive && !(isWritingPage && s.tier1WorkbenchYielded)) return;
    return bindFocusWorkbenchKeyListener({
      isBlocked: () => useConfirmStore.getState().confirmOpen || hasActiveBlockingModal(),
      onToggle: () =>
        runFocusShortcutAction({
          focusActive,
          tier1WorkbenchYielded: s.tier1WorkbenchYielded,
          focusModeWorkbenchOverride: s.focusModeWorkbenchOverride,
          agentPanelOpen,
          singleSurface: layout.singleSurface,
          setTier1WorkbenchYielded: s.setTier1WorkbenchYielded,
          setDirectorOverlayOpen: s.setDirectorOverlayOpen,
          setAgentPanelOpen,
          setFocusModeWorkbenchOverride: s.setFocusModeWorkbenchOverride,
          setTemporaryWorkbench,
        }),
    });
  }, [focusActive, isWritingPage, agentPanelOpen, s, layout.singleSurface]);
  const navMotion = useSidebarMotion(!layout.drawerNavigation, navigationExpanded ?? true, bodyRef);
  const workbenchMotion = useSidebarMotion(
    !isExpanded && !layout.singleSurface && effectiveAgentPanelOpen,
    effectiveAgentPanelOpen,
    wbFocus.paneRef,
    'closure-workspace-agent-',
  );
  const workbenchClosing = workbenchMotion === 'closing';
  const workbenchExpandMotion = useSidebarMotion(
    isExpanded,
    isExpanded,
    wbFocus.paneRef,
    'closure-workspace-workbench-',
  );

  const bodyStyle = buildWorkspaceBodyStyle(
    layout.navWidth,
    sidebarDocked ? projectTreeWidth + 4 : 0,
  ) as CSSProperties;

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
        data-writing-chapters-yield={yieldWritingChapters ? 'true' : undefined}
        data-writing-focus-mode={focusActive ? 'true' : undefined}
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
            className={resolveSidebarPaneClass(sidebarAsDocked, sidebarVisible, sidebarMotion)}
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
                wbFocus.targetRef.current = 'rail';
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
                className={`agent-side-tab closure-glass${effectiveAgentPanelOpen ? ' is-open' : ''}`}
                onClick={(event) =>
                  wbFocus.foldFromButton(event.currentTarget, toggleWorkbenchSurface)
                }
                aria-label={t('workspace.foldWorkbench')}
                icon={<FluentIcon name="chevronRight" />}
              />
            </Tooltip>
          )}
          {!workbenchVisible && (
            <WorkbenchRail
              buttonRef={wbFocus.railRef}
              onOpen={() => {
                wbFocus.targetRef.current = 'pane';
                toggleWorkbenchSurface();
              }}
            />
          )}
          {(agentPanelOpen || effectiveAgentPanelOpen || workbenchMounted) && (
            <>
              {effectiveAgentPanelOpen && !isExpanded && !layout.singleSurface && (
                <ResizeHandle
                  onResize={handleAgentResize}
                  aria-label={t('workspace.resizeWorkbench')}
                />
              )}
              <div
                ref={wbFocus.paneRef}
                tabIndex={-1}
                role="complementary"
                aria-label={t('workspace.agentPanel')}
                className={resolveAgentPaneClass({
                  isExpanded,
                  workbenchVisible,
                  workbenchClosing,
                  singleSurface: layout.singleSurface,
                  workbenchMotion,
                  workbenchExpandMotion,
                })}
                aria-hidden={!workbenchVisible}
                inert={!workbenchVisible}
                style={
                  buildAgentPaneStyle({
                    isExpanded,
                    singleSurface: layout.singleSurface,
                    agentWidth: layout.agentWidth,
                    effectiveAgentPanelOpen,
                  }) as CSSProperties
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
