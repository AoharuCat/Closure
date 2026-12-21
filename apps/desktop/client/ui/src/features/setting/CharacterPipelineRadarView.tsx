import { useMemo } from 'react';
import {
  ONION_REVEAL_LAYERS,
  compareOnionRevealLayer,
  deriveCharacterPipelineRadar,
  type ArcBeat,
  type AssetCard,
  type CharacterAssetCard,
  type CharacterPipelineRadarEntry,
  type CharacterPresenceRecord,
  type CharacterTier,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeGrowthCurveList } from './CharacterGrowthCurveSection';
import {
  ONION_LAYER_LABEL_KEYS,
  ONION_LAYER_SHORT_LABEL_KEYS,
} from './GrowthCurveMilestonesEditor';
import type { Translate } from './fieldSpec';
import './characterPipelineRadar.css';

function coerceAssetCards(raw: unknown): AssetCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is AssetCard =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).id === 'string' &&
      typeof (item as Record<string, unknown>).type === 'string',
  );
}

function coerceArcBeats(raw: unknown): ArcBeat[] {
  if (!raw || typeof raw !== 'object') return [];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { beats?: unknown }).beats)
      ? (raw as { beats: unknown[] }).beats
      : [];
  return list.filter(
    (item): item is ArcBeat =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as Record<string, unknown>).arcKind === 'string' &&
      typeof (item as Record<string, unknown>).arcRef === 'string',
  );
}

function coerceRelationshipGraph(raw: unknown): Pick<RelationshipGraph, 'nodes' | 'edges'> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const nodes = Array.isArray(rec.nodes) ? (rec.nodes as RelationshipGraph['nodes']) : [];
  const edges = Array.isArray(rec.edges) ? (rec.edges as RelationshipGraph['edges']) : [];
  return { nodes, edges };
}

function coerceEpisodeOutlines(raw: unknown): Array<{ id: string; index: number }> {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)
      ? (raw as { episodes: unknown[] }).episodes
      : [];
  const out: Array<{ id: string; index: number }> = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : '';
    if (!id) continue;
    const index = typeof rec.index === 'number' && Number.isFinite(rec.index) ? rec.index : i + 1;
    out.push({ id, index });
  }
  return out;
}

function hasAnyWarning(entry: CharacterPipelineRadarEntry): boolean {
  return (
    entry.needsL2WarmupBeforeDarkTurn ||
    entry.stagnantAtL1 ||
    entry.longAbsent ||
    entry.sunflowerRisk
  );
}

export interface CharacterPipelineRadarViewProps {
  cardId: string;
  card?: CharacterAssetCard;
  effectiveTier: CharacterTier;
  growthCurveRaw?: unknown;
  assetCards?: readonly AssetCard[];
  arcRegistry?: unknown;
  relationshipGraph?: unknown;
  episodeOutlines?: unknown;
  mentionRows?: readonly CharacterPresenceRecord[] | null;
  currentOrdinal?: number;
  onOpenGraph?: () => void;
  onOpenCard?: (id: string) => void;
  t: Translate;
}

