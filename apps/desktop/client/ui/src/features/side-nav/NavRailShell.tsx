import { useState, type MouseEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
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
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { rememberSettingsDialogOpener } from '../../shared/components/settingsDialogFocus';
import { NavIndicator } from '../../shared/components/NavIndicator';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';

export type NavControlProps = {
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
};

export function NavControl({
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
}: NavControlProps) {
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

export type NavRailShellProps = {
  labelled?: boolean;
  drawer?: boolean;
  motionPhase?: 'idle' | 'opening' | 'closing';
  indicatorKey: string;
  onToggleNavigation?: () => void;
  drawerOpen?: boolean;
  onDrawerOpenChange?: (open: boolean) => void;
  drawerId?: string;
  children: ReactNode;
};

export function NavRailShell({
  labelled = false,
  drawer = false,
  motionPhase = 'idle',
  indicatorKey,
  onToggleNavigation,
  drawerOpen: controlledDrawerOpen,
  onDrawerOpenChange,
  drawerId = 'side-nav-drawer',
  children,
}: NavRailShellProps) {
  const [internalDrawerOpen, setInternalDrawerOpen] = useState(false);
  const [suppressReveal, setSuppressReveal] = useState(false);
  const isDrawerOpen = controlledDrawerOpen ?? internalDrawerOpen;
  const setDrawerOpen = (next: boolean) => {
    if (onDrawerOpenChange) onDrawerOpenChange(next);
    else setInternalDrawerOpen(next);
  };

  const drawerMotion = useDialogMotion(drawer && isDrawerOpen);
  useModalStackRegistration(drawerId, drawer && isDrawerOpen, 'dialog', () => setDrawerOpen(false));

  const { resolvedLocale, setNavigationExpanded, showSettings, setShowSettings } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      setNavigationExpanded: s.setNavigationExpanded,
      showSettings: s.settingsDialogOpen,
      setShowSettings: s.setSettingsDialogOpen,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const settingsFocusTarget = useRestoreFocusTarget();
  const isExpanded = labelled || drawer;

  const navigation = (
    <nav
      className={`icon-rail${isExpanded ? ' icon-rail--labelled' : ''}${motionPhase !== 'idle' ? ' icon-rail--motion' : ''}`}
      data-suppress-reveal={suppressReveal && !isExpanded ? 'true' : undefined}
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
        {children}
      </div>
      <div className="icon-rail-bottom">
        <NavControl
          label={t('nav.settings')}
          icon="settings"
          labelled={isExpanded}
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
        open={isDrawerOpen}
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
