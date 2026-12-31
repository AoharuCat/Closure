import { useCallback, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  WorldSimAutonomyMode,
  WorldSimDashboardState,
  WorldSimGenrePresetPack,
  WorldSimV2OverrideAction,
  WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Spinner, Tooltip } from '../../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../../shared/components/feedback';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { PanelError, PanelLoading } from '../../../shared/components/panel';
import { useConfirmStore } from '../../../shared/store/confirmStore';
import { useToastStore } from '../../../shared/store/toastStore';
import { useWorldStateStore } from '../../../shared/store/worldStateStore';
import { coerceAssetCards } from '../../setting/cardList';
import { notifySandboxReadonly } from '../../tour/sandboxGuard';
import type { Translate } from '../worldLabels';
import { FactionClocksColumn } from './FactionClocksColumn';
import { ActorPlansColumn } from './ActorPlansColumn';
import { StarterPackDialog } from './StarterPackDialog';

const AUTONOMY_MODES: readonly WorldSimAutonomyMode[] = [
  'passive_ledger',
  'undercurrent_auto',
  'sandbox_emergent',
];

export interface UndercurrentTabProps {
  t: Translate;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  projectPath: string | null;
  creativeFields: Record<string, unknown>;
  dashboard: WorldSimDashboardState | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onFocusActorOnGraph: (actorId: string) => void;
  onOpenActorCard: (actorId: string) => void;
  onOpenSystemTable: (tableId: string) => void;
  onOpenAtlasNode: (nodeId?: string) => void;
  onJumpToOutline: () => void;
}

function modeLabelKey(mode: WorldSimAutonomyMode): string {
  if (mode === 'passive_ledger') return 'worldState.sim.modePassive';
  if (mode === 'sandbox_emergent') return 'worldState.sim.modeEmergent';
  return 'worldState.sim.modeAuto';
}

function modeTipKey(mode: WorldSimAutonomyMode): string {
  if (mode === 'passive_ledger') return 'worldState.sim.modePassiveTip';
  if (mode === 'sandbox_emergent') return 'worldState.sim.modeEmergentTip';
  return 'worldState.sim.modeAutoTip';
}