export function CharacterPipelineRadarView({
  cardId,
  card,
  effectiveTier,
  growthCurveRaw,
  assetCards,
  arcRegistry,
  relationshipGraph,
  episodeOutlines,
  mentionRows,
  currentOrdinal,
  onOpenGraph,
  onOpenCard,
  t,
}: CharacterPipelineRadarViewProps) {
  const storeAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const storeGrowthCurve = useAppStore((s) => s.creativeFields.growth_curve);
  const storeArcRegistry = useAppStore((s) => s.creativeFields.arc_registry);
  const storeRelationshipGraph = useAppStore((s) => s.creativeFields.relationship_graph);
  const storeEpisodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const storeNovelChaptersCount = useAppStore((s) => s.novelChapters.length);

  const isTrackedTier = effectiveTier === 'S' || effectiveTier === 'A';

  const effectiveAssetCards = useMemo(() => {
    const base = assetCards ? [...assetCards] : coerceAssetCards(storeAssetCards);
    if (card && !base.some((c) => c.id === card.id)) {
      base.push(card);
    }
    return base;
  }, [assetCards, storeAssetCards, card]);

  const effectiveGrowthCurves = useMemo(
    () => normalizeGrowthCurveList(growthCurveRaw ?? storeGrowthCurve),
    [growthCurveRaw, storeGrowthCurve],
  );

  const effectiveBeats = useMemo(
    () => coerceArcBeats(arcRegistry ?? storeArcRegistry),
    [arcRegistry, storeArcRegistry],
  );

  const effectiveGraph = useMemo(
    () => coerceRelationshipGraph(relationshipGraph ?? storeRelationshipGraph),
    [relationshipGraph, storeRelationshipGraph],
  );

  const effectiveOutlines = useMemo(
    () => coerceEpisodeOutlines(episodeOutlines ?? storeEpisodeOutlines),
    [episodeOutlines, storeEpisodeOutlines],
  );

  const effectiveCurrentOrdinal = useMemo(() => {
    if (typeof currentOrdinal === 'number' && Number.isFinite(currentOrdinal)) {
      return currentOrdinal;
    }
    let maxBeatOrdinal = 0;
    for (const beat of effectiveBeats) {
      if (typeof beat.episodeIndex === 'number' && Number.isFinite(beat.episodeIndex)) {
        if (beat.episodeIndex > maxBeatOrdinal) maxBeatOrdinal = beat.episodeIndex;
      }
    }
    return Math.max(storeNovelChaptersCount, maxBeatOrdinal, 0);
  }, [currentOrdinal, effectiveBeats, storeNovelChaptersCount]);

  const radar = useMemo(() => {
    if (!isTrackedTier) return null;
    return deriveCharacterPipelineRadar({
      assetCards: effectiveAssetCards,
      growthCurves: effectiveGrowthCurves,
      arcRegistry: effectiveBeats,
      mentionRows: mentionRows ?? null,
      relationshipGraph: effectiveGraph,
      episodeOutlines: effectiveOutlines,
      currentOrdinal: effectiveCurrentOrdinal,
    });
  }, [
    isTrackedTier,
    effectiveAssetCards,
    effectiveGrowthCurves,
    effectiveBeats,
    mentionRows,
    effectiveGraph,
    effectiveOutlines,
    effectiveCurrentOrdinal,
  ]);

  if (!isTrackedTier || !radar) return null;

  const entry = radar.byCharacterId[cardId];
  if (!entry) return null;

  const warningPeers = radar.characters.filter(
    (peer) => peer.characterId !== cardId && hasAnyWarning(peer),
  );
  const currentLayerText = entry.highestRevealedLayer
    ? t('settingPage.pipelineRadar.currentLayer', {
        layer: t(ONION_LAYER_SHORT_LABEL_KEYS[entry.highestRevealedLayer]),
      })
    : t('settingPage.pipelineRadar.notAppeared');
  const nextPlannedText = entry.plannedNextLayer
    ? t('settingPage.pipelineRadar.nextPlanned', {
        layer: t(ONION_LAYER_SHORT_LABEL_KEYS[entry.plannedNextLayer]),
      })
    : null;

  const showWarnings = hasAnyWarning(entry);

  return (
    <div className="char-pipeline-radar" data-character-pipeline-radar data-character-id={cardId}>
      <div className="char-pipeline-radar__head">
        <span className="card-form-sect-title">{t('settingPage.pipelineRadar.title')}</span>
        <div className="char-pipeline-radar__status">
          <span data-radar-current-layer={entry.highestRevealedLayer ?? 'none'}>
            {currentLayerText}
          </span>
          {nextPlannedText && (
            <>
              <span className="char-pipeline-radar__status-sep" aria-hidden="true">
                ·
              </span>
              <span data-radar-next-layer={entry.plannedNextLayer ?? 'none'}>
                {nextPlannedText}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="char-pipeline-radar__steps" role="list">
        {ONION_REVEAL_LAYERS.map((layer) => {
          const isReached =
            entry.highestRevealedLayer !== null &&
            compareOnionRevealLayer(layer, entry.highestRevealedLayer) <= 0;
          const isCurrent = entry.highestRevealedLayer === layer;
          const isNext = !isReached && entry.plannedNextLayer === layer;
          const state = isReached ? 'reached' : isNext ? 'next' : 'pending';
          const classes = [
            'char-pipeline-radar__step',
            isReached ? 'is-reached' : '',
            isCurrent ? 'is-current' : '',
            isNext ? 'is-next' : '',
          ]
            .filter(Boolean)
            .join(' ');
          return (
            <div
              key={layer}
              role="listitem"
              className={classes}
              data-onion-step={layer}
              data-state={state}
              title={t(ONION_LAYER_LABEL_KEYS[layer])}
            >
              {isReached && (
                <span className="char-pipeline-radar__step-icon">
                  <FluentIcon name="check" width={12} height={12} />
                </span>
              )}
              <span className="char-pipeline-radar__step-label">
                {t(ONION_LAYER_SHORT_LABEL_KEYS[layer])}
              </span>
            </div>
          );
        })}
      </div>

      {showWarnings && (
        <div className="char-pipeline-radar__warnings" data-radar-warnings>
          {entry.needsL2WarmupBeforeDarkTurn && (
            <InlineNotice intent="warning" compact data-radar-warn="missing-l2">
              {t('settingPage.pipelineRadar.warnMissingL2')}
            </InlineNotice>
          )}
          {entry.stagnantAtL1 && (
            <InlineNotice intent="warning" compact data-radar-warn="stagnant-l1">
              {t('settingPage.pipelineRadar.warnStagnantL1', {
                chapters: entry.chaptersAtCurrentLayer,
              })}
            </InlineNotice>
          )}
          {entry.longAbsent && entry.chaptersSinceLastPresent !== null && (
            <InlineNotice intent="warning" compact data-radar-warn="long-absent">
              {t('settingPage.pipelineRadar.warnLongAbsent', {
                chapters: entry.chaptersSinceLastPresent,
              })}
            </InlineNotice>
          )}
          {entry.sunflowerRisk && (
            <InlineNotice
              intent="warning"
              compact
              data-radar-warn="sunflower"
              action={
                onOpenGraph
                  ? {
                      label: t('settingPage.pipelineRadar.openGraphAction'),
                      onClick: onOpenGraph,
                      'data-testid': 'radar-open-graph-btn',
                    }
                  : undefined
              }
            >
              {t('settingPage.pipelineRadar.warnSunflower')}
            </InlineNotice>
          )}
        </div>
      )}

      <div className="char-pipeline-radar__metrics" data-radar-metrics>
        <span>
          {t('settingPage.pipelineRadar.metricNonProtagEdges', {
            count: entry.nonProtagonistEdgeCount,
          })}
        </span>
        <span className="char-pipeline-radar__status-sep" aria-hidden="true">
          ·
        </span>
        <span>
          {t('settingPage.pipelineRadar.metricL2Warmup', {
            count: entry.l2WarmupChapters,
          })}
        </span>
        <span className="char-pipeline-radar__status-sep" aria-hidden="true">
          ·
        </span>
        <span className="char-pipeline-radar__source">
          {t('settingPage.pipelineRadar.sourceNote')}
        </span>
      </div>

      {warningPeers.length > 0 && (
        <Collapsible
          defaultOpen={false}
          className="char-pipeline-radar__cast"
          headerClassName="char-pipeline-radar__cast-header"
          bodyClassName="char-pipeline-radar__cast-list"
          chevron="start"
          chevronIcons={{ open: 'expand_more', closed: 'chevron_right' }}
          chevronClassName="char-pipeline-radar__cast-chevron"
          header={t('settingPage.pipelineRadar.castSummaryToggle', { count: warningPeers.length })}
        >
          {warningPeers.map((peer) => (
            <div
              key={peer.characterId}
              className="char-pipeline-radar__cast-row"
              data-radar-cast-peer={peer.characterId}
            >
              {onOpenCard ? (
                <Button
                  size="small"
                  appearance="subtle"
                  data-radar-open-card={peer.characterId}
                  onClick={() => onOpenCard(peer.characterId)}
                >
                  {peer.characterName}
                </Button>
              ) : (
                <span>{peer.characterName}</span>
              )}
              <div className="char-pipeline-radar__cast-tags">
                {peer.needsL2WarmupBeforeDarkTurn && (
                  <Badge
                    size="small"
                    shape="rounded"
                    appearance="outline"
                    color="subtle"
                    className="char-pipeline-radar__cast-tag"
                  >
                    {t('settingPage.pipelineRadar.castTagMissingL2')}
                  </Badge>
                )}
                {peer.stagnantAtL1 && (
                  <Badge
                    size="small"
                    shape="rounded"
                    appearance="outline"
                    color="subtle"
                    className="char-pipeline-radar__cast-tag"
                  >
                    {t('settingPage.pipelineRadar.castTagStagnantL1')}
                  </Badge>
                )}
                {peer.longAbsent && (
                  <Badge
                    size="small"
                    shape="rounded"
                    appearance="outline"
                    color="subtle"
                    className="char-pipeline-radar__cast-tag"
                  >
                    {t('settingPage.pipelineRadar.castTagLongAbsent')}
                  </Badge>
                )}
                {peer.sunflowerRisk && (
                  <Badge
                    size="small"
                    shape="rounded"
                    appearance="outline"
                    color="subtle"
                    className="char-pipeline-radar__cast-tag"
                  >
                    {t('settingPage.pipelineRadar.castTagSunflower')}
                  </Badge>
                )}
              </div>
            </div>
          ))}
        </Collapsible>
      )}
    </div>
  );
}
