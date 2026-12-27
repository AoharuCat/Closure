import {
  lazy,
  memo,
  startTransition,
  Suspense,
  useEffect,
  useState,
  type CSSProperties,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { PageSkeleton } from '../../shared/components/PageSkeleton';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import { ContentTransition } from '../../shared/components/motion';
import { useAppStore, type ActivePage } from '../../shared/store/appStore';
import { CraftPage, DeconPage, MaterialsPage } from '../../pages/home/globalPagesLazy';
import {
  isTestEnvironment,
  loadAssetsPanel,
  loadAtlasWorkspace,
  loadCharacterGraphWorkspace,
  loadFileEditor,
  loadFileTabBar,
  loadImageGenEditor,
  loadOutlineEditor,
  loadOverviewPage,
  loadSettingPage,
  loadSplitFileEditor,
  loadStructurePage,
  loadWorldSandboxPage,
  loadWritingPage,
  loadWritingRulesPage,
  preloadWorkspacePage,
  scheduleIdlePagePreload,
} from './pagePreloader';

const WorldSandboxPage = lazy(loadWorldSandboxPage);
const OverviewPage = lazy(loadOverviewPage);
const OutlineEditor = lazy(loadOutlineEditor);
const ImageGenEditor = lazy(loadImageGenEditor);
const AssetsPanel = lazy(loadAssetsPanel);
const StructurePage = lazy(loadStructurePage);
const SettingPage = lazy(loadSettingPage);
const CharacterGraphWorkspace = lazy(loadCharacterGraphWorkspace);
const AtlasWorkspace = lazy(loadAtlasWorkspace);
const WritingPage = lazy(loadWritingPage);
const WritingRulesPage = lazy(loadWritingRulesPage);
const FileTabBar = lazy(loadFileTabBar);
const FileEditor = lazy(loadFileEditor);
const SplitFileEditor = lazy(loadSplitFileEditor);

type KeepAliveHeavyPage = 'structure' | 'character_graph' | 'world_sandbox';
const KEEP_ALIVE_HEAVY_PAGES = new Set<ActivePage>([
  'structure',
  'character_graph',
  'world_sandbox',
]);
const MAX_KEEP_ALIVE_PAGES = 3;

function isKeepAliveHeavyPage(page: ActivePage): page is KeepAliveHeavyPage {
  return KEEP_ALIVE_HEAVY_PAGES.has(page);
}

function renderKeepAlivePage(page: KeepAliveHeavyPage, isActive: boolean) {
  switch (page) {
    case 'structure':
      return <StructurePage isActive={isActive} />;
    case 'character_graph':
      return <CharacterGraphWorkspace isActive={isActive} />;
    case 'world_sandbox':
      return <WorldSandboxPage isActive={isActive} />;
  }
}

function touchLru(list: readonly KeepAliveHeavyPage[], page: KeepAliveHeavyPage) {
  const next = list.filter((p) => p !== page);
  next.push(page);
  return next.length > MAX_KEEP_ALIVE_PAGES ? next.slice(next.length - MAX_KEEP_ALIVE_PAGES) : next;
}

const KEEP_ALIVE_VISIBLE_STYLE: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
};
const KEEP_ALIVE_HIDDEN_STYLE: CSSProperties = {
  display: 'none',
  flexDirection: 'column',
  flex: 1,
  minHeight: 0,
};

export interface WorkspaceMainStageProps {
  isExpanded: boolean;
}

/**
 * Isolated main-stage subscriber: owns `activePage`, 2-phase non-blocking page switching
 * (Frame 1 instant skeleton or warm keep-alive flip; Frame 2 post-paint async mount),
 * idle chunk preloading, and bounded LRU keep-alive for heavy surfaces.
 */
