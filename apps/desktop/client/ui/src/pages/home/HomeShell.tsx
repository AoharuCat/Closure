import { Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import { PageSkeleton } from '../../shared/components/PageSkeleton';
import { ContentTransition } from '../../shared/components/motion';
import type { FluentIconName } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { HomeSection } from '../../shared/store/homeNavSlice';
import { NavControl, NavRailShell } from '../../features/side-nav/NavRailShell';
import {
  deriveWorkspaceLayout,
  type WorkspaceLayoutModel,
} from '../../widgets/layout/workspaceLayoutModel';
import { useSidebarMotion } from '../../widgets/layout/useSidebarMotion';
import { ProjectsPage } from '../projects/ProjectsPage';
import { CraftPage, DeconPage, MaterialsPage } from './globalPagesLazy';

const HOME_NAV_ITEMS: ReadonlyArray<{ id: HomeSection; icon: FluentIconName; i18nKey: string }> = [
  { id: 'projects', icon: 'home', i18nKey: 'nav.bookshelf' },
  { id: 'materials', icon: 'folder', i18nKey: 'nav.materials' },
  { id: 'decon', icon: 'review', i18nKey: 'nav.decon' },
  { id: 'craft', icon: 'library', i18nKey: 'nav.craft' },
];

export function HomeShell() {
  const { homeSection, setHomeSection, navigationExpanded, setNavigationExpanded, resolvedLocale } =
    useAppStore(
      useShallow((s) => ({
        homeSection: s.homeSection,
        setHomeSection: s.setHomeSection,
        navigationExpanded: s.navigationExpanded,
        setNavigationExpanded: s.setNavigationExpanded,
        resolvedLocale: s.resolvedLocale,
      })),
    );
  const { t } = useI18n(resolvedLocale);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [availableWidth, setAvailableWidth] = useState(() =>
    typeof window === 'undefined' ? 1440 : window.innerWidth,
  );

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

  const previousLayoutRef = useRef<WorkspaceLayoutModel | null>(null);
  const layout = deriveWorkspaceLayout(
    availableWidth,
    false,
    0,
    false,
    0,
    previousLayoutRef.current,
    navigationExpanded,
  );
  useEffect(() => {
    previousLayoutRef.current = layout;
  });

  const navMotion = useSidebarMotion(!layout.drawerNavigation, navigationExpanded ?? true, bodyRef);
  const isExpanded = layout.navWidth > 48 || layout.drawerNavigation;
  const indicatorKey = `home:${homeSection}|${isExpanded ? 'labelled' : 'icons'}`;

  const bodyStyle = {
    gridTemplateColumns: `${layout.navWidth}px minmax(0, 1fr)`,
    '--workspace-nav-width': `${layout.navWidth}px`,
  } as CSSProperties;

  const renderSection = () => {
    if (homeSection === 'projects') {
      return <ProjectsPage />;
    }
    const page =
      homeSection === 'materials' ? (
        <MaterialsPage />
      ) : homeSection === 'decon' ? (
        <DeconPage />
      ) : (
        <CraftPage />
      );
    return (
      <ErrorBoundary surfaceName={`home:${homeSection}`} resetKeys={[homeSection]}>
        <Suspense fallback={<PageSkeleton variant="page" />}>
          <div className="workspace-panel-content">{page}</div>
        </Suspense>
      </ErrorBoundary>
    );
  };

  return (
    <div className="workspace-shell" data-testid="home-shell">
      <div
        ref={bodyRef}
        className={`workspace-body${navMotion !== 'idle' ? ' workspace-body--sidebar-motion' : ''}`}
        style={bodyStyle}
      >
        <NavRailShell
          labelled={layout.navWidth > 48}
          drawer={layout.drawerNavigation}
          motionPhase={navMotion}
          indicatorKey={indicatorKey}
          drawerOpen={drawerOpen}
          onDrawerOpenChange={setDrawerOpen}
          drawerId="home-nav-drawer"
          onToggleNavigation={() => setNavigationExpanded(layout.navWidth <= 48)}
        >
          <div className="icon-rail-group">
            {HOME_NAV_ITEMS.map((item) => (
              <NavControl
                key={item.id}
                label={t(item.i18nKey)}
                icon={item.icon}
                labelled={isExpanded}
                selected={homeSection === item.id}
                page
                testId={`home-nav-${item.id}`}
                onClick={() => {
                  setHomeSection(item.id);
                  setDrawerOpen(false);
                }}
              />
            ))}
          </div>
        </NavRailShell>
        <div className="workspace-row" style={{ gridColumn: 2 }}>
          <div
            id="main-content"
            tabIndex={-1}
            className="workspace-main closure-layer"
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              minWidth: 0,
              position: 'relative',
            }}
          >
            <ContentTransition
              transitionKey={homeSection}
              distance={4}
              style={{
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                minHeight: 0,
                minWidth: 0,
              }}
            >
              {renderSection()}
            </ContentTransition>
          </div>
        </div>
      </div>
    </div>
  );
}
