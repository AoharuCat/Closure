import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { DETAIL_PANE_ESC_IGNORE_SELECTOR } from '../../shared/components/detail-pane';
import { Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { PanelToolbar } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import { readTypedStorage, writeTypedStorage } from '../../shared/store/storage';

export type WritingAuxDrawerMode = 'reference' | 'rescue' | 'review';

const POV_MODE_I18N_KEYS: Record<string, string> = {
  third_person_single: 'writingRulesStudio.camera.d1Modes.third_person_single',
  third_person_flexible_foil: 'writingRulesStudio.camera.d1Modes.third_person_single',
  first_person_limited: 'writingRulesStudio.camera.d1Modes.first_person_limited',
  third_person_rotating: 'writingRulesStudio.camera.d1Modes.third_person_rotating',
  omniscient_observer: 'writingRulesStudio.camera.d1Modes.omniscient_observer',
  second_person_immersive: 'writingRulesStudio.camera.d1Modes.second_person_immersive',
};

const CAMERA_DISTANCE_I18N_KEYS: Record<string, string> = {
  close_somatic: 'writingRulesStudio.camera.d1Distances.close_somatic',
  medium_natural: 'writingRulesStudio.camera.d1Distances.medium_natural',
  wide_dispatch: 'writingRulesStudio.camera.d1Distances.wide_dispatch',
};

const EVENT_SPEED_I18N_KEYS: Record<string, string> = {
  rapid_dense: 'writingRulesStudio.camera.d3Speeds.rapid_dense',
  steady_advance: 'writingRulesStudio.camera.d3Speeds.steady_advance',
  slow_linger: 'writingRulesStudio.camera.d3Speeds.slow_linger',
};

const ENDING_DISCIPLINE_I18N_KEYS: Record<string, string> = {
  concrete_image_freeze: 'writingRulesStudio.camera.d3Endings.concrete_image_freeze',
  cliffhanger_cut: 'writingRulesStudio.camera.d3Endings.cliffhanger_cut',
  natural_cadence: 'writingRulesStudio.camera.d3Endings.natural_cadence',
};

export function formatWritingRuleEnumLabel(
  kind: 'povMode' | 'cameraDistance' | 'eventSpeed' | 'endingDiscipline',
  value: string,
  t: (key: string) => string,
): string {
  const table =
    kind === 'povMode'
      ? POV_MODE_I18N_KEYS
      : kind === 'cameraDistance'
        ? CAMERA_DISTANCE_I18N_KEYS
        : kind === 'eventSpeed'
          ? EVENT_SPEED_I18N_KEYS
          : ENDING_DISCIPLINE_I18N_KEYS;
  const key = table[value];
  return key ? t(key) : value;
}

export function getEffectiveRuleEnumChips(
  summary: {
    povMode: string;
    cameraDistance?: string;
    eventSpeed: string;
    endingDiscipline: string;
  },
  t: (key: string) => string,
  includeCameraDistance = true,
): Array<{ key: string; label: string }> {
  return [
    { key: 'povMode', label: formatWritingRuleEnumLabel('povMode', summary.povMode, t) },
    ...(includeCameraDistance && summary.cameraDistance
      ? [
          {
            key: 'cameraDistance',
            label: formatWritingRuleEnumLabel('cameraDistance', summary.cameraDistance, t),
          },
        ]
      : []),
    { key: 'eventSpeed', label: formatWritingRuleEnumLabel('eventSpeed', summary.eventSpeed, t) },
    {
      key: 'endingDiscipline',
      label: formatWritingRuleEnumLabel('endingDiscipline', summary.endingDiscipline, t),
    },
  ];
}

export function useAuxDrawerResize(
  storageKey: Parameters<typeof readTypedStorage>[0],
  defaultWidth: number,
  minWidth: number,
  maxWidth: number,
) {
  const clamp = useCallback(
    (val: number) => Math.max(minWidth, Math.min(maxWidth, Math.round(val))),
    [minWidth, maxWidth],
  );
  const [width, setWidth] = useState<number>(() => {
    const raw = Number(readTypedStorage(storageKey));
    return Number.isFinite(raw) && raw >= minWidth && raw <= maxWidth
      ? Math.round(raw)
      : defaultWidth;
  });
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  const persistWidth = useCallback(
    (nextWidth: number) => writeTypedStorage(storageKey, String(nextWidth)),
    [storageKey],
  );

  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      cleanupRef.current?.();
      const startX = e.clientX;
      const startWidth = width;
      let latest = startWidth;
      const prevSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';
      setDragging(true);
      const onMove = (ev: PointerEvent) => {
        latest = clamp(startWidth + (startX - ev.clientX));
        setWidth(latest);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        window.removeEventListener('blur', cleanup);
        document.body.style.userSelect = prevSelect;
        setDragging(false);
        persistWidth(latest);
        cleanupRef.current = null;
      };
      cleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
      window.addEventListener('blur', cleanup);
    },
    [clamp, persistWidth, width],
  );

  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const next = clamp(width + (e.key === 'ArrowLeft' ? 16 : -16));
        setWidth(next);
        persistWidth(next);
      }
    },
    [clamp, persistWidth, width],
  );

  return { width, dragging, handleResizePointerDown, handleResizeKeyDown };
}

