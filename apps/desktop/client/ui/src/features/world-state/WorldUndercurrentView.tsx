import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  BUILTIN_WORLD_SIM_PRESET_PACKS,
  resolveWorldSimPresetPackForGenres,
  type ActorAgendaClock,
  type CausalRipple,
  type CustomWorldTablesRadarSummary,
  type FactionWorldClock,
  type WorldSimAtlasOverlay,
  type WorldSimAuditLog,
  type WorldSimAutonomyMode,
  type WorldSimDashboardState,
  type WorldSimGenrePresetPack,
  type WorldSimV2ApplyStarterPackResult,
  type WorldSimV2OverrideAction,
  type WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { storage } from '../../shared/store/storage';
import { CollapseMotion } from '../../shared/components/motion';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelLoading,
  PanelSection,
} from '../../shared/components/panel';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  applyStarterPack as applyWorldSimStarterPackApi,
  hasWorldSimV2Bridge,
} from '../../shared/api/worldSim';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import type { Translate } from './worldLabels';
import { WorldErrorStrip, toggleInSet } from './worldParts';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

const AUTONOMY_MODES: readonly WorldSimAutonomyMode[] = [
  'passive_ledger',
  'undercurrent_auto',
  'sandbox_emergent',
];

const TOP_ACTORS_LIMIT = 3;
const TOP_PATCHES_LIMIT = 3;

