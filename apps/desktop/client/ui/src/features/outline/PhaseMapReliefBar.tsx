import { useId, useMemo, useState } from 'react';
import { MapRegular } from '@fluentui/react-icons';
import type { MapChangePrecursors, OutlinePhase } from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import './outlineMirrorPrecheck.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface AssetCardLite {
  id: string;
  type?: string;
  name?: string;
}

export interface PhaseMapReliefBarProps {
  phase: OutlinePhase;
  assetCards?: readonly AssetCardLite[];
  locked: boolean;
  canFocusAtlas: boolean;
  onUpdatePhase: (id: string, patch: Partial<OutlinePhase>) => void;
  onFocusAtlas: (phase: OutlinePhase) => void;
  t: Translate;
}

function countFilledPrecursors(precursors: MapChangePrecursors | undefined): number {
  if (!precursors) return 0;
  let count = 0;
  if (precursors.next_map_hint?.trim()) count += 1;
  if (precursors.current_map_exhausted?.trim()) count += 1;
  if (precursors.protagonist_ready?.trim()) count += 1;
  return count;
}

/**
 * Wave 8A V3：「🗺️ 换图与调剂 ▾」默认折叠一行摘要条。
 * 展开后以零嵌套扁平网格编辑换地图战力上限、触发契机、换地图三前兆、工具势力与副业调剂，
 * 并提供一键 `↗ Atlas` 调用 `focusWorldMap` 聚焦本卷舞台。
 */
