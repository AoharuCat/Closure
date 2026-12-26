import { useId, useState, type MouseEvent } from 'react';
import type { SceneGraphIssue, WorldSimV2OverrideAction } from '@closure/shared-contracts/renderer';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../../shared/components/fluent';
import { useAppStore } from '../../../shared/store/appStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { useToastStore } from '../../../shared/store/toastStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { TwistFairnessCard } from '../TwistFairnessCard';
import type { TwistFairnessAudit } from '../twistFairnessModel';
import type { SceneUndercurrentMatch } from './analysisLensModel';

export function ValidationBadges({
  issues,
  spatialIssues = [],
}: {
  issues: readonly SceneGraphIssue[];
  spatialIssues?: readonly {
    id: string;
    severity: 'error' | 'warning' | 'info';
    message: string;
  }[];
  artOverrides?: unknown;
  readOnly?: boolean;
}) {
  const combined: SceneGraphIssue[] = [
    ...issues,
    ...spatialIssues.map((sp) => ({
      code: 'spatial-continuity',
      severity: sp.severity,
      message: sp.message,
      targets: [],
    })),
  ];
  if (combined.length === 0) return null;
  return (
    <span className="validation-badges" data-validation-count={combined.length}>
      {combined.map((it, idx) => (
        <span
          key={`${it.code}-${idx}`}
          className={`validation-badge validation-badge--${it.severity}`}
          data-validation-severity={it.severity}
          title={it.message}
        >
          {it.severity[0]?.toUpperCase()}
        </span>
      ))}
    </span>
  );
}

export function ValidationTwistFairnessSection({
  audit,
  onBindDisguiser,
  readOnly,
}: {
  audit: TwistFairnessAudit;
  onBindDisguiser?: (characterId: string) => void;
  readOnly?: boolean;
}) {
  if (!audit.isTwist) return null;
  return (
    <div className="validation-twist-fairness" data-validation-twist-fairness="true">
      <TwistFairnessCard audit={audit} onBindDisguiser={onBindDisguiser} readOnly={readOnly} />
    </div>
  );
}

export function UndercurrentOverrideMenu({
  item,
  readOnly,
  onAfterOverride,
}: {
  item: SceneUndercurrentMatch;
  readOnly?: boolean;
  onAfterOverride?: (action: WorldSimV2OverrideAction) => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const overrideUndercurrentItem = useWorldStateStore((s) => s.overrideUndercurrentItem);
  const { t } = useI18n(resolvedLocale);
  const [busy, setBusy] = useState(false);

  const handleAction = async (action: 'defer' | 'ignore') => {
    if (readOnly || busy) return;
    setBusy(true);
    try {
      const res = await overrideUndercurrentItem({
        itemKind: item.itemKind,
        itemId: item.itemId,
        action,
      });
      if (res.ok) {
        useToastStore
          .getState()
          .showToast(
            action === 'defer'
              ? t('structure.undercurrent.overrideDeferredToast', { title: item.title })
              : t('structure.undercurrent.overrideIgnoredToast', { title: item.title }),
            'info',
          );
        onAfterOverride?.(action);
      } else {
        useToastStore
          .getState()
          .showToast(t('structure.undercurrent.overrideFailedToast'), 'warning');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          disabled={readOnly || busy}
          icon={<FluentIcon name="history" />}
          data-undercurrent-override-trigger={item.itemId}
          aria-label={t('structure.undercurrent.overrideMenuAria')}
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          {t('structure.undercurrent.overrideTrigger')}
        </Button>
      </MenuTrigger>
      <MenuPopover onClick={(e: MouseEvent) => e.stopPropagation()}>
        <MenuList>
          <MenuItem
            data-undercurrent-override-action="defer"
            onClick={() => void handleAction('defer')}
          >
            {t('structure.undercurrent.overrideDefer')}
          </MenuItem>
          <MenuItem
            data-undercurrent-override-action="ignore"
            onClick={() => void handleAction('ignore')}
          >
            {t('structure.undercurrent.overrideIgnore')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

export function SceneUndercurrentBadgePopover({
  matches,
  readOnly,
}: {
  matches: readonly SceneUndercurrentMatch[];
  readOnly?: boolean;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setWorldActiveTab = useWorldStateStore((s) => s.setWorldActiveTab);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const popoverId = useId();

  if (matches.length === 0) return null;

  const handleOpenClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          className="stream-diag-pill"
          data-scene-undercurrent-badge={matches.length}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={t('structure.undercurrent.badgeAria', { count: matches.length })}
          title={matches.map((m) => `${m.title}: ${m.summary}`).join('\n')}
          icon={<FluentIcon name="history" />}
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          {matches.length}
        </Button>
      </PopoverTrigger>
      <PopoverSurface
        id={popoverId}
        className="structure-undercurrent-popover"
        data-undercurrent-popover="true"
        onClick={(e: MouseEvent) => e.stopPropagation()}
      >
        <div className="structure-undercurrent-popover__head">
          <strong>{t('structure.undercurrent.popoverTitle')}</strong>
          <Button size="small" appearance="subtle" onClick={handleOpenClock}>
            {t('structure.undercurrent.openClockBtn')}
          </Button>
        </div>
        <ul className="structure-undercurrent-popover__list">
          {matches.map((item) => (
            <li
              key={`${item.itemKind}:${item.itemId}`}
              className="structure-undercurrent-popover__item"
            >
              <div className="structure-undercurrent-popover__item-title">{item.title}</div>
              <p className="structure-undercurrent-popover__item-summary">{item.summary}</p>
              {item.etaChapter !== undefined && (
                <span className="scene-detail-pane__undercurrent-meta">
                  {t('structure.undercurrent.etaChapter', { chapter: item.etaChapter })}
                </span>
              )}
              <div className="structure-undercurrent-popover__item-actions">
                <UndercurrentOverrideMenu item={item} readOnly={readOnly} />
              </div>
            </li>
          ))}
        </ul>
      </PopoverSurface>
    </Popover>
  );
}