export interface WorldUndercurrentViewProps {
  dashboard: WorldSimDashboardState | null;
  loading: boolean;
  error: string | null;
  tickRunning: boolean;
  mutating: boolean;
  blockedAuditLogs: readonly WorldSimAuditLog[];
  customTablesRadar: CustomWorldTablesRadarSummary | null;
  lockedActorIds: ReadonlySet<string>;
  deprecatedActorIds: ReadonlySet<string>;
  resolveEpisodeLabel: (episodeId?: string) => string | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onRetry: () => void;
  onSetAutonomyMode: (mode: WorldSimAutonomyMode) => Promise<{ ok: boolean; error?: string }>;
  onApplyStarterPack?: (
    packId: string,
    autonomyMode?: WorldSimAutonomyMode,
  ) => Promise<WorldSimV2ApplyStarterPackResult>;
  onRunManualTick: () => Promise<{ ok: boolean; error?: string }>;
  onRollbackLastTick: () => Promise<{ ok: boolean; error?: string }>;
  onOverrideItem: (input: {
    itemKind: WorldSimV2OverrideItemKind;
    itemId: string;
    action: WorldSimV2OverrideAction;
    deferredUntilEpisodeId?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onFocusActorOnGraph: (actorId: string) => void;
  onOpenActorCard: (actorId: string) => void;
  onJumpToOutline: (episodeId?: string) => void;
  onOpenSystemTable: (tableId: string) => void;
  onOpenAtlasNode: (atlasNodeId?: string) => void;
  genreTags?: readonly string[];
  projectPath?: string;
  locale?: string;
  isSandboxShowcase?: boolean;
  hideSandboxBanner?: boolean;
  t: Translate;
  panelId: string;
  labelledBy: string;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function shortAnchorId(anchor?: string): string | null {
  if (!anchor) return null;
  const cleaned = anchor.trim();
  if (!cleaned) return null;
  return cleaned.length > 6 ? cleaned.slice(0, 6) : cleaned;
}

function autonomyModeLabelKey(mode: WorldSimAutonomyMode): string {
  switch (mode) {
    case 'passive_ledger':
      return 'worldState.sim.modePassive';
    case 'sandbox_emergent':
      return 'worldState.sim.modeEmergent';
    default:
      return 'worldState.sim.modeAuto';
  }
}

function autonomyModeTipKey(mode: WorldSimAutonomyMode): string {
  switch (mode) {
    case 'passive_ledger':
      return 'worldState.sim.modePassiveTip';
    case 'sandbox_emergent':
      return 'worldState.sim.modeEmergentTip';
    default:
      return 'worldState.sim.modeAutoTip';
  }
}

function computeActorUrgencyScore(clock: ActorAgendaClock): number {
  let score = clock.flipThreshold.currentPressure;
  if (clock.flipThreshold.triggered) score += 120;
  else if (clock.flipThreshold.currentPressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD)
    score += 60;
  if (clock.authorOverride === 'pinned') score += 40;
  if (clock.nextCollisionEpisodeId) score += 20;
  if (clock.tier === 'S') score += 10;
  if (clock.authorOverride === 'deferred') score -= 45;
  if (clock.authorOverride === 'ignored') score -= 120;
  return score;
}

function UndercurrentOverrideMenu(props: {
  itemKind: WorldSimV2OverrideItemKind;
  itemId: string;
  isMuted: boolean;
  disabled: boolean;
  onAction: (action: WorldSimV2OverrideAction, deferredUntilEpisodeId?: string) => void;
  t: Translate;
}) {
  const { itemKind, itemId, isMuted, disabled, onAction, t } = props;
  const [customOpen, setCustomOpen] = useState(false);
  const [customEpisode, setCustomEpisode] = useState('');

  if (isMuted) {
    return (
      <Button
        type="button"
        appearance="subtle"
        size="small"
        className="world-sim-override-btn"
        disabled={disabled}
        data-world-sim-restore={`${itemKind}:${itemId}`}
        onClick={() => onAction('restore')}
      >
        {t('worldState.sim.restoreItem')}
      </Button>
    );
  }

  return (
    <div className="world-sim-override-wrap">
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="world-sim-override-btn"
            icon={<FluentIcon name="history" />}
            disabled={disabled}
            data-world-sim-override-trigger={`${itemKind}:${itemId}`}
          >
            {t('worldState.sim.deferOrIgnore')}
          </Button>
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem data-world-sim-override-action="defer" onClick={() => onAction('defer')}>
              {t('worldState.sim.deferNextUnit')}
            </MenuItem>
            <MenuItem
              data-world-sim-override-action="defer-custom"
              onClick={() => setCustomOpen(true)}
            >
              {t('worldState.sim.deferCustomEpisode')}
            </MenuItem>
            <MenuDivider />
            <MenuItem data-world-sim-override-action="ignore" onClick={() => onAction('ignore')}>
              {t('worldState.sim.ignoreItem')}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>

      <Popover
        open={customOpen}
        onOpenChange={(_, data) => setCustomOpen(data.open)}
        positioning="below-end"
      >
        <PopoverTrigger disableButtonEnhancement>
          <span className="world-sim-popover-anchor" aria-hidden="true" />
        </PopoverTrigger>
        <PopoverSurface className="world-sim-custom-defer-popover">
          <div className="world-sim-custom-defer-form">
            <Input
              size="small"
              value={customEpisode}
              placeholder={t('worldState.sim.deferCustomPlaceholder')}
              aria-label={t('worldState.sim.deferCustomEpisode')}
              onChange={(e) => setCustomEpisode(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && customEpisode.trim()) {
                  onAction('defer', customEpisode.trim());
                  setCustomEpisode('');
                  setCustomOpen(false);
                }
              }}
            />
            <Button
              type="button"
              appearance="primary"
              size="small"
              disabled={!customEpisode.trim() || disabled}
              onClick={() => {
                if (!customEpisode.trim()) return;
                onAction('defer', customEpisode.trim());
                setCustomEpisode('');
                setCustomOpen(false);
              }}
            >
              {t('worldState.sim.deferCustomApply')}
            </Button>
          </div>
        </PopoverSurface>
      </Popover>
    </div>
  );
}

export function WorldUndercurrentView(props: WorldUndercurrentViewProps) {
  const {
    dashboard,
    loading,
    error,
    tickRunning,
    mutating,
    blockedAuditLogs,
    customTablesRadar,
    lockedActorIds,
    deprecatedActorIds,
    resolveEpisodeLabel,
    resolveSubjectName,
    onRetry,
    onSetAutonomyMode,
    onApplyStarterPack,
    onRunManualTick,
    onRollbackLastTick,
    onOverrideItem,
    onFocusActorOnGraph,
    onOpenActorCard,
    onJumpToOutline,
    onOpenSystemTable,
    onOpenAtlasNode,
    genreTags = [],
    projectPath,
    isSandboxShowcase,
    hideSandboxBanner = false,
    t,
    panelId,
    labelledBy,
  } = props;
  const storeSandbox = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const locale = useAppStore((s) => s.resolvedLocale) ?? 'zh-CN';
  const sandboxReadonly = isSandboxShowcase ?? storeSandbox;
  const normProjectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
  const storageKey = normProjectKey ? `wave10.worldSimGenrePack:${normProjectKey}` : '';
  const [starterPackOpen, setStarterPackOpen] = useState(false);
  const [applyingStarterPack, setApplyingStarterPack] = useState(false);
  const [loadedPackId, setLoadedPackId] = useState<string | null>(() =>
    storageKey ? storage.getRaw(storageKey) : null,
  );
  const storageKeyRef = useRef(storageKey);
  storageKeyRef.current = storageKey;
  useEffect(() => {
    setLoadedPackId(storageKey ? storage.getRaw(storageKey) : null);
    setStarterPackOpen(false);
  }, [storageKey]);
  const recommendedPack = useMemo(() => resolveWorldSimPresetPackForGenres(genreTags), [genreTags]);
  const orderedStarterPacks = useMemo(() => {
    const recId = genreTags.length > 0 ? recommendedPack?.presetId : undefined;
    if (!recId) return BUILTIN_WORLD_SIM_PRESET_PACKS;
    return [...BUILTIN_WORLD_SIM_PRESET_PACKS].sort((a, b) => {
      if (a.presetId === recId) return -1;
      if (b.presetId === recId) return 1;
      return 0;
    });
  }, [genreTags.length, recommendedPack?.presetId]);
  const activeStarterPack = useMemo(
    () => BUILTIN_WORLD_SIM_PRESET_PACKS.find((p) => p.presetId === loadedPackId) ?? null,
    [loadedPackId],
  );

  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const showToast = useToastStore((s) => s.showToast);

  const [actorsExpanded, setActorsExpanded] = useState(false);
  const [patchesExpanded, setPatchesExpanded] = useState(false);
  const [mutedGroupOpen, setMutedGroupOpen] = useState(false);
  const [openReasonIds, setOpenReasonIds] = useState<ReadonlySet<string>>(() => new Set());

  const effectiveMode: WorldSimAutonomyMode =
    dashboard?.effectiveAutonomyMode ?? 'undercurrent_auto';
  const busy = tickRunning || mutating;

  // 严格过滤活跃 S/A 级棋手（B/C 与已废弃角色零渲染）
  const { visibleActors, mutedActors } = useMemo(() => {
    const raw = (dashboard?.activeActorClocks ?? []).filter(
      (clock) =>
        (clock.tier === 'S' || clock.tier === 'A') && !deprecatedActorIds.has(clock.actorId),
    );
    const active: ActorAgendaClock[] = [];
    const muted: ActorAgendaClock[] = [];
    for (const clock of raw) {
      if (clock.authorOverride === 'ignored' || clock.authorOverride === 'deferred') {
        muted.push(clock);
      } else {
        active.push(clock);
      }
    }
    active.sort((a, b) => computeActorUrgencyScore(b) - computeActorUrgencyScore(a));
    return { visibleActors: active, mutedActors: muted };
  }, [dashboard?.activeActorClocks, deprecatedActorIds]);

  const displayedActors = actorsExpanded ? visibleActors : visibleActors.slice(0, TOP_ACTORS_LIMIT);
  const extraActorCount = Math.max(0, visibleActors.length - TOP_ACTORS_LIMIT);

  const { activeFactionClocks, mutedFactionClocks } = useMemo(() => {
    const active: FactionWorldClock[] = [];
    const muted: FactionWorldClock[] = [];
    for (const clock of dashboard?.factionClocks ?? []) {
      if (clock.status === 'archived') continue;
      if (clock.authorOverride === 'ignored' || clock.authorOverride === 'deferred') {
        muted.push(clock);
      } else {
        active.push(clock);
      }
    }
    return { activeFactionClocks: active, mutedFactionClocks: muted };
  }, [dashboard?.factionClocks]);

  const highPressureOverlays = useMemo<WorldSimAtlasOverlay[]>(() => {
    const coveredNodeIds = new Set<string>();
    for (const fc of activeFactionClocks) {
      for (const nid of fc.affectedAtlasNodeIds ?? []) coveredNodeIds.add(nid);
    }
    return (dashboard?.atlasOverlays ?? []).filter(
      (ov) =>
        ov.status === 'active' &&
        ov.atlasNodeId &&
        !coveredNodeIds.has(ov.atlasNodeId) &&
        ((ov.pressureLevel ?? 0) >= 60 || ov.routeCondition === 'besieged_closed'),
    );
  }, [dashboard?.atlasOverlays, activeFactionClocks]);

  const radarAlerts = useMemo(() => {
    if (!customTablesRadar) return [];
    const out: Array<{ key: string; tableId?: string; label: string; detail: string }> = [];
    for (const alert of customTablesRadar.alerts ?? []) {
      out.push({
        key: `alert:${alert.tableId ?? alert.message}`,
        tableId: alert.tableId,
        label: alert.tableName ?? t('worldState.sim.macroTableAlertTitle'),
        detail: alert.message,
      });
    }
    for (const bottleneck of customTablesRadar.resourceBottlenecks ?? []) {
      out.push({
        key: `bn:${bottleneck.tableId}:${bottleneck.column}:${bottleneck.rowKey}`,
        tableId: bottleneck.tableId,
        label: bottleneck.tableName ?? t('worldState.sim.macroTableAlertTitle'),
        detail: `${bottleneck.label || bottleneck.column}: ${bottleneck.value}${bottleneck.reason ? ` · ${bottleneck.reason}` : ''}`,
      });
    }
    return out.slice(0, 4);
  }, [customTablesRadar, t]);

  const { activeRipples, mutedRipples } = useMemo(() => {
    const active: CausalRipple[] = [];
    const muted: CausalRipple[] = [];
    for (const r of dashboard?.ripples ?? []) {
      if (r.status === 'rolled_back') continue;
      if (r.status === 'deferred_by_author' || r.status === 'ignored_by_author') {
        muted.push(r);
      } else {
        active.push(r);
      }
    }
    active.sort((a, b) => a.etaStoryTimeDays - b.etaStoryTimeDays);
    return { activeRipples: active, mutedRipples: muted };
  }, [dashboard?.ripples]);

  const activeRecentPatches = useMemo(
    () =>
      (dashboard?.recentPatches ?? []).filter(
        (p) => p.status === 'active' || p.status === 'manifested_in_prose',
      ),
    [dashboard?.recentPatches],
  );
  const displayedPatches = patchesExpanded
    ? activeRecentPatches
    : activeRecentPatches.slice(0, TOP_PATCHES_LIMIT);
  const extraPatchCount = Math.max(0, activeRecentPatches.length - TOP_PATCHES_LIMIT);

  const totalBlockedCount = useMemo(() => {
    const fromLatestTick = dashboard?.latestTick?.auditSummary.blockedCount ?? 0;
    const fromLogs = blockedAuditLogs.length;
    const fromRecent = (dashboard?.recentAuditLogs ?? []).filter((log) =>
      log.verdict.startsWith('blocked_'),
    ).length;
    return Math.max(fromLatestTick, fromLogs, fromRecent);
  }, [dashboard?.latestTick, dashboard?.recentAuditLogs, blockedAuditLogs]);

  const mutedTotal = mutedActors.length + mutedFactionClocks.length + mutedRipples.length;

  const formatEpisode = useCallback(
    (episodeId?: string) => {
      if (!episodeId) return null;
      return (
        resolveEpisodeLabel(episodeId) ?? t('worldState.sim.episodeFallback', { id: episodeId })
      );
    },
    [resolveEpisodeLabel, t],
  );

  const handleSelectMode = useCallback(
    async (mode: WorldSimAutonomyMode) => {
      if (sandboxReadonly) {
        notifySandboxReadonly(locale);
        return;
      }
      if (mode === effectiveMode || busy) return;
      const res = await onSetAutonomyMode(mode);
      if (res.ok) {
        showToast(
          t('worldState.sim.modeSaved', { mode: t(autonomyModeLabelKey(mode)) }),
          'success',
        );
      } else if (res.error) {
        showToast(t('worldState.sim.modeFailed', { reason: res.error }), 'error');
      }
    },
    [sandboxReadonly, locale, effectiveMode, busy, onSetAutonomyMode, showToast, t],
  );

  const handleRunTick = async () => {
    if (sandboxReadonly) {
      notifySandboxReadonly(locale);
      return;
    }
    if (busy) return;
    const res = await onRunManualTick();
    if (res.ok) {
      showToast(t('worldState.sim.runSuccess'), 'success');
    } else if (res.error) {
      showToast(t('worldState.sim.runFailed', { reason: res.error }), 'error');
    }
  };

  const handleRollback = async () => {
    if (sandboxReadonly) {
      notifySandboxReadonly(locale);
      return;
    }
    if (busy || !dashboard?.canRollbackLastTick) return;
    const confirmed = await requestConfirm({
      title: t('worldState.sim.rollbackConfirmTitle'),
      message: t('worldState.sim.rollbackConfirmDesc'),
      confirmLabel: t('worldState.sim.rollbackConfirmOk'),
      variant: 'default',
    });
    if (!confirmed) return;
    const res = await onRollbackLastTick();
    if (res.ok) {
      showToast(t('worldState.sim.rollbackSuccess'), 'success');
    } else if (res.error) {
      showToast(t('worldState.sim.rollbackFailed', { reason: res.error }), 'error');
    }
  };

  const handleOverride = async (
    itemKind: WorldSimV2OverrideItemKind,
    itemId: string,
    action: WorldSimV2OverrideAction,
    deferredUntilEpisodeId?: string,
  ) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(locale);
      return;
    }
    const res = await onOverrideItem({
      itemKind,
      itemId,
      action,
      ...(deferredUntilEpisodeId ? { deferredUntilEpisodeId } : {}),
    });
    if (res.ok) {
      showToast(t('worldState.sim.overrideSuccess'), 'info');
    } else if (res.error) {
      showToast(t('worldState.sim.overrideFailed', { reason: res.error }), 'error');
    }
  };