export function UndercurrentTab({
  t,
  isSandboxShowcase,
  resolvedLocale,
  creativeFields,
  dashboard,
  resolveSubjectName,
  onFocusActorOnGraph,
  onOpenActorCard,
  onOpenSystemTable,
  onOpenAtlasNode,
}: UndercurrentTabProps) {
  const [starterOpen, setStarterOpen] = useState(false);
  const {
    loading,
    error,
    tickRunning,
    mutating,
    blockedLogs,
    customTablesRadar,
    loadWorldSimDashboard,
    setAutonomyMode,
    applyStarterPack,
    runManualTick,
    rollbackLastTick,
    overrideUndercurrentItem,
    promoteActorToActive,
  } = useWorldStateStore(
    useShallow((s) => ({
      loading: s.worldSimDashboardLoading,
      error: s.worldSimDashboardError,
      tickRunning: s.worldSimTickRunning,
      mutating: s.worldSimMutating,
      blockedLogs: s.worldSimLastBlockedLogs,
      customTablesRadar: s.worldCustomTablesRadar,
      loadWorldSimDashboard: s.loadWorldSimDashboard,
      setAutonomyMode: s.setAutonomyMode,
      applyStarterPack: s.applyStarterPack,
      runManualTick: s.runManualTick,
      rollbackLastTick: s.rollbackLastTick,
      overrideUndercurrentItem: s.overrideUndercurrentItem,
      promoteActorToActive: s.promoteActorToActive,
    })),
  );

  const showToast = useToastStore((s) => s.showToast);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);

  const { candidateActors, lockedActorIds, genreTags, episodeTitleMap } = useMemo(() => {
    const cards = coerceAssetCards(creativeFields.asset_cards);
    const candidates = cards
      .filter((c) => c.type === 'character')
      .map((c) => ({ id: c.id, name: c.name }));
    const locked = new Set<string>();
    for (const c of cards) {
      if ((c.raw as { locked?: unknown }).locked === true) locked.add(c.id);
    }
    const brief = creativeFields.creative_brief as { genre_tags?: unknown } | undefined;
    const genres = Array.isArray(brief?.genre_tags)
      ? brief.genre_tags.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const epMap = new Map<string, string>();
    const rawEps = creativeFields.episode_outlines;
    if (Array.isArray(rawEps)) {
      for (const raw of rawEps) {
        if (!raw || typeof raw !== 'object') continue;
        const ep = raw as { id?: unknown; index?: unknown; title?: unknown };
        if (typeof ep.id !== 'string') continue;
        const label =
          typeof ep.index === 'number'
            ? t('worldState.sim.episodeFallback', { id: ep.index + 1 })
            : typeof ep.title === 'string' && ep.title.trim()
              ? ep.title
              : ep.id;
        epMap.set(ep.id, label);
      }
    }
    return {
      candidateActors: candidates,
      lockedActorIds: locked,
      genreTags: genres,
      episodeTitleMap: epMap,
    };
  }, [creativeFields, t]);

  const resolveEpisodeLabel = useCallback(
    (episodeId?: string) => {
      if (!episodeId) return null;
      return (
        episodeTitleMap.get(episodeId) ?? t('worldState.sim.episodeFallback', { id: episodeId })
      );
    },
    [episodeTitleMap, t],
  );

  const guardSandbox = useCallback(() => {
    if (!isSandboxShowcase) return false;
    notifySandboxReadonly(resolvedLocale);
    return true;
  }, [isSandboxShowcase, resolvedLocale]);

  const handleModeChange = async (mode: WorldSimAutonomyMode) => {
    if (guardSandbox()) return;
    const res = await setAutonomyMode(mode);
    if (!res.ok) {
      showToast(t('worldState.sim.modeFailed', { reason: res.error ?? '' }), 'error');
    }
  };

  const handleRunTick = async () => {
    if (guardSandbox()) return;
    const res = await runManualTick();
    if (res.ok) showToast(t('worldState.sim.runSuccess'), 'success');
    else showToast(t('worldState.sim.runFailed', { reason: res.error ?? '' }), 'error');
  };

  const handleRollback = async () => {
    if (guardSandbox()) return;
    const confirmed = await requestConfirm({
      title: t('worldState.sim.rollbackConfirmTitle'),
      message: t('worldState.sim.rollbackConfirmDesc'),
      confirmLabel: t('worldState.sim.rollbackConfirmOk'),
      cancelLabel: t('worldState.back'),
    });
    if (!confirmed) return;
    const res = await rollbackLastTick();
    if (res.ok) showToast(t('worldState.sim.rollbackSuccess'), 'success');
    else showToast(t('worldState.sim.rollbackFailed', { reason: res.error ?? '' }), 'error');
  };

  const handleOverride = async (input: {
    itemKind: WorldSimV2OverrideItemKind;
    itemId: string;
    action: WorldSimV2OverrideAction;
  }) => {
    if (guardSandbox()) return;
    const res = await overrideUndercurrentItem(input);
    if (res.ok) showToast(t('worldState.sim.overrideSuccess'), 'success');
    else showToast(t('worldState.sim.overrideFailed', { reason: res.error ?? '' }), 'error');
  };

  const handlePromoteActor = async (actorId: string) => {
    if (guardSandbox()) return;
    const res = await promoteActorToActive({ characterId: actorId, confirmedByAuthor: true });
    if (!res.ok) {
      showToast(t('worldState.sim.actionFailed') + (res.error ? `：${res.error}` : ''), 'error');
    }
  };

  const handleApplyStarterPack = async (
    pack: WorldSimGenrePresetPack,
    mode: WorldSimAutonomyMode,
  ) => {
    if (guardSandbox()) return;
    const res = await applyStarterPack(pack.presetId, mode);
    setStarterOpen(false);
    if (res.ok) {
      const createdClocks = res.createdFactionClockCount ?? 0;
      const createdActors = res.createdActorClockCount ?? 0;
      if (createdClocks + createdActors > 0) {
        showToast(
          t('worldState.sim.starterPackAppliedToast', {
            name: pack.name,
            clocks: createdClocks,
            actors: createdActors,
          }),
          'success',
        );
      } else {
        showToast(
          t('worldState.sim.starterPackAlreadyAppliedToast', {
            name: pack.name,
            skipped: res.skippedDuplicateCount ?? 0,
          }),
          'info',
        );
      }
    } else {
      showToast(t('worldState.sim.starterPackFailedToast', { error: res.error ?? '' }), 'error');
    }
  };

  const autonomyMode: WorldSimAutonomyMode =
    dashboard?.effectiveAutonomyMode ?? 'undercurrent_auto';
  const canRollback = Boolean(dashboard?.canRollbackLastTick);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      }}
      data-testid="world-sandbox-undercurrent"
    >
      <div className="ws-context-bar">
        <div className="ws-context-bar__group">
          <span className="ws-context-label">{t('worldState.sim.autonomyLabel')}</span>
          <SegmentedControl
            size="sm"
            variant="compact"
            value={autonomyMode}
            disabled={mutating}
            onChange={(v) => void handleModeChange(v as WorldSimAutonomyMode)}
            options={AUTONOMY_MODES.map((m) => ({
              value: m,
              label: t(modeLabelKey(m)),
              tooltip: t(modeTipKey(m)),
            }))}
          />
        </div>
        <div className="ws-context-bar__group">
          <Button
            size="small"
            appearance={isSandboxShowcase ? 'secondary' : 'primary'}
            disabled={tickRunning || mutating}
            icon={tickRunning ? <Spinner size="extra-tiny" /> : <FluentIcon name="play" />}
            data-world-sim-run-btn="true"
            onClick={() => void handleRunTick()}
          >
            {tickRunning ? t('worldState.sim.runningUnitBtn') : t('worldState.sim.runUnitBtn')}
          </Button>
          <Tooltip
            label={
              canRollback
                ? t('worldState.sim.rollbackTipAvailable')
                : t('worldState.sim.rollbackTipEmpty')
            }
          >
            <Button
              size="small"
              appearance="secondary"
              disabled={!canRollback || mutating || tickRunning}
              icon={<FluentIcon name="history" />}
              data-world-sim-rollback-btn="true"
              onClick={() => void handleRollback()}
            >
              {t('worldState.sim.rollbackBtn')}
            </Button>
          </Tooltip>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="sparkle" />}
            data-world-sim-starter-btn="true"
            onClick={() => setStarterOpen(true)}
          >
            {t('worldState.sim.starterPackBtn')}
          </Button>
        </div>
      </div>

      {autonomyMode === 'passive_ledger' && (
        <div className="ws-notice-slot">
          <InlineNotice intent="info">{t('worldState.sim.passivePausedHint')}</InlineNotice>
        </div>
      )}
      {blockedLogs.length > 0 && (
        <div className="ws-notice-slot">
          <AlertBanner intent="warning" compact>
            {t('worldState.sim.auditBlockedBanner', { count: blockedLogs.length })}
          </AlertBanner>
        </div>
      )}

      {loading && !dashboard ? (
        <PanelLoading rows={5} label={t('worldState.sim.loading')} />
      ) : error && !dashboard ? (
        <PanelError
          title={t('worldState.sim.errorTitle')}
          message={error}
          onRetry={() => void loadWorldSimDashboard(true)}
          retryLabel={t('worldState.retry')}
        />
      ) : (
        <div className="ws-undercurrent-grid">
          <FactionClocksColumn
            clocks={dashboard?.factionClocks ?? []}
            ripples={dashboard?.ripples ?? []}
            atlasOverlays={dashboard?.atlasOverlays ?? []}
            customTablesRadar={customTablesRadar}
            mutating={mutating}
            resolveEpisodeLabel={resolveEpisodeLabel}
            resolveSubjectName={resolveSubjectName}
            onOverrideItem={(inp) => void handleOverride(inp)}
            onOpenAtlasNode={onOpenAtlasNode}
            onOpenSystemTable={onOpenSystemTable}
            t={t}
          />
          <ActorPlansColumn
            actors={dashboard?.activeActorClocks ?? []}
            candidateActors={candidateActors}
            lockedActorIds={lockedActorIds}
            mutating={mutating}
            isSandboxShowcase={isSandboxShowcase}
            resolveEpisodeLabel={resolveEpisodeLabel}
            onOverrideItem={(inp) => void handleOverride(inp)}
            onPromoteActor={(actorId) => void handlePromoteActor(actorId)}
            onFocusActorOnGraph={onFocusActorOnGraph}
            onOpenActorCard={onOpenActorCard}
            t={t}
          />
        </div>
      )}

      <StarterPackDialog
        open={starterOpen}
        onClose={() => setStarterOpen(false)}
        genreTags={genreTags}
        busy={mutating}
        isSandboxShowcase={isSandboxShowcase}
        onApply={(pack, mode) => void handleApplyStarterPack(pack, mode)}
        t={t}
      />
    </div>
  );
}
