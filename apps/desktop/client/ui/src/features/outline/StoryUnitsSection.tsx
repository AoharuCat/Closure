import { useMemo, useState } from 'react';
import { LocationRegular, MapRegular } from '@fluentui/react-icons';
import {
  normalizeStoryUnitSixSteps,
  PLOT_LINE_FUNCTION_VOCAB,
  PLOT_MODE_VOCAB,
  type AtlasProjectSnapshot,
  type StoryUnit,
  type StoryUnitFunctionalCastMember,
  type StoryUnitSixSteps,
  type WorldSimDashboardState,
  type WorldSimV2OverrideAction,
  type WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
} from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useToastStore } from '../../shared/store/toastStore';
import { randomUUID } from '../../shared/util/id';
import { CANONICAL_SIX_STEP_KEYS, updateNormalizedSixSteps } from '../editor/outlinePanelModel';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { OutlineHint } from './OutlineSectionHeading';
import {
  OutlineVisualDirectorStrip,
  matchUnitVisualDirectorCandidate,
} from './OutlineVisualDirectorStrip';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface OutlineAssetCardLite {
  id: string;
  type?: string;
  name?: string;
}

export interface ResolvedOutlineLocationInfo {
  ref: string;
  label: string;
  isMapped: boolean;
  assetCardId?: string;
  objectId?: string;
  mapId?: string;
}

/** 将地点卡 ID / Atlas 对象 ID / 自由地名解析为展示名与落图状态（纯读，零副作用）。 */
export function resolveOutlineLocationInfo(
  rawRef: string,
  assetCards?: ReadonlyArray<OutlineAssetCardLite>,
  atlasSnapshot?: AtlasProjectSnapshot | null,
): ResolvedOutlineLocationInfo {
  const ref = rawRef.trim();
  const binding = atlasSnapshot?.locationBindings.find(
    (b) => b.objectId === ref || b.locationId === ref || b.title === ref,
  );
  const card = assetCards?.find(
    (c) =>
      c.type === 'location' &&
      (c.id === ref ||
        (binding?.locationId ? c.id === binding.locationId : false) ||
        c.name?.trim() === ref),
  );
  const label = card?.name?.trim() || binding?.title?.trim() || ref;
  return {
    ref,
    label,
    isMapped: Boolean(binding),
    ...(card?.id
      ? { assetCardId: card.id }
      : binding?.locationId
        ? { assetCardId: binding.locationId }
        : {}),
    ...(binding?.objectId ? { objectId: binding.objectId } : {}),
    ...(binding?.mapId ? { mapId: binding.mapId } : {}),
  };
}

export interface StoryUnitRouteSummary {
  stopRefs: string[];
  stopLabels: string[];
  hasExplicitTrajectory: boolean;
  spanText: string | null;
}

/** 汇总 StoryUnit 的有序行进停靠点（显式轨迹 > 章节已挂地点 > 分卷舞台兜底）。 */
export function resolveStoryUnitRoute(
  unit: Pick<StoryUnit, 'spatial_trajectory'>,
  opts: {
    episodeLocationRefs?: readonly string[];
    phaseLocationRefs?: readonly string[];
    assetCards?: ReadonlyArray<OutlineAssetCardLite>;
    atlasSnapshot?: AtlasProjectSnapshot | null;
  },
): StoryUnitRouteSummary {
  const traj = unit.spatial_trajectory;
  const rawTrajStops = [
    traj?.originObjectId,
    ...(traj?.waypointObjectIds ?? []),
    traj?.destinationObjectId,
  ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);

  const hasExplicitTrajectory = rawTrajStops.length > 0;
  const dedupedRefs: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (ref: string) => {
    const clean = ref.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    dedupedRefs.push(clean);
  };

  for (const r of rawTrajStops) pushUnique(r);
  for (const r of opts.episodeLocationRefs ?? []) pushUnique(r);
  if (dedupedRefs.length === 0) {
    for (const r of opts.phaseLocationRefs ?? []) pushUnique(r);
  }

  const stopLabels = dedupedRefs.map(
    (r) => resolveOutlineLocationInfo(r, opts.assetCards, opts.atlasSnapshot).label,
  );

  let spanText: string | null = null;
  if (stopLabels.length === 1) {
    spanText = stopLabels[0]!;
  } else if (stopLabels.length === 2) {
    spanText = `${stopLabels[0]} → ${stopLabels[1]}`;
  } else if (stopLabels.length > 2) {
    spanText = `${stopLabels[0]} → … → ${stopLabels[stopLabels.length - 1]}`;
  }

  return {
    stopRefs: dedupedRefs,
    stopLabels,
    hasExplicitTrajectory,
    spanText,
  };
}