  // 无桥安全降级空态
  if (!dashboard && !loading && !hasWorldSimV2Bridge()) {
    return (
      <PanelBody
        flush
        id={panelId}
        role="tabpanel"
        aria-labelledby={labelledBy}
        className="world-spine-scroll world-sim-scroll"
        data-world-view="undercurrent"
      >
        <PanelEmpty
          iconName="history"
          decorated={false}
          title={t('worldState.sim.bridgeUnavailableTitle')}
          description={t('worldState.sim.bridgeUnavailableDesc')}
        />
      </PanelBody>
    );
  }

  if (!dashboard && loading) {
    return (
      <PanelBody
        flush
        id={panelId}
        role="tabpanel"
        aria-labelledby={labelledBy}
        className="world-spine-scroll world-sim-scroll"
        data-world-view="undercurrent"
      >
        <PanelLoading className="world-loading" rows={4} label={t('worldState.sim.loading')} />
      </PanelBody>
    );
  }

  if (!dashboard && error) {
    return (
      <PanelBody
        flush
        id={panelId}
        role="tabpanel"
        aria-labelledby={labelledBy}
        className="world-spine-scroll world-sim-scroll"
        data-world-view="undercurrent"
      >
        <PanelError
          className="world-state-error"
          title={t('worldState.sim.errorTitle')}
          message={error}
          onRetry={onRetry}
          retryLabel={t('worldState.retry')}
        />
      </PanelBody>
    );
  }