export function useAuxDrawerEscapeClose(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (useModalStackStore.getState().hasAnyModal() || hasActiveBlockingModal()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(DETAIL_PANE_ESC_IGNORE_SELECTOR)) return;
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}

export interface WritingAuxDrawerTabsProps {
  activeTab: WritingAuxDrawerMode;
  canRescue: boolean;
  canReview?: boolean;
  onSelectTab: (tab: WritingAuxDrawerMode) => void;
}

export function WritingAuxDrawerTabs({
  activeTab,
  canRescue,
  canReview = canRescue,
  onSelectTab,
}: WritingAuxDrawerTabsProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  return (
    <PanelToolbar className="closure-detail-pane__tabs writing-aux-drawer-tabs">
      <TabList
        size="small"
        selectedValue={activeTab}
        aria-label={t('writing.header.drawerTabsAria')}
        onTabSelect={(_, data) => {
          const next = data.value as WritingAuxDrawerMode;
          if ((next === 'rescue' && !canRescue) || (next === 'review' && !canReview)) return;
          if (next !== activeTab) onSelectTab(next);
        }}
      >
        <Tab value="reference" data-tab="reference" data-testid="aux-drawer-tab-reference">
          {t('writing.header.drawerReference')}
        </Tab>
        <Tab
          value="rescue"
          data-tab="rescue"
          data-testid="aux-drawer-tab-rescue"
          disabled={!canRescue}
        >
          {t('writing.header.drawerRescue')}
        </Tab>
        <Tab
          value="review"
          data-tab="review"
          data-testid="aux-drawer-tab-review"
          disabled={!canReview}
        >
          {t('writing.header.drawerReview')}
        </Tab>
      </TabList>
    </PanelToolbar>
  );
}

export interface WritingAuxDrawerHeaderProps {
  activeTab: WritingAuxDrawerMode;
  canSwitchTab: boolean;
  canRescue: boolean;
  canReview?: boolean;
  onSelectTab?: (tab: WritingAuxDrawerMode) => void;
  fallbackTitle: string;
  fallbackIcon: 'book' | 'shield' | 'review';
  badge?: ReactNode;
  closeLabel: string;
  onClose: () => void;
  className?: string;
}

/**
 * Single-row unified auxiliary drawer header (merges title + Reference/Rescue/Review tabs + badge + close)
 * eliminating duplicate drawer header chrome and consolidating right-side writing tools.
 */
export function WritingAuxDrawerHeader({
  activeTab,
  canSwitchTab,
  canRescue,
  canReview = canRescue,
  onSelectTab,
  fallbackTitle,
  fallbackIcon,
  badge,
  closeLabel,
  onClose,
  className,
}: WritingAuxDrawerHeaderProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);

  return (
    <header
      className={[
        'closure-panel__header',
        'closure-detail-pane__header',
        'writing-aux-unified-header',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="writing-aux-unified-header__main">
        {canSwitchTab && onSelectTab ? (
          <TabList
            className="writing-aux-unified-tabs"
            size="small"
            selectedValue={activeTab}
            aria-label={t('writing.header.drawerTabsAria')}
            onTabSelect={(_, data) => {
              const next = data.value as WritingAuxDrawerMode;
              if ((next === 'rescue' && !canRescue) || (next === 'review' && !canReview)) return;
              if (next !== activeTab) onSelectTab(next);
            }}
          >
            <Tab value="reference" data-tab="reference" data-testid="aux-drawer-tab-reference">
              {t('writing.header.drawerReference')}
            </Tab>
            <Tab
              value="rescue"
              data-tab="rescue"
              data-testid="aux-drawer-tab-rescue"
              disabled={!canRescue}
            >
              {t('writing.header.drawerRescue')}
            </Tab>
            <Tab
              value="review"
              data-tab="review"
              data-testid="aux-drawer-tab-review"
              disabled={!canReview}
            >
              {t('writing.header.drawerReview')}
            </Tab>
          </TabList>
        ) : (
          <div className="writing-ref-header-main">
            <FluentIcon name={fallbackIcon} width={15} height={15} />
            <span className="writing-ref-header-title">{fallbackTitle}</span>
          </div>
        )}
      </div>

      <div className="writing-aux-unified-header__end">
        {badge}
        <Button
          className="writing-aux-unified-header__close"
          appearance="subtle"
          size="small"
          aria-label={closeLabel}
          title={closeLabel}
          onClick={onClose}
        >
          <FluentIcon name="close" width={14} height={14} />
        </Button>
      </div>
    </header>
  );
}