export function PhaseMapReliefBar({
  phase,
  assetCards = [],
  locked,
  canFocusAtlas,
  onUpdatePhase,
  onFocusAtlas,
  t,
}: PhaseMapReliefBarProps) {
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const [factionDraft, setFactionDraft] = useState('');

  const locationCards = useMemo(
    () => assetCards.filter((c) => c.type === 'location' && typeof c.id === 'string'),
    [assetCards],
  );
  const orgCards = useMemo(
    () => assetCards.filter((c) => c.type === 'organization' && typeof c.id === 'string'),
    [assetCards],
  );
  const cardNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of assetCards) {
      if (c.id) map.set(c.id, c.name?.trim() || c.id);
    }
    return map;
  }, [assetCards]);

  const precursors = phase.map_change_precursors ?? {};
  const filledPrecursors = countFilledPrecursors(precursors);
  const toolFactions = phase.tool_faction_refs ?? [];
  const mapLocations = phase.map_location_refs ?? [];

  const summaryItems: { label: string; detail: string }[] = [];
  const tierParts = [
    phase.protagonist_tier_identity?.trim(),
    phase.map_power_ceiling?.trim(),
  ].filter((v): v is string => Boolean(v));
  if (tierParts.length > 0) {
    summaryItems.push({
      label: `${t('outlinePage.v3.mapPowerCeilingLabel')} · ${tierParts.length}`,
      detail: tierParts.join(' · '),
    });
  }
  if (filledPrecursors > 0) {
    summaryItems.push({
      label: t('outlinePage.v3.precursorsFilledBadge', { count: filledPrecursors }),
      detail: [
        precursors.next_map_hint,
        precursors.current_map_exhausted,
        precursors.protagonist_ready,
      ]
        .filter((v): v is string => Boolean(v?.trim()))
        .join(' / '),
    });
  }
  if (phase.side_profession_relief?.trim()) {
    summaryItems.push({
      label: t('outlinePage.v3.sideProfessionReliefLabel'),
      detail: phase.side_profession_relief.trim(),
    });
  }

  const updatePrecursor = (key: keyof MapChangePrecursors, value: string) => {
    if (locked) return;
    const next: MapChangePrecursors = {
      ...precursors,
      [key]: value || undefined,
    };
    const hasAny = Boolean(
      next.next_map_hint?.trim() ||
        next.current_map_exhausted?.trim() ||
        next.protagonist_ready?.trim(),
    );
    onUpdatePhase(phase.id, { map_change_precursors: hasAny ? next : undefined });
  };

  const addToolFaction = (ref: string) => {
    if (locked) return;
    const clean = ref.trim();
    if (!clean || toolFactions.includes(clean)) return;
    onUpdatePhase(phase.id, { tool_faction_refs: [...toolFactions, clean] });
  };

  const removeToolFaction = (ref: string) => {
    if (locked) return;
    const next = toolFactions.filter((item) => item !== ref);
    onUpdatePhase(phase.id, { tool_faction_refs: next.length > 0 ? next : undefined });
  };

  const addLocationRef = (ref: string) => {
    if (locked) return;
    const clean = ref.trim();
    if (!clean || mapLocations.includes(clean)) return;
    onUpdatePhase(phase.id, { map_location_refs: [...mapLocations, clean] });
  };

  const removeLocationRef = (ref: string) => {
    if (locked) return;
    const next = mapLocations.filter((item) => item !== ref);
    onUpdatePhase(phase.id, { map_location_refs: next.length > 0 ? next : undefined });
  };

  return (
    <section
      className={`outline-map-relief-bar${expanded ? ' is-expanded' : ''}`}
      data-testid="phase-map-relief-bar"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="outline-map-relief-bar__summary-row">
        <Button
          size="small"
          appearance="subtle"
          icon={
            <FluentIcon
              name="chevronRight"
              className={`outline-collapse-chevron-right${expanded ? ' is-open' : ''}`}
            />
          }
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          data-testid="phase-map-relief-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="outline-map-relief-bar__toggle-inner">
            <MapRegular aria-hidden="true" />
            <span>{t('outlinePage.v3.mapReliefToggle')}</span>
          </span>
        </Button>

        <div className="outline-map-relief-bar__pills">
          {summaryItems.length === 0 ? (
            <span className="outline-map-relief-bar__placeholder">
              {t('outlinePage.v3.mapReliefEmptySummary')}
            </span>
          ) : (
            summaryItems.map((item, idx) => (
              <span
                key={`${item.label}-${idx}`}
                className="outline-map-relief-bar__pill"
                title={item.detail || item.label}
              >
                {item.label}
              </span>
            ))
          )}
        </div>

        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="openInNew" />}
          disabled={!canFocusAtlas}
          aria-label={t('outlinePage.v3.mapReliefAtlasAria')}
          data-testid="phase-map-relief-atlas-btn"
          onClick={() => onFocusAtlas(phase)}
        >
          {t('outlinePage.v3.mapReliefAtlasBtn')}
        </Button>
      </div>

      <SpringCollapse open={expanded} id={bodyId} className="outline-collapse-motion">
        <div className="outline-map-relief-bar__body" data-testid="phase-map-relief-body">
          <div className="outline-map-relief-grid">
            <div className="outline-pane-field">
              <label className="outline-pane-label" htmlFor={`phase-tier-${phase.id}`}>
                {t('outlinePage.v3.protagonistTierLabel')}
              </label>
              <Input
                id={`phase-tier-${phase.id}`}
                size="small"
                readOnly={locked}
                value={phase.protagonist_tier_identity ?? ''}
                placeholder={t('outlinePage.v3.protagonistTierPlaceholder')}
                onChange={(e) =>
                  onUpdatePhase(phase.id, {
                    protagonist_tier_identity: e.target.value || undefined,
                  })
                }
              />
            </div>

            <div className="outline-pane-field">
              <label className="outline-pane-label" htmlFor={`phase-ceiling-${phase.id}`}>
                {t('outlinePage.v3.mapPowerCeilingLabel')}
              </label>
              <Input
                id={`phase-ceiling-${phase.id}`}
                size="small"
                readOnly={locked}
                data-testid="phase-map-power-ceiling-input"
                value={phase.map_power_ceiling ?? ''}
                placeholder={t('outlinePage.v3.mapPowerCeilingPlaceholder')}
                onChange={(e) =>
                  onUpdatePhase(phase.id, { map_power_ceiling: e.target.value || undefined })
                }
              />
            </div>

            <div className="outline-pane-field outline-map-relief-grid--wide">
              <label className="outline-pane-label" htmlFor={`phase-transition-${phase.id}`}>
                {t('outlinePage.v3.mapTransitionTriggerLabel')}
              </label>
              <AutoGrowTextarea
                id={`phase-transition-${phase.id}`}
                size="small"
                rows={1}
                readOnly={locked}
                data-testid="phase-map-transition-trigger-input"
                value={phase.map_transition_trigger ?? ''}
                placeholder={t('outlinePage.v3.mapTransitionTriggerPlaceholder')}
                onChange={(e) =>
                  onUpdatePhase(phase.id, { map_transition_trigger: e.target.value || undefined })
                }
              />
            </div>
          </div>

          <div className="outline-map-relief-precursors">
            <span className="outline-pane-label">{t('outlinePage.v3.precursorsTitle')}</span>
            <div className="outline-map-relief-precursors__cols">
              <div className="outline-pane-field">
                <label className="outline-pane-label" htmlFor={`precursor-hint-${phase.id}`}>
                  {t('outlinePage.v3.precursorNextMapHint')}
                </label>
                <Input
                  id={`precursor-hint-${phase.id}`}
                  size="small"
                  readOnly={locked}
                  data-testid="phase-precursor-next-map-hint"
                  value={precursors.next_map_hint ?? ''}
                  placeholder={t('outlinePage.v3.precursorNextMapHintPlaceholder')}
                  onChange={(e) => updatePrecursor('next_map_hint', e.target.value)}
                />
              </div>

              <div className="outline-pane-field">
                <label className="outline-pane-label" htmlFor={`precursor-exhausted-${phase.id}`}>
                  {t('outlinePage.v3.precursorExhausted')}
                </label>
                <Input
                  id={`precursor-exhausted-${phase.id}`}
                  size="small"
                  readOnly={locked}
                  data-testid="phase-precursor-exhausted"
                  value={precursors.current_map_exhausted ?? ''}
                  placeholder={t('outlinePage.v3.precursorExhaustedPlaceholder')}
                  onChange={(e) => updatePrecursor('current_map_exhausted', e.target.value)}
                />
              </div>

              <div className="outline-pane-field">
                <label className="outline-pane-label" htmlFor={`precursor-ready-${phase.id}`}>
                  {t('outlinePage.v3.precursorReady')}
                </label>
                <Input
                  id={`precursor-ready-${phase.id}`}
                  size="small"
                  readOnly={locked}
                  data-testid="phase-precursor-ready"
                  value={precursors.protagonist_ready ?? ''}
                  placeholder={t('outlinePage.v3.precursorReadyPlaceholder')}
                  onChange={(e) => updatePrecursor('protagonist_ready', e.target.value)}
                />
              </div>
            </div>
          </div>

          <div className="outline-map-relief-grid">
            <div className="outline-pane-field">
              <label className="outline-pane-label" htmlFor={`phase-side-relief-${phase.id}`}>
                {t('outlinePage.v3.sideProfessionReliefLabel')}
              </label>
              <Input
                id={`phase-side-relief-${phase.id}`}
                size="small"
                readOnly={locked}
                data-testid="phase-side-profession-relief-input"
                value={phase.side_profession_relief ?? ''}
                placeholder={t('outlinePage.v3.sideProfessionReliefPlaceholder')}
                onChange={(e) =>
                  onUpdatePhase(phase.id, { side_profession_relief: e.target.value || undefined })
                }
              />
            </div>

            <div className="outline-pane-field">
              <span className="outline-pane-label">{t('outlinePage.v3.toolFactionsLabel')}</span>
              <div className="outline-chip-inline-list" data-testid="phase-tool-factions-list">
                {toolFactions.map((ref) => (
                  <span key={ref} className="outline-story-unit-cast-chip">
                    <span>{cardNameById.get(ref) ?? ref}</span>
                    {!locked && (
                      <Button
                        appearance="transparent"
                        size="small"
                        type="button"
                        className="outline-story-unit-cast-chip__remove"
                        aria-label={`${t('outlinePage.remove')}: ${cardNameById.get(ref) ?? ref}`}
                        onClick={() => removeToolFaction(ref)}
                      >
                        ×
                      </Button>
                    )}
                  </span>
                ))}
              </div>
              {!locked && (
                <div className="outline-chip-add-controls">
                  <Input
                    size="small"
                    value={factionDraft}
                    placeholder={t('outlinePage.v3.toolFactionsPlaceholder')}
                    aria-label={t('outlinePage.v3.toolFactionsLabel')}
                    onChange={(e) => setFactionDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        addToolFaction(factionDraft);
                        setFactionDraft('');
                      }
                    }}
                  />
                  {orgCards.length > 0 && (
                    <Select
                      size="small"
                      aria-label={t('outlinePage.v3.toolFactionsSelectPlaceholder')}
                      value=""
                      onChange={(e) => {
                        if (e.target.value) addToolFaction(e.target.value);
                      }}
                    >
                      <option value="">{t('outlinePage.v3.toolFactionsSelectPlaceholder')}</option>
                      {orgCards.map((org) => (
                        <option key={org.id} value={org.id}>
                          {org.name?.trim() || org.id}
                        </option>
                      ))}
                    </Select>
                  )}
                </div>
              )}
            </div>

            {locationCards.length > 0 && (
              <div className="outline-pane-field outline-map-relief-grid--wide">
                <span className="outline-pane-label">{t('outlinePage.v3.mapLocationsLabel')}</span>
                <div className="outline-chip-inline-list">
                  {mapLocations.map((ref) => (
                    <span key={ref} className="outline-story-unit-cast-chip">
                      <span>{cardNameById.get(ref) ?? ref}</span>
                      {!locked && (
                        <Button
                          appearance="transparent"
                          size="small"
                          type="button"
                          className="outline-story-unit-cast-chip__remove"
                          aria-label={`${t('outlinePage.remove')}: ${cardNameById.get(ref) ?? ref}`}
                          onClick={() => removeLocationRef(ref)}
                        >
                          ×
                        </Button>
                      )}
                    </span>
                  ))}
                  {!locked && (
                    <Select
                      size="small"
                      aria-label={t('outlinePage.v3.mapLocationsSelectPlaceholder')}
                      value=""
                      onChange={(e) => {
                        if (e.target.value) addLocationRef(e.target.value);
                      }}
                    >
                      <option value="">{t('outlinePage.v3.mapLocationsSelectPlaceholder')}</option>
                      {locationCards.map((loc) => (
                        <option key={loc.id} value={loc.id}>
                          {loc.name?.trim() || loc.id}
                        </option>
                      ))}
                    </Select>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </SpringCollapse>
    </section>
  );
}