  const latestAnchor = shortAnchorId(
    dashboard?.latestTick?.gitAnchorSha ?? dashboard?.latestTick?.tickId,
  );
  const canRollback = Boolean(dashboard?.canRollbackLastTick);
  const rollbackTooltip = !canRollback
    ? t('worldState.sim.rollbackTipEmpty')
    : latestAnchor
      ? t('worldState.sim.rollbackTipAnchor', { anchor: latestAnchor })
      : t('worldState.sim.rollbackTipAvailable');

  const macroCount = activeFactionClocks.length + radarAlerts.length + highPressureOverlays.length;
  const feedCount = activeRipples.length + activeRecentPatches.length;

  return (
    <PanelBody
      flush
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
      className="world-spine-scroll world-sim-scroll"
      data-world-view="undercurrent"
    >
      {error && dashboard && <WorldErrorStrip error={error} onRetry={onRetry} t={t} />}
      {sandboxReadonly && !hideSandboxBanner && (
        <AlertBanner
          intent="info"
          className="world-error-strip"
          data-testid="world-sim-sandbox-readonly-banner"
        >
          {t('worldState.undercurrent.sandboxReadonlyBanner')}
        </AlertBanner>
      )}

      {/* 顶部紧致控制卡：三档自主度开关 + 推演/回退按钮 */}
      <div className="world-sim-control-card" data-world-sim-control-card="true">
        <div className="world-sim-control-label">{t('worldState.sim.autonomyLabel')}</div>
        <SegmentedControl<WorldSimAutonomyMode>
          variant="unstyled"
          className="world-sim-autonomy-group"
          optionClassName="world-sim-autonomy-btn"
          activeOptionClassName="is-selected"
          aria-label={t('worldState.sim.autonomyLabel')}
          disabled={busy}
          value={effectiveMode}
          onChange={(mode) => {
            void handleSelectMode(mode);
          }}
          options={AUTONOMY_MODES.map((mode) => ({
            value: mode,
            label: t(autonomyModeLabelKey(mode)),
            buttonProps: { 'data-world-sim-mode': mode },
          }))}
          renderOption={({ option, buttonProps }) => (
            <Tooltip key={option.value} label={t(autonomyModeTipKey(option.value))}>
              <Button appearance="transparent" size="small" {...buttonProps}>
                {option.label}
              </Button>
            </Tooltip>
          )}
        />

        {effectiveMode === 'passive_ledger' && (
          <p className="world-sim-mode-note" data-world-sim-passive-hint="true">
            {dashboard?.isLegacySilentFallback
              ? t('worldState.sim.legacySilentHint')
              : t('worldState.sim.passivePausedHint')}
          </p>
        )}

        <div className="world-sim-action-row">
          <Button
            type="button"
            appearance={sandboxReadonly ? 'secondary' : 'primary'}
            size="small"
            className="world-sim-run-btn"
            icon={<FluentIcon name="play" />}
            disabled={busy}
            disabledFocusable={sandboxReadonly}
            data-world-sim-run-tick="true"
            onClick={() => void handleRunTick()}
          >
            {tickRunning ? t('worldState.sim.runningUnitBtn') : t('worldState.sim.runUnitBtn')}
          </Button>

          <Tooltip label={rollbackTooltip}>
            <Button
              type="button"
              appearance="secondary"
              size="small"
              className="world-sim-rollback-btn"
              icon={<FluentIcon name="undo" />}
              disabledFocusable={!canRollback || busy || sandboxReadonly}
              data-world-sim-rollback="true"
              onClick={
                sandboxReadonly
                  ? () => notifySandboxReadonly(locale)
                  : canRollback && !busy
                    ? () => void handleRollback()
                    : undefined
              }
            >
              {t('worldState.sim.rollbackBtn')}
            </Button>
          </Tooltip>

          <Popover
            open={starterPackOpen}
            onOpenChange={(_, data) => setStarterPackOpen(data.open)}
            positioning="below-end"
          >
            <PopoverTrigger disableButtonEnhancement>
              <Button
                type="button"
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="sparkle" />}
                disabled={busy}
                data-testid="world-sim-starter-pack-trigger"
              >
                {t('worldState.sim.starterPackBtn')}
              </Button>
            </PopoverTrigger>
            <PopoverSurface
              className="world-sim-starter-popover"
              data-testid="world-sim-starter-pack-popover"
            >
              <div className="world-sim-starter-head">
                <strong>{t('worldState.sim.starterPackTitle')}</strong>
                <span className="world-sys-hint">{t('worldState.sim.starterPackDesc')}</span>
              </div>
              <div className="world-sim-starter-list" role="list">
                {orderedStarterPacks.map((pack: WorldSimGenrePresetPack) => {
                  const isRec = genreTags.length > 0 && recommendedPack?.presetId === pack.presetId;
                  const isApplied = loadedPackId === pack.presetId;
                  return (
                    <Button
                      key={pack.presetId}
                      type="button"
                      size="small"
                      appearance={isApplied ? 'primary' : 'subtle'}
                      className="world-sim-starter-item"
                      data-world-sim-pack-id={pack.presetId}
                      data-world-sim-pack-recommended={isRec ? 'true' : undefined}
                      disabled={busy || applyingStarterPack}
                      onClick={() => {
                        if (sandboxReadonly) {
                          notifySandboxReadonly(locale);
                          setStarterPackOpen(false);
                          return;
                        }
                        if (applyingStarterPack) return;
                        const targetStorageKey = storageKey;
                        setStarterPackOpen(false);
                        setApplyingStarterPack(true);
                        void (async () => {
                          try {
                            const res = onApplyStarterPack
                              ? await onApplyStarterPack(
                                  pack.presetId,
                                  pack.recommendedAutonomyMode,
                                )
                              : projectPath
                                ? await applyWorldSimStarterPackApi({
                                    projectPath,
                                    packId: pack.presetId,
                                    autonomyMode: pack.recommendedAutonomyMode,
                                  })
                                : { ok: false, error: 'no active project' };
                            if (!res.ok) {
                              showToast(
                                t('worldState.sim.starterPackFailedToast', {
                                  error: res.error ?? t('worldState.sim.actionFailed'),
                                }),
                                'error',
                              );
                              return;
                            }
                            if (targetStorageKey) storage.set(targetStorageKey, pack.presetId);
                            if (storageKeyRef.current === targetStorageKey) {
                              setLoadedPackId(pack.presetId);
                              if (!onApplyStarterPack) onRetry();
                            }
                            const createdClocks = res.createdFactionClockCount ?? 0;
                            const createdActors = res.createdActorClockCount ?? 0;
                            const skipped = res.skippedDuplicateCount ?? 0;
                            if (createdClocks === 0 && createdActors === 0 && skipped > 0) {
                              showToast(
                                t('worldState.sim.starterPackAlreadyAppliedToast', {
                                  name: pack.name,
                                  skipped,
                                }),
                                'info',
                              );
                            } else {
                              showToast(
                                t('worldState.sim.starterPackAppliedToast', {
                                  name: pack.name,
                                  clocks: createdClocks,
                                  actors: createdActors,
                                }),
                                'success',
                              );
                            }
                          } finally {
                            setApplyingStarterPack(false);
                          }
                        })();
                      }}
                    >
                      <span className="world-sim-starter-item__body">
                        <span className="world-sim-starter-item__top">
                          <span>{pack.name}</span>
                          {isRec && (
                            <Badge size="small" appearance="tint" color="brand">
                              {t('worldState.sim.starterPackRecommendedBadge')}
                            </Badge>
                          )}
                        </span>
                        <span className="world-sim-starter-item__meta">
                          {t('worldState.sim.starterPackMeta', {
                            clocks: pack.factionClockTemplates.length,
                            actors: pack.actorAgendaTemplates.length,
                          })}
                        </span>
                      </span>
                    </Button>
                  );
                })}
              </div>
            </PopoverSurface>
          </Popover>
        </div>

