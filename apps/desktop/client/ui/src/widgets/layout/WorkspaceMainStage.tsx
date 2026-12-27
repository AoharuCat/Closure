import {
  lazy,
  memo,
  Suspense,
  useDeferredValue,
  useEffect,
  useState,
  type CSSProperties,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { PageSkeleton } from '../../shared/components/PageSkeleton';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import { ContentTransition } from '../../shared/components/motion';
import { ensureI18nDomains } from '../../shared/i18n/useI18n';
import { useAppStore, type ActivePage } from '../../shared/store/appStore';
import { CraftPage, DeconPage, MaterialsPage } from '../../pages/home/globalPagesLazy';

const WorldSandboxPage = lazy(() =>
  Promise.all([
    ensureI18nDomains(['world']),
    import('../../features/world-state/world-state.css'),
    import('../../features/world-state/WorldSandboxPage'),
  ]).then(([, , m]) => ({ default: m.WorldSandboxPage })),
);
const OverviewPage = lazy(async () => {
  const [, , , m] = await Promise.all([
    ensureI18nDomains(['outline']),
    import('../../shared/styles/editor/outline.css'),
    import('../../features/foreshadow/foreshadow.css'),
    import('../../features/overview/OverviewPage'),
  ]);
  return { default: m.OverviewPage };
});
const OutlineEditor = lazy(async () => {
  const [, , , , m] = await Promise.all([
    ensureI18nDomains(['outline']),
    import('../../shared/styles/editor/outline.css'),
    import('../../shared/styles/editor/calendar-rules.css'),
    import('../../features/foreshadow/foreshadow.css'),
    import('../../features/editor/OutlineEditor'),
  ]);
  return { default: m.OutlineEditor };
});
const ImageGenEditor = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../shared/styles/editor/image-studio.css'),
    import('../../features/editor/visualAssets/studio/ImageStudioEditor'),
  ]);
  return { default: m.ImageStudioEditor };
});
const AssetsPanel = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../features/assets/AssetsPanel'),
  ]);
  return { default: m.AssetsPanel };
});
const StructurePage = lazy(async () => {
  const [, , , , , m] = await Promise.all([
    ensureI18nDomains(['outline']),
    import('../../features/structure/structure.css'),
    import('../../features/structure/scene-detail-pane.css'),
    import('../../shared/styles/editor/calendar-rules.css'),
    import('../../features/foreshadow/foreshadow.css'),
    import('../../features/structure/StructurePage'),
  ]);
  return { default: m.StructurePage };
});
const SettingPage = lazy(async () => {
  const [, , , , m] = await Promise.all([
    ensureI18nDomains(['setting']),
    import('../../features/setting/setting.css'),
    import('../../shared/styles/editor/file.css'),
    import('../../shared/styles/editor/tiptap.css'),
    import('../../features/setting/SettingPage'),
  ]);
  return { default: m.SettingPage };
});
const CharacterGraphWorkspace = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['world', 'setting']),
    import('../../features/characterGraph/characterGraph.css'),
    import('../../features/characterGraph/CharacterGraphWorkspace'),
  ]);
  return { default: m.CharacterGraphWorkspace };
});
const AtlasWorkspace = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['atlas']),
    import('../../features/atlas/atlas.css'),
    import('../../features/atlas/AtlasWorkspace'),
  ]);
  return { default: m.AtlasWorkspace };
});
const WritingPage = lazy(async () => {
  const [, , , m] = await Promise.all([
    import('../../features/writing/writing.css'),
    import('../../shared/styles/editor/file.css'),
    import('../../shared/styles/editor/tiptap.css'),
    import('../../features/writing/WritingPage'),
  ]);
  return { default: m.WritingPage };
});
const WritingRulesPage = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['decon']),
    import('../../features/writing-rules/WritingRulesPage'),
  ]);
  return { default: m.WritingRulesPage };
});
const FileTabBar = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../shared/styles/editor/file.css'),
    import('../../features/editor/FileTabBar'),
  ]);
  return { default: m.FileTabBar };
});
const FileEditor = lazy(async () => {
  const [, , , , m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../shared/styles/editor/file.css'),
    import('../../shared/styles/editor/tiptap.css'),
    import('../../shared/styles/editor/script.css'),
    import('../../features/editor/FileEditor'),
  ]);
  return { default: m.FileEditor };
});
const SplitFileEditor = lazy(async () => {
  const [, , , , m] = await Promise.all([
    ensureI18nDomains(['visualStudio']),
    import('../../shared/styles/editor/file.css'),
    import('../../shared/styles/editor/tiptap.css'),
    import('../../shared/styles/editor/script.css'),
    import('../../features/editor/SplitFileEditor'),
  ]);
  return { default: m.SplitFileEditor };
});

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
      return <WorldSandboxPage />;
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
 * Isolated main-stage subscriber: owns `activePage`, file-tab view, and bounded LRU
 * keep-alive for heavy read/board surfaces so `WorkspaceContent` / `SideNav` / `AgentPanel` /
 * `StatusBar` do not re-render on every page switch.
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

  const scopeKey = `${projectPath ?? ''}:${projectWorktreeRevision}`;
  const [keepAliveScope, setKeepAliveScope] = useState(scopeKey);
  const [atlasVisited, setAtlasVisited] = useState(false);
  const [lruHeavyPages, setLruHeavyPages] = useState<readonly KeepAliveHeavyPage[]>([]);

  // Immediately drop all kept-alive surfaces when project or worktree revision changes.
  const scopeChanged = keepAliveScope !== scopeKey;
  const activeAtlasVisited = scopeChanged ? false : atlasVisited;
  const activeLruPages = scopeChanged ? [] : lruHeavyPages;

  useEffect(() => {
    if (scopeChanged) {
      setKeepAliveScope(scopeKey);
      setAtlasVisited(activePage === 'world_map');
      setLruHeavyPages(isKeepAliveHeavyPage(activePage) ? [activePage] : []);
      return;
    }
    if (activePage === 'world_map' && !atlasVisited) {
      setAtlasVisited(true);
    }
    if (isKeepAliveHeavyPage(activePage)) {
      setLruHeavyPages((prev) => {
        if (prev[prev.length - 1] === activePage) return prev;
        return touchLru(prev, activePage);
      });
    }
  }, [scopeChanged, scopeKey, activePage, atlasVisited]);

  const splitCollides =
    (splitDirection === 'horizontal' || splitDirection === 'vertical') &&
    splitFilePath !== null &&
    splitFilePath === activeFilePath;
  useEffect(() => {
    if (splitCollides) setSplit('none');
  }, [splitCollides, setSplit]);

  const deferredPage = useDeferredValue(activePage);
  const showFiles = mainView === 'files' && hasOpenFiles;
  const atlasVisible = activePage === 'world_map' && !showFiles && !isExpanded;
  const atlasMounted = activeAtlasVisited || atlasVisible;
  const activeHeavyVisible = !isExpanded && !showFiles && isKeepAliveHeavyPage(activePage);
  // Avoid flashing a full-screen skeleton when switching to an already-loaded non-keep-alive page;
  // cold lazy chunks still hit <Suspense fallback={<PageSkeleton variant="page" />} />.
  const renderedPage =
    isKeepAliveHeavyPage(deferredPage) || deferredPage === 'world_map' ? activePage : deferredPage;

  const mountedHeavyPages = activeHeavyVisible
    ? touchLru(activeLruPages, activePage as KeepAliveHeavyPage)
    : activeLruPages;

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
      case 'assets':
        return (
          <div className="workspace-panel-content">
            <AssetsPanel />
          </div>
        );
      case 'setting':
        return (
          <div className="workspace-panel-content">
            <SettingPage />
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
    // Key includes projectWorktreeRevision so branch switches/restores remount draft-bearing pages cleanly.
    return (
      <ContentTransition
        transitionKey={`page:${scopeKey}:${renderedPage}`}
        distance={0}
        className="workspace-stage-transition"
        style={KEEP_ALIVE_VISIBLE_STYLE}
      >
        {renderPage(renderedPage)}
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
        const visible = !isExpanded && !showFiles && activePage === page;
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
      {!isExpanded && !atlasVisible && !activeHeavyVisible && (
        <ErrorBoundary
          key={showFiles ? 'files' : renderedPage}
          surfaceName={`main-page:${renderedPage}`}
          resetKeys={[renderedPage, mainView, activeFilePath, projectWorktreeRevision]}
        >
          <Suspense fallback={<PageSkeleton variant="page" />}>{renderStandardContent()}</Suspense>
        </ErrorBoundary>
      )}
    </Suspense>
  );
});
