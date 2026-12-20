import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { FullScreenMaximizeRegular, FullScreenMinimizeRegular } from '@fluentui/react-icons';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  useRestoreFocusTarget,
  type FluentIconName,
} from '../../shared/components/fluent';
import { useAppStore, type ActivePage } from '../../shared/store/appStore';
import type { SidebarPanel } from '../../shared/store/types';
import { useI18n } from '../../shared/i18n/useI18n';
import { rememberSettingsDialogOpener } from '../../shared/components/settingsDialogFocus';
import { NavIndicator } from '../../shared/components/NavIndicator';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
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

function NavControl({
  label,
  icon,
  selected,
  labelled,
  onClick,
  onDoubleClick,
  page,
  suppressCurrent,
  focusProps,
  trailingAction,
  ariaExpanded,
  className,
  testId,
}: {
  label: string;
  icon: FluentIconName;
  selected: boolean;
  labelled: boolean;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  onDoubleClick?: (event: MouseEvent<HTMLButtonElement>) => void;
  page?: boolean;
  suppressCurrent?: boolean;
  focusProps?: ReturnType<typeof useRestoreFocusTarget>;
  trailingAction?: ReactNode;
  ariaExpanded?: boolean;
  className?: string;
  testId?: string;
}) {
  const hasTrailing = Boolean(trailingAction && labelled);
  const button = (
    <Button
      appearance="subtle"
      icon={<FluentIcon name={icon} filled={selected} />}
      className={`icon-rail-btn closure-nav-control${selected ? ' icon-rail-btnActive' : ''}${hasTrailing ? ' icon-rail-btn--with-action' : ''}${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-current={page && selected && !suppressCurrent ? 'page' : undefined}
      aria-pressed={!page && ariaExpanded === undefined ? selected : undefined}
      aria-expanded={ariaExpanded}
      data-testid={testId}
      {...focusProps}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
    >
      <span className="icon-rail-label">{label}</span>
    </Button>
  );
  // A stable square owns layout; the same button grows over the neighbouring
  // surface. Keeping its label inside the button preserves one hit/focus target.
  return (
    <div
      className={`icon-rail-slot${labelled ? ' icon-rail-slot--labelled' : ''}${hasTrailing ? ' icon-rail-slot--with-action' : ''}`}
    >
      {button}
      {hasTrailing ? trailingAction : null}
    </div>
  );
}

export function SideNav({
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
  const [suppressReveal, setSuppressReveal] = useState(false);
  const drawerMotion = useDialogMotion(drawer && drawerOpen);
  useModalStackRegistration('side-nav-drawer', drawer && drawerOpen, 'dialog', () =>
    setDrawerOpen(false),
  );
  const {
    activePage,
    setActivePage,
    resolvedLocale,
    activeSidebarPanel,
    setActiveSidebarPanel,
    projectTreeOpen,
    toggleProjectTree,
    setNavigationExpanded,
    mainView,
    agentPanelOpen,
    toggleAgentPanel,
    setAgentPanelOpen,
    agentExpanded,
    setAgentExpanded,
    showSettings,
    setShowSettings,
  } = useAppStore(
    useShallow((s) => ({
      activePage: s.activePage,
      setActivePage: s.setActivePage,
      resolvedLocale: s.resolvedLocale,
      activeSidebarPanel: s.activeSidebarPanel,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
      projectTreeOpen: s.projectTreeOpen,
      toggleProjectTree: s.toggleProjectTree,
      setNavigationExpanded: s.setNavigationExpanded,
      mainView: s.mainView,
      agentPanelOpen: s.agentPanelOpen,
      toggleAgentPanel: s.toggleAgentPanel,
      setAgentPanelOpen: s.setAgentPanelOpen,
      agentExpanded: s.agentExpanded,
      setAgentExpanded: s.setAgentExpanded,
      showSettings: s.settingsDialogOpen,
      setShowSettings: s.setSettingsDialogOpen,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const settingsFocusTarget = useRestoreFocusTarget();
  const visibleSidebar = sidebarVisible ?? projectTreeOpen;
  const visibleWorkbench = workbenchVisible ?? agentPanelOpen;
  const isWorkbenchExpanded = visibleWorkbench && agentExpanded;
  const workbenchExpandLabel = isWorkbenchExpanded
    ? t('workspace.collapseWorkbench')
    : t('workspace.expandWorkbench');

  const goPage = (page: ActivePage) => {
    const proceed = () => {
      if (agentExpanded) setAgentExpanded(false);
      setActivePage(page);
      onSelectPage?.();
      setDrawerOpen(false);
    };
    const guard = useAppStore.getState().guardStaleChapterLeave;
    if (typeof guard === 'function') {
      guard(proceed, { targetPage: page });
    } else {
      proceed();
    }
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
      labelled={labelled || drawer}
      selected={visibleSidebar && activeSidebarPanel === panel}
      onClick={() => goSidebar(panel)}
    />
  );
  const pageItem = (item: PageNavItem, suppressCurrent = false) => (
    <NavControl
      key={item.id}
      label={t(item.i18nKey)}
      icon={item.icon}
      labelled={labelled || drawer}
      selected={mainVisible && mainView === 'page' && activePage === item.id}
      page
      suppressCurrent={suppressCurrent}
      onClick={() => goPage(item.id)}
    />
  );
  const isExpanded = labelled || drawer;
  const isExtendedPageActive =
    mainVisible && mainView === 'page' && EXTENDED_NAV_PAGE_IDS.has(activePage);
  const [moreToolsOpen, setMoreToolsOpen] = useState(isExtendedPageActive);
  const [moreToolsSettled, setMoreToolsSettled] = useState(isExtendedPageActive);
  const prevExtendedActiveKeyRef = useRef<string | null>(isExtendedPageActive ? activePage : null);
  useEffect(() => {
    const nextKey = isExtendedPageActive ? activePage : null;
    if (nextKey !== null && nextKey !== prevExtendedActiveKeyRef.current) {
      setMoreToolsOpen(true);
    }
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
  // W2（design §7.1 / R5.2）：页面项的选中指示条（NavigationView 式滑动）。只跟随
  // aria-current="page" 的页面项——侧栏/工作台/设置是开关（aria-pressed），可与页面
  // 同时点亮，只用填充表达。仅当当前页在扩展组内或切换了 labelled 时重测位置。
  const indicatorMorePart = isExtendedPageActive
    ? moreToolsOpen
      ? 'more-open'
      : 'more-closed'
    : 'more-idle';
  const indicatorKey = `${mainVisible && mainView === 'page' ? activePage : ''}|${isExpanded ? 'labelled' : 'icons'}|${indicatorMorePart}`;
  const navigation = (
    <nav
      className={`icon-rail${labelled || drawer ? ' icon-rail--labelled' : ''}${motionPhase !== 'idle' ? ' icon-rail--motion' : ''}`}
      data-suppress-reveal={suppressReveal && !labelled && !drawer ? 'true' : undefined}
      onMouseLeave={() => {
        if (suppressReveal) setSuppressReveal(false);
      }}
      onPointerMove={(event) => {
        if (
          suppressReveal &&
          !(event.target instanceof Element && event.target.closest('[data-nav-toggle="true"]'))
        ) {
          setSuppressReveal(false);
        }
      }}
      onKeyDown={() => {
        if (suppressReveal) setSuppressReveal(false);
      }}
      aria-label={t('nav.navigation')}
    >
      <div className="icon-rail-top">
        <NavIndicator
          className="icon-rail-indicator"
          selector='[aria-current="page"]'
          selectionKey={indicatorKey}
        />
        {!drawer && (
          <div
            data-nav-toggle="true"
            className="icon-rail-toggle-wrap"
            onMouseLeave={() => {
              if (suppressReveal) setSuppressReveal(false);
            }}
          >
            <NavControl
              label={t(labelled ? 'nav.collapseNavigation' : 'nav.expandNavigation')}
              icon={labelled ? 'chevronLeft' : 'chevronRight'}
              labelled={labelled}
              selected={false}
              onClick={(event) => {
                if (labelled) {
                  setSuppressReveal(true);
                  event.currentTarget.blur();
                } else {
                  setSuppressReveal(false);
                }
                (onToggleNavigation ?? (() => setNavigationExpanded(!labelled)))();
              }}
            />
          </div>
        )}
        {/* 2026-10-01 用户拍板：工作台（AI 对话）是最常用入口，置顶在「创作」之上。 */}
        <div className="icon-rail-group">
          <div className="icon-rail-heading">{t('nav.groupWorkspace')}</div>
          <NavControl
            label={t('workspace.agentPanel')}
            icon="sidebar"
            labelled={labelled || drawer}
            selected={visibleWorkbench}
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
          {/* world=eye（CR-09-27-fluent2-shell-7 消撞车：世界状态=观察面；book 让位设定页
              world-codex 语义，见 navItems.ts settingItem）。 */}
          {sidebarItem('world', 'eye')}
        </div>
      </div>
      <div className="icon-rail-bottom">
        <NavControl
          label={t('nav.settings')}
          icon="settings"
          labelled={labelled || drawer}
          selected={showSettings}
          focusProps={settingsFocusTarget}
          onClick={(event) => {
            const target = drawer
              ? document.querySelector<HTMLElement>('.workspace-nav-trigger button')
              : event.currentTarget;
            rememberSettingsDialogOpener(target);
            setShowSettings(true);
            setDrawerOpen(false);
          }}
        />
      </div>
    </nav>
  );

  if (!drawer) return navigation;
  return (
    <>
      <div className="workspace-nav-trigger">
        <Button
          appearance="subtle"
          icon={<FluentIcon name="more" />}
          aria-label={t('nav.openNavigation')}
          onClick={() => setDrawerOpen(true)}
        />
      </div>
      <Dialog
        open={drawerOpen}
        onOpenChange={(_, data) => setDrawerOpen(data.open)}
        {...drawerMotion.dialog}
      >
        <DialogSurface className="workspace-nav-drawer" {...drawerMotion.surface}>
          <DialogBody>
            <DialogTitle
              action={
                <Button
                  appearance="subtle"
                  icon={<FluentIcon name="close" />}
                  aria-label={t('nav.closeNavigation')}
                  onClick={() => setDrawerOpen(false)}
                />
              }
            >
              {t('nav.navigation')}
            </DialogTitle>
            <DialogContent>{navigation}</DialogContent>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