        {activeStarterPack && (
          <div className="world-sim-starter-active" data-testid="world-sim-active-starter-pack">
            <Badge size="small" appearance="tint" color="informative">
              {activeStarterPack.name}
            </Badge>
            <span className="world-sys-hint">
              {activeStarterPack.factionClockTemplates.map((c) => c.title).join(' · ')}
            </span>
          </div>
        )}
      </div>

      {/* 分区 A：活棋手议程（严格仅 S / A 级） */}
      <PanelSection
        className={`world-sim-section${effectiveMode === 'passive_ledger' ? ' is-passive' : ''}`}
        title={t('worldState.sim.sectionActorsTitle')}
        count={visibleActors.length}
        defaultOpen
        actions={
          <Tooltip label={t('worldState.sim.sectionActorsInfo')}>
            <span
              className="world-sim-section-info"
              tabIndex={0}
              aria-label={t('worldState.sim.sectionActorsInfo')}
            >
              <FluentIcon name="info" />
            </span>
          </Tooltip>
        }
      >
        {visibleActors.length === 0 ? (
          <p className="world-sim-section-empty">{t('worldState.sim.actorsEmpty')}</p>
        ) : (
          <div className="world-sim-card-list" data-world-sim-actors-list="true">
            {displayedActors.map((clock) => {
              const pressurePct = clampPct(clock.flipThreshold.currentPressure);
              const isFlipped = clock.flipThreshold.triggered;
              const isNearFlip = !isFlipped && pressurePct >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD;
              const isLocked = lockedActorIds.has(clock.actorId);
              const doneSteps = clock.steps.filter(
                (st) => st.status === 'completed_offstage' || st.status === 'manifested_in_prose',
              ).length;
              const collisionLabel = formatEpisode(clock.nextCollisionEpisodeId);

              return (
                <article
                  key={clock.clockId}
                  className={`world-sim-actor-card${isNearFlip || isFlipped ? ' is-alert' : ''}`}
                  data-world-sim-actor-id={clock.actorId}
                  data-world-sim-actor-tier={clock.tier}
                >
                  <div className="world-sim-actor-head">
                    <span className={`world-sim-tier-pill world-sim-tier-pill--${clock.tier}`}>
                      {clock.tier}
                    </span>
                    <span className="world-sim-actor-name">{clock.actorName}</span>
                    {isLocked && (
                      <Tooltip label={t('worldState.sim.actorLockedTip')}>
                        <span
                          className="world-sim-lock-icon"
                          data-world-sim-actor-locked="true"
                          aria-label={t('worldState.sim.actorLockedTip')}
                        >
                          <FluentIcon name="shield" />
                        </span>
                      </Tooltip>
                    )}
                    <span
                      className={`world-sim-status-pill${
                        isFlipped || isNearFlip ? ' is-flip-alert' : ' is-advancing'
                      }`}
                      data-world-sim-actor-status={
                        isFlipped ? 'flipped' : isNearFlip ? 'near_flip' : 'advancing'
                      }
                    >
                      {isFlipped
                        ? t('worldState.sim.actorStatusFlipped')
                        : isNearFlip
                          ? t('worldState.sim.actorStatusNearFlip')
                          : t('worldState.sim.actorStatusAdvancing')}
                    </span>

                    <div className="world-sim-hover-actions">
                      <Tooltip label={t('worldState.sim.focusOnGraph')}>
                        <Button
                          type="button"
                          appearance="subtle"
                          size="small"
                          className="world-sim-icon-mini"
                          icon={<FluentIcon name="people" />}
                          aria-label={t('worldState.sim.focusOnGraph')}
                          data-world-sim-jump-graph={clock.actorId}
                          onClick={() => onFocusActorOnGraph(clock.actorId)}
                        />
                      </Tooltip>
                      <Tooltip label={t('worldState.sim.openActorCard')}>
                        <Button
                          type="button"
                          appearance="subtle"
                          size="small"
                          className="world-sim-icon-mini"
                          icon={<FluentIcon name="openInNew" />}
                          aria-label={t('worldState.sim.openActorCard')}
                          data-world-sim-jump-card={clock.actorId}
                          onClick={() => onOpenActorCard(clock.actorId)}
                        />
                      </Tooltip>
                    </div>
                  </div>

                  <p className="world-sim-actor-agenda">{clock.agendaTitle}</p>

                  {/* 6px 进度轨 + 2px 80% 倒戈临界竖线 */}
                  <div className="world-sim-progress-block">
                    <div
                      className="world-sim-progress-track"
                      role="progressbar"
                      aria-label={t('worldState.sim.actorProgressAria', {
                        name: clock.actorName,
                        pct: pressurePct,
                      })}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={pressurePct}
                    >
                      <div
                        className={`world-sim-progress-fill${
                          isFlipped || isNearFlip ? ' is-alert' : ''
                        }`}
                        style={{ width: `${pressurePct}%` }}
                      />
                      <span
                        className="world-sim-flip-mark"
                        style={{ left: `${ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD}%` }}
                        aria-hidden="true"
                      />
                    </div>
                    <div className="world-sim-progress-meta">
                      <span className="world-sim-progress-pct">
                        {pressurePct}% ·{' '}
                        {t('worldState.sim.actorStepProgress', {
                          done: doneSteps,
                          total: clock.steps.length,
                        })}
                      </span>
                      <span className="world-sim-flip-label">
                        {t('worldState.sim.flipThreshold', {
                          pct: ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
                        })}
                      </span>
                    </div>
                  </div>

                  <div className="world-sim-actor-foot">
                    {collisionLabel ? (
                      <Button
                        type="button"
                        appearance="subtle"
                        size="small"
                        className="world-sim-collision-link"
                        data-world-sim-jump-outline={clock.nextCollisionEpisodeId}
                        onClick={() => onJumpToOutline(clock.nextCollisionEpisodeId)}
                      >
                        {t('worldState.sim.nextCollisionAt', { episode: collisionLabel })}
                      </Button>
                    ) : (
                      <span className="world-sim-collision-muted">
                        {clock.nextCollisionHint ?? t('worldState.sim.nextCollisionUnknown')}
                      </span>
                    )}
                    <UndercurrentOverrideMenu
                      itemKind="actor_agenda"
                      itemId={clock.clockId}
                      isMuted={false}
                      disabled={busy}
                      onAction={(action, until) =>
                        void handleOverride('actor_agenda', clock.clockId, action, until)
                      }
                      t={t}
                    />
                  </div>
                </article>
              );
            })}

            {extraActorCount > 0 && (
              <>
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  className="world-sim-expand-btn"
                  icon={<FluentIcon name={actorsExpanded ? 'chevronUp' : 'chevronDown'} />}
                  onClick={() => setActorsExpanded((v) => !v)}
                >
                  {actorsExpanded
                    ? t('worldState.sim.collapseMoreActors')
                    : t('worldState.sim.showMoreActors', { count: extraActorCount })}
                </Button>
              </>
            )}
          </div>
        )}
      </PanelSection>

