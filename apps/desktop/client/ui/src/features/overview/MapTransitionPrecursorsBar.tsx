import { useMemo, useState } from 'react';
import type { OutlinePhase } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { LocationRegular, MapRegular, OpenRegular, ShieldRegular } from '@fluentui/react-icons';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface OverviewLocationCardLite {
  id: string;
  name: string;
  progressionTier?: {
    levelRange?: string;
    ceilingLimit?: string;
    coreResources?: string[];
    localPowerRegime?: string;
  } | null;
}

export interface MapTransitionPrecursorsBarProps {
  phases: readonly OutlinePhase[];
  locationCards: readonly OverviewLocationCardLite[];
  projectPath: string | null;
  outlineLocked: boolean;
  isSandboxShowcase: boolean;
  onUpdateTransitionTrigger: (phaseIndex: number, value: string) => void;
  onFocusPhaseAtlas: (
    phase: OutlinePhase,
    phaseIndex: number,
    displayTitle: string,
    locationRefs: string[],
  ) => void;
  t: Translate;
}

function countPhasePrecursors(phase: OutlinePhase): number {
  const legacy = phase.map_change_precursors;
  let legacyCount = 0;
  if (legacy?.next_map_hint?.trim()) legacyCount += 1;
  if (legacy?.current_map_exhausted?.trim()) legacyCount += 1;
  if (legacy?.protagonist_ready?.trim()) legacyCount += 1;
  const structuredCount = phase.spatial_anchor?.transitionPrecursors?.length ?? 0;
  return Math.min(3, Math.max(legacyCount, structuredCount));
}

