import { memo, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FullScreenMaximizeRegular, FullScreenMinimizeRegular } from '@fluentui/react-icons';
import { Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import { useAppStore, type ActivePage } from '../../shared/store/appStore';
import type { SidebarPanel } from '../../shared/store/types';
import { useI18n } from '../../shared/i18n/useI18n';
import { preloadWorkspacePage } from '../../widgets/layout/pagePreloader';
import { NavControl, NavRailShell } from './NavRailShell';
import {
  overviewItem,
  outlineItem,
  structureItem,
  writingItem,
  writingRulesItem,
  primaryLibraryItems,
  extendedNavItems,
  EXTENDED_NAV_PAGE_IDS,
  type PageNavItem,
} from './navItems';

type Props = {
  labelled?: boolean;
  drawer?: boolean;
  motionPhase?: 'idle' | 'opening' | 'closing';
  sidebarVisible?: boolean;
  workbenchVisible?: boolean;
  mainVisible?: boolean;
  onSelectPage?: () => void;
  onSelectSidebar?: (panel: SidebarPanel) => void;
  onToggleWorkbench?: () => void;
  onToggleWorkbenchExpanded?: () => void;
  onExpandWorkbench?: () => void;
  onToggleNavigation?: () => void;
};

export const SideNav = memo(function SideNav({
  labelled = false,
  drawer = false,
  motionPhase = 'idle',
  sidebarVisible,
  workbenchVisible,
  mainVisible = true,
  onSelectPage,
  onSelectSidebar,
  onToggleWorkbench,
  onToggleWorkbenchExpanded,
  onExpandWorkbench,
  onToggleNavigation,
}: Props) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const {
    activePage,
    setActivePage,
    resolvedLocale,
    activeSidebarPanel,
    setActiveSidebarPanel,
    projectTreeOpen,
    toggleProjectTree,
    mainView,
    agentPanelOpen,
    toggleAgentPanel,
    setAgentPanelOpen,
    agentExpanded,
    setAgentExpanded,
  } = useAppStore(
    useShallow((s) => ({
      activePage: s.activePage,
      setActivePage: s.setActivePage,
      resolvedLocale: s.resolvedLocale,
      activeSidebarPanel: s.activeSidebarPanel,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
      projectTreeOpen: s.projectTreeOpen,
      toggleProjectTree: s.toggleProjectTree,
      mainView: s.mainView,
      agentPanelOpen: s.agentPanelOpen,
      toggleAgentPanel: s.toggleAgentPanel,
      setAgentPanelOpen: s.setAgentPanelOpen,
      agentExpanded: s.agentExpanded,
      setAgentExpanded: s.setAgentExpanded,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const visibleSidebar = sidebarVisible ?? projectTreeOpen;
  const visibleWorkbench = workbenchVisible ?? agentPanelOpen;
  const isWorkbenchExpanded = visibleWorkbench && agentExpanded;
  const workbenchExpandLabel = isWorkbenchExpanded
    ? t('workspace.collapseWorkbench')
    : t('workspace.expandWorkbench');
  const isExpanded = labelled || drawer;

  const goPage = (page: ActivePage) => {
    const proceed = () => {
      if (agentExpanded) setAgentExpanded(false);
      setActivePage(page);
      onSelectPage?.();
      setDrawerOpen(false);
    };
    const guard = useAppStore.getState().guardStaleChapterLeave;
    if (typeof guard === 'function') guard(proceed, { targetPage: page });
    else proceed();
  };

  const handleExpandWorkbench = () => {
    if (onExpandWorkbench) {
      onExpandWorkbench();
    } else {
      if (!agentPanelOpen) setAgentPanelOpen(true);
      setAgentExpanded(true);
    }
    setDrawerOpen(false);
  };

  const handleToggleWorkbenchExpanded = () => {
    if (onToggleWorkbenchExpanded) {
      onToggleWorkbenchExpanded();
    } else if (agentPanelOpen && agentExpanded) {
      setAgentExpanded(false);
    } else {
      if (!agentPanelOpen) setAgentPanelOpen(true);
      setAgentExpanded(true);
    }
    setDrawerOpen(false);
  };

  const goSidebar = (panel: SidebarPanel) => {
    const select = onSelectSidebar ?? setActiveSidebarPanel;
    // Repeating the visible panel's action closes the sidebar without changing
    // its selected content; choosing another panel opens or switches to it.
    if (visibleSidebar && activeSidebarPanel === panel) toggleProjectTree();
    else select(panel);
    setDrawerOpen(false);
  };

  const sidebarItem = (panel: SidebarPanel, icon: FluentIconName) => (
    <NavControl
      key={panel}
      label={t(`nav.${panel}`)}
      icon={icon}
      labelled={isExpanded}
      selected={visibleSidebar && activeSidebarPanel === panel}
      onClick={() => goSidebar(panel)}
    />
  );

  const pageItem = (item: PageNavItem, suppressCurrent = false) => {
    const warmPage = () => {
      void preloadWorkspacePage(item.id);
    };
    return (
      <div
        key={item.id}
        style={{ display: 'contents' }}
        onPointerEnter={warmPage}
        onFocus={warmPage}
      >
        <NavControl
          label={t(item.i18nKey)}
          icon={item.icon}
          labelled={isExpanded}
          selected={mainVisible && mainView === 'page' && activePage === item.id}
          page
          suppressCurrent={suppressCurrent}
          onClick={() => goPage(item.id)}
        />
      </div>
    );
  };

  const isExtendedPageActive =
    mainVisible && mainView === 'page' && EXTENDED_NAV_PAGE_IDS.has(activePage);
  const [moreToolsOpen, setMoreToolsOpen] = useState(isExtendedPageActive);
  const [moreToolsSettled, setMoreToolsSettled] = useState(isExtendedPageActive);
  const prevExtendedActiveKeyRef = useRef<string | null>(isExtendedPageActive ? activePage : null);
  useEffect(() => {
    const nextKey = isExtendedPageActive ? activePage : null;
    if (nextKey !== null && nextKey !== prevExtendedActiveKeyRef.current) setMoreToolsOpen(true);
    prevExtendedActiveKeyRef.current = nextKey;
  }, [isExtendedPageActive, activePage]);

  const toggleMoreTools = () => {
    setMoreToolsSettled(false);
    setMoreToolsOpen((prev) => !prev);
  };
  const isMoreToggleActive = isExtendedPageActive && !moreToolsOpen;
  const moreToolsToggleLabel =
    isExtendedPageActive && moreToolsOpen
      ? t('nav.moreToolsActiveAria', { count: extendedNavItems.length })
      : t(moreToolsOpen ? 'nav.collapseMoreTools' : 'nav.expandMoreTools', {
          count: extendedNavItems.length,
        });
  const indicatorMorePart = isExtendedPageActive
    ? moreToolsOpen
      ? 'more-open'
      : 'more-closed'
    : 'more-idle';
  const indicatorKey = `${mainVisible && mainView === 'page' ? activePage : ''}|${isExpanded ? 'labelled' : 'icons'}|${indicatorMorePart}`;

  return (
    <NavRailShell
      labelled={labelled}
      drawer={drawer}
      motionPhase={motionPhase}
      indicatorKey={indicatorKey}
      onToggleNavigation={onToggleNavigation}
      drawerOpen={drawerOpen}
      onDrawerOpenChange={setDrawerOpen}
    >
      <div className="icon-rail-group">
        <div className="icon-rail-heading">{t('nav.groupWorkspace')}</div>
        <NavControl
          label={t('workspace.agentPanel')}
          icon="sidebar"
          labelled={isExpanded}
          selected={visibleWorkbench}
          className="icon-rail-btn--panel-toggle"
          onClick={(event) => {
            if (event.detail > 1) return;
            (onToggleWorkbench ?? toggleAgentPanel)();
            setDrawerOpen(false);
          }}
          onDoubleClick={() => handleExpandWorkbench()}
          trailingAction={
            <Button
              appearance="subtle"
              size="small"
              className={`icon-rail-action-btn${isWorkbenchExpanded ? ' icon-rail-action-btnActive' : ''}`}
              title={workbenchExpandLabel}
              aria-label={workbenchExpandLabel}
              aria-pressed={isWorkbenchExpanded}
              icon={
                isWorkbenchExpanded ? (
                  <FullScreenMinimizeRegular aria-hidden="true" />
                ) : (
                  <FullScreenMaximizeRegular aria-hidden="true" />
                )
              }
              onClick={(event) => {
                event.stopPropagation();
                handleToggleWorkbenchExpanded();
              }}
            />
          }
        />
      </div>
      <div className="icon-rail-group">
        <div className="icon-rail-heading">{t('nav.groupStory')}</div>
        {[overviewItem, outlineItem, structureItem, writingRulesItem, writingItem].map((item) =>
          pageItem(item),
        )}
      </div>
      <div className="icon-rail-group">
        <div className="icon-rail-heading">{t('nav.groupLibrary')}</div>
        {primaryLibraryItems.map((item) => pageItem(item))}
      </div>
      <div className="icon-rail-group icon-rail-group--more">
        {isExpanded ? (
          <Button
            appearance="subtle"
            size="small"
            className={`icon-rail-more-toggle${isMoreToggleActive ? ' icon-rail-more-toggle--has-active' : ''}`}
            aria-expanded={moreToolsOpen}
            aria-current={isMoreToggleActive ? 'page' : undefined}
            aria-label={moreToolsToggleLabel}
            data-testid="sidenav-more-tools-toggle"
            onClick={toggleMoreTools}
          >
            <span className="icon-rail-more-toggle__label">{t('nav.groupMoreTools')}</span>
            <span className="icon-rail-more-toggle__meta">
              <span className="icon-rail-more-toggle__count">{extendedNavItems.length}</span>
              <FluentIcon
                name="chevronRight"
                width={12}
                height={12}
                className={`icon-rail-more-toggle__chevron${moreToolsOpen ? ' is-open' : ''}`}
              />
            </span>
          </Button>
        ) : (
          <NavControl
            label={moreToolsToggleLabel}
            icon="more"
            labelled={false}
            selected={isMoreToggleActive}
            page
            ariaExpanded={moreToolsOpen}
            className={isMoreToggleActive ? 'icon-rail-more-toggle--has-active' : undefined}
            testId="sidenav-more-tools-toggle"
            onClick={toggleMoreTools}
          />
        )}
        <div
          className="icon-rail-more-collapse"
          data-open={moreToolsOpen ? 'true' : 'false'}
          data-settled={moreToolsOpen && moreToolsSettled ? 'true' : undefined}
          aria-hidden={!moreToolsOpen || undefined}
          inert={!moreToolsOpen || undefined}
          onTransitionEnd={(event) => {
            if (
              event.target === event.currentTarget &&
              event.propertyName === 'grid-template-rows' &&
              moreToolsOpen
            ) {
              setMoreToolsSettled(true);
            }
          }}
        >
          <div className="icon-rail-more-collapse__inner">
            <div className="icon-rail-more-items">
              {extendedNavItems.map((item) => pageItem(item, !moreToolsOpen))}
            </div>
          </div>
        </div>
      </div>
      <div className="icon-rail-group">
        <div className="icon-rail-heading">{t('nav.groupPanels')}</div>
        {sidebarItem('explorer', 'folder')}
        {sidebarItem('search', 'search')}
        {sidebarItem('timeline', 'history')}
      </div>
    </NavRailShell>
  );
});