      {/* 分区 B：宏观势力与世界倒计时（直链系统表与世界图册） */}
      <PanelSection
        className="world-sim-section"
        title={t('worldState.sim.sectionMacroTitle')}
        count={macroCount}
        defaultOpen
      >
        {macroCount === 0 ? (
          <p className="world-sim-section-empty">{t('worldState.sim.macroEmpty')}</p>
        ) : (
          <div className="world-sim-card-list" data-world-sim-macro-list="true">
            {activeFactionClocks.map((clock) => {
              const remaining = Math.max(0, clock.segmentsTotal - clock.segmentsFilled);
              const pct = clampPct((clock.segmentsFilled / Math.max(1, clock.segmentsTotal)) * 100);
              const linkedTableId = clock.customTableBindings?.[0]?.tableId;
              const linkedAtlasNodeId = clock.affectedAtlasNodeIds?.[0];
              const isAlert = clock.status === 'triggered' || remaining <= 1;

              return (
                <article
                  key={clock.clockId}
                  className={`world-sim-macro-card${isAlert ? ' is-alert' : ''}`}
                  data-world-sim-faction-clock={clock.clockId}
                >
                  <div className="world-sim-macro-head">
                    <span className="world-sim-macro-title">{clock.title}</span>
                    <span className={`world-sim-macro-pill${isAlert ? ' is-alert' : ''}`}>
                      {clock.status === 'triggered'
                        ? t('worldState.sim.clockTriggered')
                        : t('worldState.sim.clockRemaining', { remaining })}
                    </span>
                  </div>
                  <div className="world-sim-progress-track" aria-hidden="true">
                    <div
                      className={`world-sim-progress-fill${isAlert ? ' is-alert' : ''}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <p className="world-sim-macro-summary">{clock.nextStageEffectSummary}</p>
                  <div className="world-sim-macro-foot">
                    <div className="world-sim-macro-links">
                      {linkedTableId && (
                        <Button
                          type="button"
                          appearance="subtle"
                          size="small"
                          className="world-sim-link-btn"
                          icon={<FluentIcon name="table" />}
                          data-world-sim-open-table={linkedTableId}
                          onClick={() => onOpenSystemTable(linkedTableId)}
                        >
                          {t('worldState.sim.openSystemTable')}
                        </Button>
                      )}
                      {linkedAtlasNodeId && (
                        <Button
                          type="button"
                          appearance="subtle"
                          size="small"
                          className="world-sim-link-btn"
                          icon={<FluentIcon name="link" />}
                          data-world-sim-open-atlas={linkedAtlasNodeId}
                          onClick={() => onOpenAtlasNode(linkedAtlasNodeId)}
                        >
                          {t('worldState.sim.openAtlas')}
                        </Button>
                      )}
                    </div>
                    <UndercurrentOverrideMenu
                      itemKind="faction_clock"
                      itemId={clock.clockId}
                      isMuted={false}
                      disabled={busy}
                      onAction={(action, until) =>
                        void handleOverride('faction_clock', clock.clockId, action, until)
                      }
                      t={t}
                    />
                  </div>
                </article>
              );
            })}

            {radarAlerts.map((alert) => (
              <article key={alert.key} className="world-sim-macro-card">
                <div className="world-sim-macro-head">
                  <span className="world-sim-macro-title">{alert.label}</span>
                  {alert.tableId && (
                    <Button
                      type="button"
                      appearance="subtle"
                      size="small"
                      className="world-sim-link-btn"
                      icon={<FluentIcon name="table" />}
                      data-world-sim-open-table={alert.tableId}
                      onClick={() => onOpenSystemTable(alert.tableId!)}
                    >
                      {t('worldState.sim.openSystemTable')}
                    </Button>
                  )}
                </div>
                <p className="world-sim-macro-summary">{alert.detail}</p>
              </article>
            ))}

            {highPressureOverlays.map((ov) => (
              <article key={ov.overlayId} className="world-sim-macro-card is-alert">
                <div className="world-sim-macro-head">
                  <span className="world-sim-macro-title">
                    {ov.label ?? t('worldState.sim.macroAtlasPressureTitle')}
                  </span>
                  {ov.pressureLevel !== undefined && (
                    <span className="world-sim-macro-pill is-alert">
                      {t('worldState.sim.macroPressureBadge', { pct: clampPct(ov.pressureLevel) })}
                    </span>
                  )}
                </div>
                <div className="world-sim-macro-foot">
                  <Button
                    type="button"
                    appearance="subtle"
                    size="small"
                    className="world-sim-link-btn"
                    icon={<FluentIcon name="link" />}
                    data-world-sim-open-atlas={ov.atlasNodeId}
                    onClick={() => onOpenAtlasNode(ov.atlasNodeId)}
                  >
                    {t('worldState.sim.openAtlas')}
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      </PanelSection>

      {/* 分区 C：近期暗流与因果涟漪（仅展示真实拦截告警与暗流条目，去除常驻报平安条） */}
      <PanelSection
        className="world-sim-section"
        title={t('worldState.sim.sectionFeedTitle')}
        count={feedCount}
        defaultOpen
      >
        {/* 作者锁/硬约束拦截温和提示条 */}
        {totalBlockedCount > 0 && (
          <InlineNotice
            intent="neutral"
            compact
            animated={false}
            className="world-sim-blocked-strip"
            role="status"
            data-world-sim-blocked-strip="true"
          >
            <FluentIcon name="warning" />
            <span>{t('worldState.sim.auditBlockedBanner', { count: totalBlockedCount })}</span>
          </InlineNotice>
        )}

        {feedCount === 0 && mutedTotal === 0 ? (
          <p className="world-sim-section-empty">{t('worldState.sim.feedEmpty')}</p>
        ) : (
          <div className="world-sim-card-list" data-world-sim-feed-list="true">
            {activeRipples.length > 0 && (
              <div className="world-sim-subhead">{t('worldState.sim.ripplesSubheading')}</div>
            )}
            {activeRipples.map((ripple) => {
              const reasonOpen = openReasonIds.has(ripple.rippleId);
              const etaLabel = formatEpisode(ripple.estimatedArrivalEpisodeId);
              const channelLabel = t(`worldState.sim.rippleChannels.${ripple.channelKind}`);

              return (
                <article
                  key={ripple.rippleId}
                  className="world-sim-ripple-card"
                  data-world-sim-ripple-id={ripple.rippleId}
                >
                  <div className="world-sim-ripple-head">
                    <span className="world-sim-ripple-eta">
                      {ripple.status === 'arrived'
                        ? t('worldState.sim.rippleArrived')
                        : ripple.status === 'manifested_in_prose'
                          ? t('worldState.sim.rippleManifested')
                          : etaLabel
                            ? t('worldState.sim.rippleEtaEpisode', { episode: etaLabel })
                            : channelLabel}
                    </span>
                  </div>
                  <p className="world-sim-ripple-summary">
                    {ripple.consequenceSummary ?? ripple.originEventSummary}
                  </p>
                  <div className="world-sim-ripple-foot">
                    <Button
                      type="button"
                      appearance="subtle"
                      size="small"
                      className="world-sim-reason-btn"
                      icon={<FluentIcon name={reasonOpen ? 'chevronDown' : 'chevronRight'} />}
                      aria-expanded={reasonOpen}
                      onClick={() => setOpenReasonIds((prev) => toggleInSet(prev, ripple.rippleId))}
                    >
                      {reasonOpen ? t('worldState.sim.hideReason') : t('worldState.sim.showReason')}
                    </Button>
                    <UndercurrentOverrideMenu
                      itemKind="causal_ripple"
                      itemId={ripple.rippleId}
                      isMuted={false}
                      disabled={busy}
                      onAction={(action, until) =>
                        void handleOverride('causal_ripple', ripple.rippleId, action, until)
                      }
                      t={t}
                    />
                  </div>
                  <CollapseMotion visible={reasonOpen}>
                    <div className="world-sim-reason-body">
                      <p>{ripple.originEventSummary}</p>
                      <p className="world-sim-reason-meta">
                        {t('worldState.sim.rippleChannelLabel', { channel: channelLabel })}
                      </p>
                    </div>
                  </CollapseMotion>
                </article>
              );
            })}

            {displayedPatches.length > 0 && (
              <div className="world-sim-subhead">{t('worldState.sim.recentMovesSubheading')}</div>
            )}
            {displayedPatches.map((simPatch) => (
              <article
                key={simPatch.simPatchId}
                className="world-sim-patch-card"
                data-world-sim-patch-id={simPatch.simPatchId}
              >
                <div className="world-sim-patch-head">
                  <span className="world-sim-patch-subject">
                    {resolveSubjectName(simPatch.subjectId) ?? simPatch.subjectId}
                  </span>
                  <span className="world-origin-badge world-origin-badge--undercurrent">
                    {t('worldState.origins.undercurrent')}
                  </span>
                </div>
                <p className="world-sim-patch-summary">{simPatch.summary ?? simPatch.fieldKey}</p>
              </article>
            ))}

            {extraPatchCount > 0 && (
              <Button
                type="button"
                appearance="subtle"
                size="small"
                className="world-sim-expand-btn"
                icon={<FluentIcon name={patchesExpanded ? 'chevronUp' : 'chevronDown'} />}
                onClick={() => setPatchesExpanded((v) => !v)}
              >
                {patchesExpanded
                  ? t('worldState.sim.collapseMoreFeed')
                  : t('worldState.sim.showMoreFeed', { count: extraPatchCount })}
              </Button>
            )}

            {/* 已忽略 / 延后条目随时可恢复 */}
            {mutedTotal > 0 && (
              <div className="world-sim-muted-group" data-world-sim-muted-group="true">
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  className="world-sim-expand-btn"
                  icon={<FluentIcon name={mutedGroupOpen ? 'chevronDown' : 'chevronRight'} />}
                  aria-expanded={mutedGroupOpen}
                  onClick={() => setMutedGroupOpen((v) => !v)}
                >
                  {t('worldState.sim.mutedGroupTitle', { count: mutedTotal })}
                </Button>
                <CollapseMotion visible={mutedGroupOpen}>
                  <div className="world-sim-muted-list">
                    {mutedActors.map((clock) => (
                      <div key={clock.clockId} className="world-sim-muted-row">
                        <span className="world-sim-muted-text">
                          {clock.actorName} · {clock.agendaTitle}
                        </span>
                        <UndercurrentOverrideMenu
                          itemKind="actor_agenda"
                          itemId={clock.clockId}
                          isMuted
                          disabled={busy}
                          onAction={(action) =>
                            void handleOverride('actor_agenda', clock.clockId, action)
                          }
                          t={t}
                        />
                      </div>
                    ))}
                    {mutedFactionClocks.map((clock) => (
                      <div key={clock.clockId} className="world-sim-muted-row">
                        <span className="world-sim-muted-text">{clock.title}</span>
                        <UndercurrentOverrideMenu
                          itemKind="faction_clock"
                          itemId={clock.clockId}
                          isMuted
                          disabled={busy}
                          onAction={(action) =>
                            void handleOverride('faction_clock', clock.clockId, action)
                          }
                          t={t}
                        />
                      </div>
                    ))}
                    {mutedRipples.map((ripple) => (
                      <div key={ripple.rippleId} className="world-sim-muted-row">
                        <span className="world-sim-muted-text">
                          {ripple.consequenceSummary ?? ripple.originEventSummary}
                        </span>
                        <UndercurrentOverrideMenu
                          itemKind="causal_ripple"
                          itemId={ripple.rippleId}
                          isMuted
                          disabled={busy}
                          onAction={(action) =>
                            void handleOverride('causal_ripple', ripple.rippleId, action)
                          }
                          t={t}
                        />
                      </div>
                    ))}
                  </div>
                </CollapseMotion>
              </div>
            )}
          </div>
        )}
      </PanelSection>
    </PanelBody>
  );
}