export const WorkspaceMainStage = memo(function WorkspaceMainStage({
  isExpanded,
}: WorkspaceMainStageProps) {
  const {
    activePage,
    hasOpenFiles,
    mainView,
    splitDirection,
    splitFilePath,
    activeFilePath,
    setSplit,
    projectPath,
    projectWorktreeRevision,
  } = useAppStore(
    useShallow((s) => ({
      activePage: s.activePage,
      hasOpenFiles: s.openFiles.length > 0,
      mainView: s.mainView,
      splitDirection: s.splitDirection,
      splitFilePath: s.splitFilePath,
      activeFilePath: s.activeFilePath,
      setSplit: s.setSplit,
      projectPath: s.currentProject?.path,
      projectWorktreeRevision: s.projectWorktreeRevision,
    })),
  );

  const fastSyncMount = isTestEnvironment();
  const showFiles = mainView === 'files' && hasOpenFiles;
  const scopeKey = `${projectPath ?? ''}:${projectWorktreeRevision}`;
  const [keepAliveScope, setKeepAliveScope] = useState(scopeKey);
  const [atlasVisited, setAtlasVisited] = useState(
    () => !isExpanded && !showFiles && activePage === 'world_map',
  );
  const [lruHeavyPages, setLruHeavyPages] = useState<readonly KeepAliveHeavyPage[]>(() =>
    !isExpanded && !showFiles && isKeepAliveHeavyPage(activePage) ? [activePage] : [],
  );
  const [mountedPage, setMountedPage] = useState<ActivePage | null>(() =>
    isExpanded || showFiles ? null : activePage,
  );

  // Immediately drop all kept-alive surfaces when project or worktree revision changes.
  const scopeChanged = keepAliveScope !== scopeKey;
  const activeAtlasVisited = scopeChanged ? false : atlasVisited;
  const activeLruPages = scopeChanged ? [] : lruHeavyPages;
  const activeMountedPage = scopeChanged ? null : mountedPage;

  const isTargetWarm =
    activePage === 'world_map'
      ? activeAtlasVisited
      : isKeepAliveHeavyPage(activePage)
        ? activeLruPages.includes(activePage)
        : activeMountedPage === activePage;

  // Frame 1 (urgent, <8ms): if target is cold in real Chromium, paint <PageSkeleton /> immediately
  // rather than blocking Frame 1 or freezing on the old page.
  const pendingPage: ActivePage | null =
    !fastSyncMount && !isExpanded && !showFiles && !isTargetWarm ? activePage : null;

  // Schedule idle sequential preloading once per opened project.
  useEffect(() => scheduleIdlePagePreload(projectPath), [projectPath]);

  // Phase 2 (post-paint async mount): commit cold targets after Frame 1 paints.
  useEffect(() => {
    if (scopeChanged) {
      setKeepAliveScope(scopeKey);
      if (fastSyncMount) {
        const visiblePage = isExpanded || showFiles ? null : activePage;
        setAtlasVisited(visiblePage === 'world_map');
        setLruHeavyPages(visiblePage && isKeepAliveHeavyPage(visiblePage) ? [visiblePage] : []);
        setMountedPage(visiblePage);
      } else {
        setAtlasVisited(false);
        setLruHeavyPages([]);
        setMountedPage(null);
      }
      return;
    }

    if (fastSyncMount) {
      if (!isExpanded && !showFiles) {
        if (activePage === 'world_map') setAtlasVisited(true);
        if (isKeepAliveHeavyPage(activePage)) {
          setLruHeavyPages((prev) =>
            prev[prev.length - 1] === activePage ? prev : touchLru(prev, activePage),
          );
        }
      }
      const nextMounted = isExpanded || showFiles ? null : activePage;
      setMountedPage((prev) => (prev === nextMounted ? prev : nextMounted));
      return;
    }

    if (isExpanded || showFiles) {
      setMountedPage((prev) => (prev === null ? prev : null));
      return;
    }

    if (isTargetWarm) {
      if (isKeepAliveHeavyPage(activePage)) {
        setLruHeavyPages((prev) =>
          prev[prev.length - 1] === activePage ? prev : touchLru(prev, activePage),
        );
      }
      setMountedPage((prev) => (prev === activePage ? prev : activePage));
      return;
    }

    // Standard page unmounted while skeleton paints; clear mountedPage so cancelling back
    // to the previous standard page never falsely treats it as still mounted.
    setMountedPage((prev) => (prev === null ? prev : null));
    void preloadWorkspacePage(activePage);

    let cancelled = false;
    let timerId: number | null = null;
    const commitTarget = () => {
      timerId = null;
      if (cancelled) return;
      startTransition(() => {
        if (activePage === 'world_map') {
          setAtlasVisited(true);
        } else if (isKeepAliveHeavyPage(activePage)) {
          setLruHeavyPages((prev) =>
            prev[prev.length - 1] === activePage ? prev : touchLru(prev, activePage),
          );
        }
        setMountedPage(activePage);
      });
    };

    const rafId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      timerId = window.setTimeout(commitTarget, 0);
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [scopeChanged, scopeKey, fastSyncMount, activePage, isTargetWarm, isExpanded, showFiles]);

  const splitCollides =
    (splitDirection === 'horizontal' || splitDirection === 'vertical') &&
    splitFilePath !== null &&
    splitFilePath === activeFilePath;
  useEffect(() => {
    if (splitCollides) setSplit('none');
  }, [splitCollides, setSplit]);

  const atlasVisible = !pendingPage && activePage === 'world_map' && !showFiles && !isExpanded;
  const atlasMounted = fastSyncMount ? activeAtlasVisited || atlasVisible : activeAtlasVisited;
  const activeHeavyVisible =
    !pendingPage && !isExpanded && !showFiles && isKeepAliveHeavyPage(activePage);
  const mountedHeavyPages =
    fastSyncMount && activeHeavyVisible
      ? touchLru(activeLruPages, activePage as KeepAliveHeavyPage)
      : activeLruPages;
  const standardPage = fastSyncMount ? activePage : activeMountedPage;

  const renderPage = (page: ActivePage) => {
    switch (page) {
      case 'overview':
      case 'novel':
      case 'script':
        return (
          <div className="workspace-content workspace-content--flush">
            <OverviewPage />
          </div>
        );
      case 'outline':
        return (
          <div className="workspace-content workspace-content--flush">
            <OutlineEditor key={projectPath ?? ''} />
          </div>
        );
      case 'image_gen':
        return (
          <div className="workspace-panel-content">
            <ImageGenEditor />
          </div>
        );
      case 'setting':
        return (
          <div className="workspace-panel-content">
            <SettingPage />
          </div>
        );
      case 'assets':
        return (
          <div className="workspace-panel-content">
            <AssetsPanel />
          </div>
        );
      case 'materials':
        return (
          <div className="workspace-panel-content">
            <MaterialsPage />
          </div>
        );
      case 'craft':
        return (
          <div className="workspace-panel-content">
            <CraftPage />
          </div>
        );
      case 'decon':
        return (
          <div className="workspace-panel-content">
            <DeconPage />
          </div>
        );
      case 'writing':
        return (
          <div className="workspace-content workspace-content--flush">
            <WritingPage />
          </div>
        );
      case 'writing_rules':
        return (
          <div className="workspace-content workspace-content--flush">
            <WritingRulesPage key={projectPath ?? 'no-project'} />
          </div>
        );
      default:
        return (
          <div className="workspace-panel-content">
            <OverviewPage />
          </div>
        );
    }
  };

  const renderStandardContent = () => {
    if (showFiles) {
      const hasSplit = splitDirection !== 'none' && splitFilePath && !splitCollides;
      return (
        <>
          <FileTabBar />
          <div
            className={`workspace-content workspace-content--flush workspace-split--${hasSplit ? splitDirection : 'none'}`}
            style={{ flex: 1, minWidth: 0 }}
          >
            <FileEditor />
            {hasSplit && <SplitFileEditor filePath={splitFilePath} />}
          </div>
        </>
      );
    }
    if (!standardPage) return <PageSkeleton variant="page" />;
    // Key includes projectWorktreeRevision so branch switches/restores remount draft-bearing pages cleanly.
    return (
      <ContentTransition
        transitionKey={`page:${scopeKey}:${standardPage}`}
        distance={0}
        className="workspace-stage-transition"
        style={KEEP_ALIVE_VISIBLE_STYLE}
      >
        {renderPage(standardPage)}
      </ContentTransition>
    );
  };

  return (
    <Suspense fallback={<PageSkeleton variant="page" />}>
      {atlasMounted && (
        <ContentTransition
          key={`world-map:${scopeKey}`}
          transitionKey={atlasVisible ? 'atlas-visible' : 'atlas-hidden'}
          active={atlasVisible}
          distance={0}
          className="workspace-content workspace-content--flush"
          style={atlasVisible ? KEEP_ALIVE_VISIBLE_STYLE : KEEP_ALIVE_HIDDEN_STYLE}
        >
          <ErrorBoundary
            surfaceName="atlas-workspace"
            resetKeys={[projectPath, projectWorktreeRevision]}
          >
            <Suspense fallback={<PageSkeleton variant="page" />}>
              <AtlasWorkspace />
            </Suspense>
          </ErrorBoundary>
        </ContentTransition>
      )}
      {mountedHeavyPages.map((page) => {
        const visible = !pendingPage && !isExpanded && !showFiles && activePage === page;
        return (
          <ContentTransition
            key={`keep-alive:${scopeKey}:${page}`}
            transitionKey={visible ? `${page}-visible` : `${page}-hidden`}
            active={visible}
            distance={0}
            className="workspace-panel-content"
            style={visible ? KEEP_ALIVE_VISIBLE_STYLE : KEEP_ALIVE_HIDDEN_STYLE}
          >
            <ErrorBoundary
              surfaceName={`main-page:${page}`}
              resetKeys={[projectPath, projectWorktreeRevision]}
            >
              <Suspense fallback={<PageSkeleton variant="page" />}>
                {renderKeepAlivePage(page, visible)}
              </Suspense>
            </ErrorBoundary>
          </ContentTransition>
        );
      })}
      {pendingPage !== null && (
        <div
          className="workspace-content workspace-content--flush"
          data-testid="workspace-page-skeleton"
          data-pending-page={pendingPage}
          style={KEEP_ALIVE_VISIBLE_STYLE}
        >
          <PageSkeleton variant="page" />
        </div>
      )}
      {!isExpanded && !pendingPage && !atlasVisible && !activeHeavyVisible && (
        <ErrorBoundary
          key={showFiles ? 'files' : (standardPage ?? activePage)}
          surfaceName={`main-page:${standardPage ?? activePage}`}
          resetKeys={[
            standardPage ?? activePage,
            mainView,
            activeFilePath,
            projectWorktreeRevision,
          ]}
        >
          <Suspense fallback={<PageSkeleton variant="page" />}>{renderStandardContent()}</Suspense>
        </ErrorBoundary>
      )}
    </Suspense>
  );
});