export function MapTransitionPrecursorsBar({
  phases,
  locationCards,
  projectPath,
  outlineLocked,
  isSandboxShowcase,
  onUpdateTransitionTrigger,
  onFocusPhaseAtlas,
  t,
}: MapTransitionPrecursorsBarProps) {
  const [expanded, setExpanded] = useState(false);

  const locationById = useMemo(() => new Map(locationCards.map((c) => [c.id, c])), [locationCards]);

  const transitions = useMemo(() => {
    if (phases.length < 2) return [];
    return phases.slice(1).map((nextPhase, offset) => {
      const nextIndex = offset + 1;
      const prevPhase = phases[offset]!;
      const prevId = prevPhase.id || `phase-${offset + 1}`;
      const nextId = nextPhase.id || `phase-${nextIndex + 1}`;
      const prevTitle =
        prevPhase.title?.trim() || t('overviewSetup.volumeDefaultTitle', { index: offset + 1 });
      const nextTitle =
        nextPhase.title?.trim() || t('overviewSetup.volumeDefaultTitle', { index: nextIndex + 1 });

      const prevRefs = prevPhase.map_location_refs ?? [];
      const nextRefs = nextPhase.map_location_refs ?? [];
      const prevRefSet = new Set(prevRefs);
      const newlyIntroducedRefs = nextRefs.filter((ref) => !prevRefSet.has(ref));
      const mergedFocusRefs = Array.from(new Set([...nextRefs, ...prevRefs]));

      const prevLocationNames = prevRefs.map((id) => locationById.get(id)?.name ?? id);
      const nextLocationNames = nextRefs.map((id) => locationById.get(id)?.name ?? id);

      const tierCards = (newlyIntroducedRefs.length > 0 ? newlyIntroducedRefs : nextRefs)
        .map((id) => locationById.get(id))
        .filter((c): c is OverviewLocationCardLite => Boolean(c));
      const levelRanges = Array.from(
        new Set(
          tierCards
            .map((c) => c.progressionTier?.levelRange?.trim())
            .filter((v): v is string => Boolean(v)),
        ),
      );
      const ceilingLimits = Array.from(
        new Set(
          tierCards
            .map((c) => c.progressionTier?.ceilingLimit?.trim())
            .filter((v): v is string => Boolean(v)),
        ),
      );

      const filledPrecursors = Math.max(
        countPhasePrecursors(prevPhase),
        countPhasePrecursors(nextPhase),
      );
      const triggerText = nextPhase.map_transition_trigger ?? '';
      const isCrossRegionShift =
        newlyIntroducedRefs.length > 0 || triggerText.trim().length > 0 || filledPrecursors > 0;

      return {
        prevPhase,
        nextPhase,
        prevIndex: offset,
        nextIndex,
        prevId,
        nextId,
        prevTitle,
        nextTitle,
        prevLocationNames,
        nextLocationNames,
        newlyIntroducedRefs,
        mergedFocusRefs,
        levelRanges,
        ceilingLimits,
        filledPrecursors,
        triggerText,
        isCrossRegionShift,
      };
    });
  }, [phases, locationById, t]);

  if (phases.length < 2) {
    return null;
  }

  const crossRegionShiftCount = transitions.filter((item) => item.isCrossRegionShift).length;

  return (
    <div
      className={`overview-precursors-bar${expanded ? ' is-expanded' : ''}`}
      data-testid="map-transition-precursors-bar"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="overview-precursors-bar__summary">
        <button
          type="button"
          className="overview-precursors-bar__toggle"
          aria-expanded={expanded}
          aria-controls={expanded ? 'overview-precursors-bar-body' : undefined}
          aria-label={
            expanded
              ? t('overviewSetup.precursorsBarCollapseAria')
              : t('overviewSetup.precursorsBarExpandAria')
          }
          data-testid="map-transition-precursors-toggle"
          onClick={() => setExpanded((v) => !v)}
        >
          <MapRegular aria-hidden="true" className="overview-precursors-bar__icon" />
          <span className="overview-precursors-bar__label">
            {crossRegionShiftCount > 0
              ? t('overviewSetup.precursorsBarToggle', { count: crossRegionShiftCount })
              : t('overviewSetup.precursorsBarEmptyCount')}
          </span>
          <FluentIcon
            name="chevronRight"
            className={`overview-precursors-bar__chevron overview-chevron--right${expanded ? ' is-open' : ''}`}
          />
        </button>
      </div>

      <SpringCollapse
        open={expanded}
        id="overview-precursors-bar-body"
        className="overview-collapse-host"
      >
        <div className="overview-precursors-bar__body" data-testid="map-transition-precursors-body">
          <p className="overview-precursors-bar__subtitle">
            {t('overviewSetup.precursorsBarSubtitle')}
          </p>

          <div className="overview-precursors-list">
            {transitions.map((tr) => (
              <div
                key={`${tr.prevId}->${tr.nextId}`}
                className="overview-precursors-row"
                data-transition-pair={`${tr.prevId}->${tr.nextId}`}
              >
                <div className="overview-precursors-row__head">
                  <span className="overview-precursors-row__volumes">
                    {t('overviewSetup.volumeIndexBadge', { index: tr.prevIndex + 1 })} ·{' '}
                    {tr.prevTitle}
                    {' → '}
                    {t('overviewSetup.volumeIndexBadge', { index: tr.nextIndex + 1 })} ·{' '}
                    {tr.nextTitle}
                  </span>
                  <div className="overview-precursors-row__head-actions">
                    {tr.newlyIntroducedRefs.length > 0 && (
                      <Badge appearance="tint" color="informative" size="small">
                        {t('overviewSetup.precursorsNewStageBadge')}
                      </Badge>
                    )}
                    {tr.filledPrecursors > 0 && (
                      <Badge
                        appearance="tint"
                        color={tr.filledPrecursors >= 3 ? 'success' : 'informative'}
                        size="small"
                        data-testid={`precursors-checklist-badge-${tr.nextId}`}
                      >
                        {t('overviewSetup.precursorsChecklistSummary', {
                          filled: tr.filledPrecursors,
                        })}
                      </Badge>
                    )}
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<OpenRegular />}
                      iconPosition="after"
                      disabled={!projectPath}
                      data-testid={`precursors-atlas-jump-${tr.nextId}`}
                      onClick={() =>
                        onFocusPhaseAtlas(
                          tr.nextPhase,
                          tr.nextIndex,
                          tr.nextTitle,
                          tr.mergedFocusRefs,
                        )
                      }
                    >
                      {t('overviewSetup.precursorsViewAtlasBtn')}
                    </Button>
                  </div>
                </div>

                <div className="overview-precursors-row__grid">
                  {/* Col 1: Previous Stage -> Next Stage */}
                  <div className="overview-precursors-cell">
                    <span className="overview-precursors-cell__label">
                      <LocationRegular
                        aria-hidden="true"
                        className="overview-precursors-cell__icon"
                      />
                      {t('overviewSetup.precursorsColStage')}
                    </span>
                    <div className="overview-precursors-stage-flow">
                      <span className="overview-precursors-stage-val">
                        {tr.prevLocationNames.length > 0
                          ? tr.prevLocationNames.join('、')
                          : t('overviewSetup.precursorsStageUnset')}
                      </span>
                      <span className="overview-precursors-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="overview-precursors-stage-val is-target">
                        {tr.nextLocationNames.length > 0
                          ? tr.nextLocationNames.join('、')
                          : t('overviewSetup.precursorsStageUnset')}
                      </span>
                    </div>
                    {tr.nextLocationNames.length > 0 && tr.newlyIntroducedRefs.length === 0 && (
                      <span className="overview-precursors-cell__hint">
                        {t('overviewSetup.precursorsSameStageHint')}
                      </span>
                    )}
                  </div>

                  {/* Col 2: Protagonist Tier vs. Destination progressionTier.levelRange */}
                  <div className="overview-precursors-cell">
                    <span className="overview-precursors-cell__label">
                      <ShieldRegular
                        aria-hidden="true"
                        className="overview-precursors-cell__icon"
                      />
                      {t('overviewSetup.precursorsColTier')}
                    </span>
                    <div className="overview-precursors-stage-flow">
                      <span className="overview-precursors-stage-val">
                        {tr.prevPhase.protagonist_tier_identity?.trim() ||
                          t('overviewSetup.precursorsTierUnset')}
                      </span>
                      <span className="overview-precursors-arrow" aria-hidden="true">
                        →
                      </span>
                      <span className="overview-precursors-stage-val is-target">
                        {tr.nextPhase.protagonist_tier_identity?.trim() ||
                          t('overviewSetup.precursorsTierUnset')}
                      </span>
                    </div>
                    {tr.levelRanges.length > 0 ? (
                      <span
                        className="overview-precursors-ceiling"
                        data-testid={`precursors-level-range-${tr.nextId}`}
                      >
                        {t('overviewSetup.precursorsCeilingLabel', {
                          range: tr.levelRanges.join(' / '),
                        })}
                        {tr.ceilingLimits.length > 0
                          ? ` · ${t('overviewSetup.precursorsCeilingLimit', {
                              limit: tr.ceilingLimits.join(' / '),
                            })}`
                          : ''}
                      </span>
                    ) : tr.nextPhase.map_power_ceiling?.trim() ? (
                      <span className="overview-precursors-ceiling">
                        {t('overviewSetup.precursorsCeilingFallback', {
                          ceiling: tr.nextPhase.map_power_ceiling.trim(),
                        })}
                      </span>
                    ) : (
                      <span className="overview-precursors-cell__hint">
                        {t('overviewSetup.precursorsCeilingUnset')}
                      </span>
                    )}
                  </div>

                  {/* Col 3: Map Transition Trigger */}
                  <div className="overview-precursors-cell">
                    <span className="overview-precursors-cell__label">
                      {t('overviewSetup.precursorsColTrigger')}
                    </span>
                    <Input
                      size="small"
                      disabled={outlineLocked}
                      readOnly={isSandboxShowcase}
                      className="overview-precursors-trigger-input"
                      data-testid={`precursors-trigger-input-${tr.nextId}`}
                      aria-label={t('overviewSetup.precursorsTriggerAria', {
                        title: tr.nextTitle,
                      })}
                      placeholder={t('overviewSetup.precursorsTriggerPlaceholder')}
                      value={tr.triggerText}
                      onChange={(_, data) => onUpdateTransitionTrigger(tr.nextIndex, data.value)}
                    />
                    {!tr.triggerText.trim() && (
                      <span className="overview-precursors-cell__hint">
                        {t('overviewSetup.precursorsMissingTriggerHint')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </SpringCollapse>
    </div>
  );
}