const SIX_STEP_KEYS: ReadonlyArray<keyof StoryUnitSixSteps> = CANONICAL_SIX_STEP_KEYS;

const PLOT_MODE_VALUES = new Set<string>(PLOT_MODE_VOCAB.map((entry) => entry.value));
const PLOT_LINE_FUNCTION_VALUES = new Set<string>(
  PLOT_LINE_FUNCTION_VOCAB.map((entry) => entry.value),
);

function formatCastMember(
  member: StoryUnitFunctionalCastMember,
  cards?: ReadonlyArray<{ id: string; name?: string }>,
): { primary: string; role?: string; purpose?: string } {
  if (typeof member === 'string') {
    return { primary: member.trim() };
  }
  const matchedName = member.characterId
    ? cards?.find((c) => c.id === member.characterId)?.name?.trim()
    : undefined;
  const primary = member.name?.trim() || matchedName || member.characterId?.trim() || '';
  const role = member.functionalRole?.trim() || undefined;
  const purpose = member.purpose?.trim() || undefined;
  return {
    primary: primary || role || '—',
    role: primary && role ? role : undefined,
    purpose,
  };
}

export interface StoryUnitsSectionProps {
  phaseId: string;
  units: readonly StoryUnit[];
  phaseLocationRefs?: readonly string[];
  locked: boolean;
  isSkeletonMode: boolean;
  onChangeUnits: (nextUnits: StoryUnit[]) => void;
  t: Translate;
}

export interface OutlineUnitUndercurrentMatch {
  itemKind: WorldSimV2OverrideItemKind;
  itemId: string;
  title: string;
  summary: string;
  etaChapter?: number;
}

function parseOutlineEpisodeOrdinal(rawId: string | undefined): number | undefined {
  if (!rawId) return undefined;
  const m = rawId.match(/(\d+)/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function matchUnitUndercurrents(
  dashboard: WorldSimDashboardState | null | undefined,
  opts: {
    unitEpisodeIds: ReadonlySet<string>;
    chapterRange?: { from: number; to: number } | null;
    locationRefs?: readonly string[];
  },
): OutlineUnitUndercurrentMatch[] {
  if (!dashboard) return [];
  const locSet = new Set((opts.locationRefs ?? []).map((r) => r.trim()).filter(Boolean));
  const matchesEpisodeOrRange = (epId: string | undefined): boolean => {
    if (!epId) return false;
    if (opts.unitEpisodeIds.has(epId)) return true;
    if (opts.chapterRange) {
      const ord = parseOutlineEpisodeOrdinal(epId);
      if (ord !== undefined && ord >= opts.chapterRange.from && ord <= opts.chapterRange.to) {
        return true;
      }
    }
    return false;
  };

  const out: OutlineUnitUndercurrentMatch[] = [];
  for (const clock of dashboard.activeActorClocks) {
    if (clock.authorOverride === 'deferred' || clock.authorOverride === 'ignored') continue;
    if (!matchesEpisodeOrRange(clock.nextCollisionEpisodeId)) continue;
    out.push({
      itemKind: 'actor_agenda',
      itemId: clock.clockId,
      title: `${clock.actorName} · ${clock.agendaTitle}`,
      summary: clock.nextCollisionHint || clock.privateScheme || clock.unmannedOutcome,
      etaChapter: parseOutlineEpisodeOrdinal(clock.nextCollisionEpisodeId),
    });
  }
  for (const fc of dashboard.factionClocks) {
    if (fc.status !== 'active' && fc.status !== 'triggered') continue;
    if (
      fc.authorOverride === 'deferred' ||
      fc.authorOverride === 'ignored' ||
      fc.authorOverride === 'paused'
    ) {
      continue;
    }
    const hitEp = matchesEpisodeOrRange(fc.estimatedImpactEpisodeId);
    const hitLoc = Boolean(fc.affectedAtlasNodeIds?.some((id) => locSet.has(id)));
    if (!hitEp && !hitLoc) continue;
    out.push({
      itemKind: 'faction_clock',
      itemId: fc.clockId,
      title: `${fc.title} (${fc.segmentsFilled}/${fc.segmentsTotal})`,
      summary: fc.nextStageEffectSummary,
      etaChapter: parseOutlineEpisodeOrdinal(fc.estimatedImpactEpisodeId),
    });
  }
  for (const ripple of dashboard.ripples) {
    if (ripple.status !== 'in_transit' && ripple.status !== 'arrived') continue;
    const hitEp = matchesEpisodeOrRange(ripple.estimatedArrivalEpisodeId);
    const hitLoc = Boolean(
      (ripple.targetNodeId && locSet.has(ripple.targetNodeId)) ||
        (ripple.originNodeId && locSet.has(ripple.originNodeId)),
    );
    if (!hitEp && !hitLoc) continue;
    out.push({
      itemKind: 'causal_ripple',
      itemId: ripple.rippleId,
      title: ripple.originEventSummary,
      summary: ripple.consequenceSummary || ripple.originEventSummary,
      etaChapter: parseOutlineEpisodeOrdinal(ripple.estimatedArrivalEpisodeId),
    });
  }
  return out;
}

export function StoryUnitsSection({
  phaseId,
  units,
  phaseLocationRefs,
  locked,
  isSkeletonMode,
  onChangeUnits,
  t,
}: StoryUnitsSectionProps) {
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);
  const visualDirectorPlan = useVisualStudioStore((s) => s.visualDirectorPlan);
  const overrideUndercurrentItem = useWorldStateStore((s) => s.overrideUndercurrentItem);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setWorldActiveTab = useWorldStateStore((s) => s.setWorldActiveTab);
  const rawEpisodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as ReadonlyArray<OutlineAssetCardLite> | undefined,
  );
  const [skeletonExpanded, setSkeletonExpanded] = useState(false);
  const [expandedSixStepsIds, setExpandedSixStepsIds] = useState<Record<string, boolean>>({});
  const [expandedRouteIds, setExpandedRouteIds] = useState<Record<string, boolean>>({});
  const [castDraftByUnit, setCastDraftByUnit] = useState<Record<string, string>>({});
  const [overridingItemId, setOverridingItemId] = useState<string | null>(null);

  const unitEpisodesByUnitId = useMemo(() => {
    const map = new Map<string, { ids: Set<string>; minOrd?: number; maxOrd?: number }>();
    const list = Array.isArray(rawEpisodeOutlines)
      ? rawEpisodeOutlines
      : rawEpisodeOutlines &&
          typeof rawEpisodeOutlines === 'object' &&
          Array.isArray((rawEpisodeOutlines as { episodes?: unknown }).episodes)
        ? (rawEpisodeOutlines as { episodes: unknown[] }).episodes
        : [];
    list.forEach((raw, idx) => {
      if (!raw || typeof raw !== 'object') return;
      const rec = raw as Record<string, unknown>;
      const unitId = typeof rec.story_unit_id === 'string' ? rec.story_unit_id : '';
      const epId = typeof rec.id === 'string' ? rec.id : '';
      if (!unitId || !epId) return;
      const ord =
        typeof rec.index === 'number' && Number.isFinite(rec.index) ? rec.index + 1 : idx + 1;
      const entry = map.get(unitId) ?? { ids: new Set<string>() };
      entry.ids.add(epId);
      entry.minOrd = entry.minOrd === undefined ? ord : Math.min(entry.minOrd, ord);
      entry.maxOrd = entry.maxOrd === undefined ? ord : Math.max(entry.maxOrd, ord);
      map.set(unitId, entry);
    });
    return map;
  }, [rawEpisodeOutlines]);

  const handleOverrideUnitUndercurrent = async (
    item: OutlineUnitUndercurrentMatch,
    action: Extract<WorldSimV2OverrideAction, 'defer' | 'ignore'>,
  ) => {
    if (locked || overridingItemId === item.itemId) return;
    setOverridingItemId(item.itemId);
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
              ? t('outlinePage.undercurrent.overrideDeferredToast', { title: item.title })
              : t('outlinePage.undercurrent.overrideIgnoredToast', { title: item.title }),
            'info',
          );
      } else {
        useToastStore
          .getState()
          .showToast(t('outlinePage.undercurrent.overrideFailedToast'), 'warning');
      }
    } finally {
      setOverridingItemId(null);
    }
  };

  const handleOpenUndercurrentClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
  };

  const routeLocationOptions = useMemo(() => {
    const out: Array<{ value: string; label: string }> = [];
    const seenValues = new Set<string>();
    const seenCardIds = new Set<string>();
    for (const binding of atlasSnapshot?.locationBindings ?? []) {
      const value = binding.objectId;
      if (!value || seenValues.has(value)) continue;
      seenValues.add(value);
      if (binding.locationId) seenCardIds.add(binding.locationId);
      const cardName = binding.locationId
        ? assetCards?.find((c) => c.id === binding.locationId)?.name?.trim()
        : undefined;
      out.push({ value, label: cardName || binding.title || value });
    }
    for (const card of assetCards ?? []) {
      if (card.type !== 'location' || !card.id) continue;
      if (seenCardIds.has(card.id) || seenValues.has(card.id)) continue;
      seenCardIds.add(card.id);
      seenValues.add(card.id);
      out.push({ value: card.id, label: card.name?.trim() || card.id });
    }
    return out;
  }, [atlasSnapshot, assetCards]);

  // Anti-clutter guard: in skeleton mode, keep empty story_units collapsed behind a 1-line opt-in pill.
  if (isSkeletonMode && units.length === 0 && !skeletonExpanded) {
    return (
      <div className="outline-story-units-collapsed" data-testid="story-units-skeleton-collapsed">
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="add" />}
          disabled={locked}
          data-testid="story-units-skeleton-toggle"
          onClick={() => setSkeletonExpanded(true)}
        >
          {t('outlinePage.storyUnits.skeletonCollapsedToggle', { count: 0 })}
        </Button>
      </div>
    );
  }

  const handleAddUnit = () => {
    if (locked) return;
    const nextIndex = units.length + 1;
    const newUnit: StoryUnit = {
      id: `unit-${randomUUID().slice(0, 8)}`,
      phase_ref: phaseId,
      title: t('outlinePage.storyUnits.defaultUnitTitle', { index: nextIndex }),
      estimated_episodes: 5,
    };
    onChangeUnits([...units, newUnit]);
  };

  const handleUpdateUnit = (unitId: string, patch: Partial<StoryUnit>) => {
    if (locked) return;
    onChangeUnits(units.map((u) => (u.id === unitId ? { ...u, ...patch, id: u.id } : u)));
  };

  const handleUpdateSixStep = (unitId: string, stepKey: keyof StoryUnitSixSteps, value: string) => {
    if (locked) return;
    onChangeUnits(
      units.map((u) => {
        if (u.id !== unitId) return u;
        const nextSteps = updateNormalizedSixSteps(u, stepKey, value);
        return {
          ...u,
          six_steps: nextSteps,
        };
      }),
    );
  };

  const handleAddCastMember = (unitId: string) => {
    if (locked) return;
    const raw = (castDraftByUnit[unitId] ?? '').trim();
    if (!raw) return;
    const target = units.find((u) => u.id === unitId);
    if (!target) return;
    const nextCast: StoryUnitFunctionalCastMember[] = [...(target.functional_cast ?? []), raw];
    handleUpdateUnit(unitId, { functional_cast: nextCast });
    setCastDraftByUnit((prev) => ({ ...prev, [unitId]: '' }));
  };

  const handleRemoveCastMember = (unitId: string, memberIdx: number) => {
    if (locked) return;
    const target = units.find((u) => u.id === unitId);
    if (!target?.functional_cast) return;
    const nextCast = target.functional_cast.filter((_, i) => i !== memberIdx);
    handleUpdateUnit(unitId, { functional_cast: nextCast.length > 0 ? nextCast : undefined });
  };

  const handleMoveUnit = (from: number, to: number) => {
    if (locked || to < 0 || to >= units.length || from === to) return;
    const next = [...units];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChangeUnits(next);
  };

  const handleRemoveUnit = (unitId: string) => {
    if (locked) return;
    onChangeUnits(units.filter((u) => u.id !== unitId));
  };

  const toggleSixSteps = (unitId: string) => {
    setExpandedSixStepsIds((prev) => ({ ...prev, [unitId]: !prev[unitId] }));
  };

  return (
    <section
      className="outline-story-units-section"
      data-section="story-units"
      data-testid="story-units-section"
    >
      <div className="outline-story-units-head">
        <div className="outline-story-units-head__left">
          <h4 className="outline-pane-section-title">{t('outlinePage.storyUnits.sectionTitle')}</h4>
          {units.length > 0 && (
            <Badge appearance="tint" color="informative" size="small">
              {t('outlinePage.storyUnits.unitCountBadge', { count: units.length })}
            </Badge>
          )}
          <OutlineHint text={t('outlinePage.storyUnits.sectionHint')} />
        </div>

        <div className="outline-story-units-head__actions">
          {isSkeletonMode && units.length === 0 && (
            <Button size="small" appearance="subtle" onClick={() => setSkeletonExpanded(false)}>
              {t('outlinePage.storyUnits.skeletonCollapseBtn')}
            </Button>
          )}
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            disabled={locked}
            data-testid="add-story-unit-btn"
            onClick={handleAddUnit}
          >
            {t('outlinePage.storyUnits.addUnitBtn')}
          </Button>
        </div>
      </div>

      {units.length === 0 ? (
        <p className="outline-pane-empty">{t('outlinePage.storyUnits.emptyHint')}</p>
      ) : (
        <div className="outline-story-units-list">
          {units.map((unit, idx) => {
            const sixOpen = Boolean(expandedSixStepsIds[unit.id]);
            const routeOpen = Boolean(expandedRouteIds[unit.id]);
            const plotModeValue = unit.plot_mode?.trim() ?? '';
            const hasCustomPlotMode =
              plotModeValue.length > 0 && !PLOT_MODE_VALUES.has(plotModeValue);
            const lineRoleValue = unit.line_role?.trim() ?? '';
            const hasCustomLineRole =
              lineRoleValue.length > 0 && !PLOT_LINE_FUNCTION_VALUES.has(lineRoleValue);
            const castList = unit.functional_cast ?? [];
            const routeSummary = resolveStoryUnitRoute(unit, {
              phaseLocationRefs,
              assetCards,
              atlasSnapshot,
            });
            const originVal = unit.spatial_trajectory?.originObjectId ?? '';
            const destVal = unit.spatial_trajectory?.destinationObjectId ?? '';
            const unitEpInfo = unitEpisodesByUnitId.get(unit.id);
            const unitUndercurrents = matchUnitUndercurrents(worldSimDashboard, {
              unitEpisodeIds: unitEpInfo?.ids ?? new Set<string>(),
              chapterRange:
                unitEpInfo?.minOrd !== undefined && unitEpInfo?.maxOrd !== undefined
                  ? { from: unitEpInfo.minOrd, to: unitEpInfo.maxOrd }
                  : null,
              locationRefs: routeSummary.stopRefs,
            });
            const primaryUndercurrent = unitUndercurrents[0] ?? null;
            const unitVisualCandidate = matchUnitVisualDirectorCandidate(visualDirectorPlan, {
              unitId: unit.id,
              unitEpisodeIds: unitEpInfo?.ids,
            });

            const updateTrajectoryField = (
              field: 'originObjectId' | 'destinationObjectId',
              val: string,
            ) => {
              const nextTraj = {
                ...(unit.spatial_trajectory ?? {}),
                [field]: val.trim() || undefined,
              };
              const hasAny = Boolean(
                nextTraj.originObjectId ||
                  nextTraj.destinationObjectId ||
                  (nextTraj.waypointObjectIds && nextTraj.waypointObjectIds.length > 0) ||
                  nextTraj.prerequisiteExpedition,
              );
              handleUpdateUnit(unit.id, {
                spatial_trajectory: hasAny ? nextTraj : undefined,
              });
            };

            return (
              <div key={unit.id} className="outline-story-unit-card" data-story-unit-id={unit.id}>
                {/* Row 1: Full-width Unit Index + Title */}
                <div className="outline-story-unit-card__title-row">
                  <span className="outline-story-unit-index">U{idx + 1}</span>
                  <Input
                    size="small"
                    className="outline-story-unit-title-input"
                    readOnly={locked}
                    value={unit.title ?? ''}
                    title={unit.title ?? ''}
                    placeholder={t('outlinePage.storyUnits.unitTitlePlaceholder')}
                    aria-label={t('outlinePage.storyUnits.unitTitlePlaceholder')}
                    onChange={(e) => handleUpdateUnit(unit.id, { title: e.target.value })}
                  />
                </div>

                {/* Row 2: Estimated Episodes (with unit) + Reorder/Delete Controls */}
                <div className="outline-story-unit-card__controls-row">
                  <div className="outline-story-unit-eps-wrap">
                    <span className="outline-pane-label">
                      {t('outlinePage.storyUnits.estimatedEpisodesLabel')}
                    </span>
                    <Input
                      size="small"
                      type="number"
                      min={1}
                      max={30}
                      className="outline-story-unit-eps-input"
                      readOnly={locked}
                      aria-label={t('outlinePage.storyUnits.estimatedEpisodesLabel')}
                      title={t('outlinePage.storyUnits.estimatedEpisodesLabel')}
                      contentAfter={
                        <span className="outline-story-unit-eps-unit">
                          {t('outlinePage.storyUnits.episodesUnitShort')}
                        </span>
                      }
                      value={
                        unit.estimated_episodes === undefined ? '' : String(unit.estimated_episodes)
                      }
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (!raw) {
                          handleUpdateUnit(unit.id, { estimated_episodes: undefined });
                          return;
                        }
                        const n = Math.max(1, Math.floor(Number(raw)));
                        if (Number.isFinite(n)) {
                          handleUpdateUnit(unit.id, { estimated_episodes: n });
                        }
                      }}
                    />
                  </div>
                  <div className="outline-story-unit-actions">
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="chevronUp" />}
                      disabled={locked || idx === 0}
                      aria-label={t('outlinePage.storyUnits.moveUpAria')}
                      onClick={() => handleMoveUnit(idx, idx - 1)}
                    />
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="chevronDown" />}
                      disabled={locked || idx === units.length - 1}
                      aria-label={t('outlinePage.storyUnits.moveDownAria')}
                      onClick={() => handleMoveUnit(idx, idx + 1)}
                    />
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      disabled={locked}
                      data-testid={`remove-story-unit-${unit.id}`}
                      aria-label={t('outlinePage.storyUnits.removeUnitAria', {
                        title: unit.title || unit.id,
                      })}
                      onClick={() => handleRemoveUnit(unit.id)}
                    />
                  </div>
                </div>

                {/* Wave 9A Batch 9A.3: 温和暗流微条（仅在命中预计暗流/延迟涟漪时出现） */}
                {primaryUndercurrent && (
                  <div
                    className="outline-unit-undercurrent-strip"
                    data-testid={`unit-undercurrent-${unit.id}`}
                    data-undercurrent-item-id={primaryUndercurrent.itemId}
                  >
                    <div className="outline-unit-undercurrent-strip__copy">
                      <span className="outline-unit-undercurrent-strip__badge">
                        {t('outlinePage.undercurrent.stripLabel')}
                      </span>
                      <span className="outline-unit-undercurrent-strip__text">
                        {t('outlinePage.undercurrent.collisionSummary', {
                          title: primaryUndercurrent.title,
                          detail: primaryUndercurrent.summary,
                        })}
                      </span>
                      {primaryUndercurrent.etaChapter !== undefined && (
                        <span className="outline-unit-undercurrent-strip__eta">
                          {t('outlinePage.undercurrent.rippleEta', {
                            chapter: primaryUndercurrent.etaChapter,
                          })}
                        </span>
                      )}
                      {unitUndercurrents.length > 1 && (
                        <span className="outline-unit-undercurrent-strip__eta">
                          {t('outlinePage.undercurrent.moreCount', {
                            count: unitUndercurrents.length - 1,
                          })}
                        </span>
                      )}
                    </div>
                    <div className="outline-unit-undercurrent-strip__actions">
                      <Button
                        size="small"
                        appearance="subtle"
                        onClick={handleOpenUndercurrentClock}
                      >
                        {t('outlinePage.undercurrent.openClockBtn')}
                      </Button>
                      <Menu positioning="below-end">
                        <MenuTrigger disableButtonEnhancement>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="history" />}
                            disabled={locked || overridingItemId === primaryUndercurrent.itemId}
                            data-testid={`unit-undercurrent-override-${unit.id}`}
                            aria-label={t('outlinePage.undercurrent.overrideMenuAria')}
                          >
                            {t('outlinePage.undercurrent.overrideTrigger')}
                          </Button>
                        </MenuTrigger>
                        <MenuPopover>
                          <MenuList>
                            <MenuItem
                              data-testid={`unit-undercurrent-defer-${unit.id}`}
                              onClick={() =>
                                void handleOverrideUnitUndercurrent(primaryUndercurrent, 'defer')
                              }
                            >
                              {t('outlinePage.undercurrent.overrideDefer')}
                            </MenuItem>
                            <MenuItem
                              data-testid={`unit-undercurrent-ignore-${unit.id}`}
                              onClick={() =>
                                void handleOverrideUnitUndercurrent(primaryUndercurrent, 'ignore')
                              }
                            >
                              {t('outlinePage.undercurrent.overrideIgnore')}
                            </MenuItem>
                          </MenuList>
                        </MenuPopover>
                      </Menu>
                    </div>
                  </div>
                )}
                <OutlineVisualDirectorStrip
                  candidate={unitVisualCandidate}
                  testId={`unit-visual-director-${unit.id}`}
                />

                <div className="outline-story-unit-meta-row">
                  <div className="outline-story-unit-select-wrap">
                    <label className="outline-pane-label">
                      {t('outlinePage.storyUnits.plotModeLabel')}
                    </label>
                    <Select
                      size="small"
                      disabled={locked}
                      data-testid={`unit-plot-mode-${unit.id}`}
                      aria-label={t('outlinePage.storyUnits.plotModeLabel')}
                      value={plotModeValue}
                      onChange={(e) =>
                        handleUpdateUnit(unit.id, {
                          plot_mode: e.target.value || undefined,
                        })
                      }
                    >
                      <option value="">{t('outlinePage.storyUnits.plotModeUnset')}</option>
                      {hasCustomPlotMode && (
                        <option value={plotModeValue}>
                          {t('outlinePage.storyUnits.customCurrentValueOption', {
                            value: plotModeValue,
                          })}
                        </option>
                      )}
                      {PLOT_MODE_VOCAB.map((entry) => (
                        <option key={entry.value} value={entry.value}>
                          {entry.value}
                        </option>
                      ))}
                    </Select>
                  </div>

                  <div className="outline-story-unit-select-wrap">
                    <label className="outline-pane-label">
                      {t('outlinePage.storyUnits.lineRoleLabel')}
                    </label>
                    <Select
                      size="small"
                      disabled={locked}
                      data-testid={`unit-line-role-${unit.id}`}
                      aria-label={t('outlinePage.storyUnits.lineRoleLabel')}
                      value={lineRoleValue}
                      onChange={(e) =>
                        handleUpdateUnit(unit.id, {
                          line_role: e.target.value || undefined,
                        })
                      }
                    >
                      <option value="">{t('outlinePage.storyUnits.lineRoleUnset')}</option>
                      {hasCustomLineRole && (
                        <option value={lineRoleValue}>
                          {t('outlinePage.storyUnits.customCurrentValueOption', {
                            value: lineRoleValue,
                          })}
                        </option>
                      )}
                      {PLOT_LINE_FUNCTION_VOCAB.map((entry) => (
                        <option key={entry.value} value={entry.value}>
                          {entry.value}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>

                {/* Wave 8B: StoryUnit 行进路线胶囊 + 世界图册查看单元行进路线 */}
                <div
                  className="outline-unit-route-row"
                  data-testid={`unit-spatial-route-${unit.id}`}
                >
                  <span
                    className={`outline-unit-route-span${routeSummary.spanText ? '' : ' is-unset'}`}
                    data-testid={`unit-route-span-${unit.id}`}
                    title={
                      routeSummary.stopLabels.length > 0
                        ? routeSummary.stopLabels.join(' → ')
                        : t('outlinePage.spatial.unitRouteUnset')
                    }
                  >
                    <LocationRegular aria-hidden="true" />
                    <span>{routeSummary.spanText ?? t('outlinePage.spatial.unitRouteUnset')}</span>
                  </span>
                  <div className="outline-unit-route-actions">
                    {!locked && routeLocationOptions.length > 0 && (
                      <Button
                        size="small"
                        appearance="subtle"
                        data-testid={`unit-route-edit-toggle-${unit.id}`}
                        onClick={() =>
                          setExpandedRouteIds((prev) => ({ ...prev, [unit.id]: !routeOpen }))
                        }
                      >
                        {routeOpen
                          ? t('outlinePage.spatial.unitRouteEditClose')
                          : t('outlinePage.spatial.unitRouteEditToggle')}
                      </Button>
                    )}
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<MapRegular />}
                      disabled={!projectPath}
                      data-testid={`unit-view-atlas-route-${unit.id}`}
                      onClick={() => {
                        if (!projectPath) return;
                        focusWorldMap(
                          projectPath,
                          {
                            kind: 'story-unit-route',
                            phaseId,
                            unitId: unit.id,
                            ...(routeSummary.stopRefs.length > 0
                              ? { locationRefs: routeSummary.stopRefs }
                              : {}),
                          },
                          {
                            returnOrigin: {
                              page: 'outline',
                              label: unit.title || unit.id,
                              contextId: unit.id,
                            },
                          },
                        );
                      }}
                    >
                      {t('outlinePage.spatial.unitRouteViewAtlasBtn')}
                    </Button>
                  </div>
                </div>

                {routeOpen && !locked && routeLocationOptions.length > 0 && (
                  <div
                    className="outline-unit-route-editor"
                    data-testid={`unit-route-editor-${unit.id}`}
                  >
                    <div className="outline-story-unit-select-wrap">
                      <label className="outline-pane-label">
                        {t('outlinePage.spatial.unitRouteOriginLabel')}
                      </label>
                      <Select
                        size="small"
                        disabled={locked}
                        data-testid={`unit-route-origin-${unit.id}`}
                        aria-label={t('outlinePage.spatial.unitRouteOriginLabel')}
                        value={originVal}
                        onChange={(e) => updateTrajectoryField('originObjectId', e.target.value)}
                      >
                        <option value="">{t('outlinePage.spatial.unitRouteUnsetOption')}</option>
                        {originVal &&
                          !routeLocationOptions.some((opt) => opt.value === originVal) && (
                            <option value={originVal}>
                              {
                                resolveOutlineLocationInfo(originVal, assetCards, atlasSnapshot)
                                  .label
                              }
                            </option>
                          )}
                        {routeLocationOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="outline-story-unit-select-wrap">
                      <label className="outline-pane-label">
                        {t('outlinePage.spatial.unitRouteDestLabel')}
                      </label>
                      <Select
                        size="small"
                        disabled={locked}
                        data-testid={`unit-route-dest-${unit.id}`}
                        aria-label={t('outlinePage.spatial.unitRouteDestLabel')}
                        value={destVal}
                        onChange={(e) =>
                          updateTrajectoryField('destinationObjectId', e.target.value)
                        }
                      >
                        <option value="">{t('outlinePage.spatial.unitRouteUnsetOption')}</option>
                        {destVal && !routeLocationOptions.some((opt) => opt.value === destVal) && (
                          <option value={destVal}>
                            {resolveOutlineLocationInfo(destVal, assetCards, atlasSnapshot).label}
                          </option>
                        )}
                        {routeLocationOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                  </div>
                )}

                {/* Functional Cast (always visible when populated, editable when six-steps drawer is open) */}
                {(castList.length > 0 || sixOpen) && (
                  <div
                    className="outline-story-unit-cast"
                    data-testid={`unit-functional-cast-${unit.id}`}
                  >
                    <span className="outline-pane-label">
                      {t('outlinePage.storyUnits.functionalCastLabel')}
                    </span>
                    {castList.length > 0 ? (
                      <div className="outline-story-unit-cast-chips">
                        {castList.map((member, mIdx) => {
                          const formatted = formatCastMember(member, assetCards);
                          return (
                            <span
                              key={`${unit.id}-cast-${mIdx}`}
                              className="outline-story-unit-cast-chip"
                              title={formatted.purpose}
                            >
                              <span className="outline-story-unit-cast-chip__name">
                                {formatted.primary}
                              </span>
                              {formatted.role && (
                                <span className="outline-story-unit-cast-chip__role">
                                  · {formatted.role}
                                </span>
                              )}
                              {!locked && (
                                <Button
                                  appearance="transparent"
                                  size="small"
                                  type="button"
                                  className="outline-story-unit-cast-chip__remove"
                                  aria-label={t('outlinePage.storyUnits.functionalCastRemoveAria', {
                                    name: formatted.primary,
                                  })}
                                  onClick={() => handleRemoveCastMember(unit.id, mIdx)}
                                >
                                  ×
                                </Button>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    ) : (
                      <span className="outline-story-unit-cast-empty">
                        {t('outlinePage.storyUnits.functionalCastEmpty')}
                      </span>
                    )}
                    {sixOpen && !locked && (
                      <div className="outline-story-unit-cast-add-row">
                        <Input
                          size="small"
                          className="outline-story-unit-cast-input"
                          value={castDraftByUnit[unit.id] ?? ''}
                          placeholder={t('outlinePage.storyUnits.functionalCastAddPlaceholder')}
                          aria-label={t('outlinePage.storyUnits.functionalCastAddPlaceholder')}
                          onChange={(e) =>
                            setCastDraftByUnit((prev) => ({ ...prev, [unit.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              handleAddCastMember(unit.id);
                            }
                          }}
                        />
                        <Button
                          size="small"
                          appearance="subtle"
                          onClick={() => handleAddCastMember(unit.id)}
                        >
                          {t('outlinePage.storyUnits.functionalCastAddBtn')}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <div className="outline-story-unit-steps-toggle-row">
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid={`toggle-six-steps-${unit.id}`}
                    onClick={() => toggleSixSteps(unit.id)}
                  >
                    {sixOpen
                      ? t('outlinePage.storyUnits.sixStepsToggleOpen')
                      : t('outlinePage.storyUnits.sixStepsToggleClosed')}
                  </Button>
                </div>

                {sixOpen &&
                  (() => {
                    const normalizedSteps = normalizeStoryUnitSixSteps(unit);
                    return (
                      <div
                        className="outline-story-unit-steps-grid"
                        data-testid={`unit-six-steps-${unit.id}`}
                      >
                        {SIX_STEP_KEYS.map((stepKey) => (
                          <div key={stepKey} className="outline-story-unit-step-cell">
                            <label className="outline-pane-label">
                              {t(`outlinePage.storyUnits.step_${stepKey}`)}
                            </label>
                            <AutoGrowTextarea
                              size="small"
                              rows={1}
                              readOnly={locked}
                              value={normalizedSteps?.[stepKey] ?? ''}
                              placeholder="—"
                              onChange={(e) =>
                                handleUpdateSixStep(unit.id, stepKey, e.target.value)
                              }
                            />
                          </div>
                        ))}
                      </div>
                    );
                  })()}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
