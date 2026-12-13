import { useId, useState } from 'react';
import type {
  AtlasDelta,
  AtlasWorkspace,
  Connection,
  MapFeature,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { isRecord } from '@closure/shared-contracts/atlas';
import { Button, FluentIcon, ToggleButton } from '../../shared/components/fluent';
import { Sparkle, SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { AtlasLocale } from './messages';
import {
  computeTopologyLayout,
  type TopologyLayoutEdge,
  type TopologyLayoutNode,
} from './topologyLayout';

export interface BookDetectedPlace {
  key: string;
  title: string;
  locationId?: string;
  kind: SpatialObject['kind'];
  sourceChapterOrdinal?: number;
  summary?: string;
}

export interface BookDetectedClue {
  fromKey: string;
  toKey: string;
}

export interface BookDetectionResult {
  places: BookDetectedPlace[];
  clues: BookDetectedClue[];
}

export interface BookGrowthDraft {
  starterMode: 'topology' | 'region';
  mapId: string;
  layerId: string;
  placeCount: number;
  clueCount: number;
  deltas: AtlasDelta[];
}

function normalizePlaceName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function inferSpatialKind(title: string, summary = ''): SpatialObject['kind'] {
  const combined = `${title} ${summary}`;
  if (
    /(楼|馆|阁|宫|殿|院|宅|屋|室|塔|店|署|校|局|站|厅|坊|庙|寺|tower|hall|house|room|building|palace|academy)/i.test(
      combined,
    )
  ) {
    return 'building';
  }
  if (/(城|镇|村|港|都|寨|坊市|市|区|city|town|village|port|capital|settlement)/i.test(combined)) {
    return 'settlement';
  }
  if (
    /(洲|域|省|郡|国|岭|山|谷|林|原|海|川|岛|境|region|realm|forest|mountain|valley|sea|kingdom)/i.test(
      combined,
    )
  ) {
    return 'region';
  }
  return 'landmark';
}

/**
 * Extracts locations and transition clues from the book's creativeFields
 * (asset_cards, outline, episode_outlines, scene_graph) without mutating anything.
 */
export function detectBookPlacesAndClues(
  creativeFields: Partial<Record<string, unknown>> | undefined,
): BookDetectionResult {
  const placesByKey = new Map<string, BookDetectedPlace>();
  const keyByLocationId = new Map<string, string>();
  const keyByNormalizedTitle = new Map<string, string>();
  const clueSet = new Set<string>();
  const clues: BookDetectedClue[] = [];

  const registerPlace = (input: {
    title: string;
    locationId?: string;
    summary?: string;
    sourceChapterOrdinal?: number;
  }): string | undefined => {
    const cleanTitle = input.title.trim();
    if (!cleanTitle) return undefined;
    const norm = normalizePlaceName(cleanTitle);
    const existingKey =
      (input.locationId ? keyByLocationId.get(input.locationId) : undefined) ??
      keyByNormalizedTitle.get(norm);
    if (existingKey) {
      const existing = placesByKey.get(existingKey)!;
      if (!existing.locationId && input.locationId) {
        existing.locationId = input.locationId;
        keyByLocationId.set(input.locationId, existingKey);
      }
      if (existing.sourceChapterOrdinal === undefined && input.sourceChapterOrdinal !== undefined) {
        existing.sourceChapterOrdinal = input.sourceChapterOrdinal;
      }
      return existingKey;
    }
    const key = input.locationId ? `loc:${input.locationId}` : `name:${norm}`;
    placesByKey.set(key, {
      key,
      title: cleanTitle,
      ...(input.locationId ? { locationId: input.locationId } : {}),
      kind: inferSpatialKind(cleanTitle, input.summary),
      ...(input.sourceChapterOrdinal !== undefined
        ? { sourceChapterOrdinal: input.sourceChapterOrdinal }
        : {}),
      ...(input.summary ? { summary: input.summary } : {}),
    });
    if (input.locationId) keyByLocationId.set(input.locationId, key);
    keyByNormalizedTitle.set(norm, key);
    return key;
  };

  const registerClue = (a: string | undefined, b: string | undefined) => {
    if (!a || !b || a === b) return;
    const pairKey = [a, b].sort().join('::');
    if (clueSet.has(pairKey)) return;
    clueSet.add(pairKey);
    clues.push({ fromKey: a, toKey: b });
  };

  if (!creativeFields) return { places: [], clues: [] };

  // 1. Location Asset Cards
  const rawCards = creativeFields.asset_cards;
  const cardList: unknown[] = Array.isArray(rawCards)
    ? rawCards
    : isRecord(rawCards) && Array.isArray(rawCards.cards)
      ? rawCards.cards
      : isRecord(rawCards) && Array.isArray(rawCards.items)
        ? rawCards.items
        : [];
  for (const item of cardList) {
    if (!isRecord(item)) continue;
    const cardType = String(item.type ?? item.cardType ?? item.category ?? '').toLowerCase();
    if (cardType !== 'location' && cardType !== 'place') continue;
    const id =
      typeof item.id === 'string'
        ? item.id
        : typeof item.cardId === 'string'
          ? item.cardId
          : undefined;
    const title =
      typeof item.name === 'string' ? item.name : typeof item.title === 'string' ? item.title : '';
    const summary =
      typeof item.summary === 'string'
        ? item.summary
        : typeof item.description === 'string'
          ? item.description
          : undefined;
    registerPlace({ title, locationId: id, summary });
  }

  // Helper to resolve a location ref string (could be card id or raw name)
  const registerRef = (ref: unknown, chapterOrdinal?: number): string | undefined => {
    if (typeof ref !== 'string' || !ref.trim()) return undefined;
    const trimmed = ref.trim();
    const byId = keyByLocationId.get(trimmed);
    if (byId) return byId;
    return registerPlace({ title: trimmed, sourceChapterOrdinal: chapterOrdinal });
  };

  // 2. Outline phases & StoryUnits
  const outline = creativeFields.outline;
  if (isRecord(outline) && Array.isArray(outline.phases)) {
    for (const phase of outline.phases) {
      if (!isRecord(phase)) continue;
      const phaseRefs: string[] = [];
      if (typeof phase.primary_stage === 'string') {
        const k = registerRef(phase.primary_stage);
        if (k) phaseRefs.push(k);
      }
      if (Array.isArray(phase.stage_location_refs)) {
        for (const r of phase.stage_location_refs) {
          const k = registerRef(r);
          if (k) phaseRefs.push(k);
        }
      }
      const units = Array.isArray(phase.units)
        ? phase.units
        : Array.isArray(phase.story_units)
          ? phase.story_units
          : [];
      for (const unit of units) {
        if (!isRecord(unit)) continue;
        const unitRefs: string[] = [];
        const candidates = [
          ...(Array.isArray(unit.map_location_refs) ? unit.map_location_refs : []),
          ...(Array.isArray(unit.location_refs) ? unit.location_refs : []),
          ...(Array.isArray(unit.locations) ? unit.locations : []),
        ];
        const ord =
          typeof unit.startChapter === 'number'
            ? unit.startChapter
            : typeof unit.chapterOrdinal === 'number'
              ? unit.chapterOrdinal
              : undefined;
        for (const r of candidates) {
          const k = registerRef(r, ord);
          if (k) unitRefs.push(k);
        }
        for (let i = 0; i < unitRefs.length - 1; i++) {
          registerClue(unitRefs[i], unitRefs[i + 1]);
        }
      }
      for (let i = 0; i < phaseRefs.length - 1; i++) {
        registerClue(phaseRefs[i], phaseRefs[i + 1]);
      }
    }
  }

  // 3. Episode Outlines
  const episodesRaw = creativeFields.episode_outlines;
  const episodes: unknown[] = Array.isArray(episodesRaw)
    ? episodesRaw
    : isRecord(episodesRaw) && Array.isArray(episodesRaw.episodes)
      ? episodesRaw.episodes
      : [];
  let prevEpisodePlace: string | undefined;
  episodes.forEach((ep, idx) => {
    if (!isRecord(ep)) return;
    const ord =
      typeof ep.ordinal === 'number'
        ? ep.ordinal
        : typeof ep.chapterOrdinal === 'number'
          ? ep.chapterOrdinal
          : idx + 1;
    const refs: unknown[] = [
      ep.locationId,
      ep.location,
      ...(Array.isArray(ep.map_location_refs) ? ep.map_location_refs : []),
    ];
    let firstInEp: string | undefined;
    let lastInEp: string | undefined;
    for (const r of refs) {
      const k = registerRef(r, ord);
      if (k) {
        if (!firstInEp) firstInEp = k;
        if (lastInEp) registerClue(lastInEp, k);
        lastInEp = k;
      }
    }
    if (prevEpisodePlace && firstInEp && prevEpisodePlace !== firstInEp) {
      registerClue(prevEpisodePlace, firstInEp);
    }
    if (lastInEp) prevEpisodePlace = lastInEp;
  });

  // 4. Scene Graph nodes
  const sceneGraph = creativeFields.scene_graph;
  if (isRecord(sceneGraph) && Array.isArray(sceneGraph.nodes)) {
    let prevNodePlace: string | undefined;
    for (const node of sceneGraph.nodes) {
      if (!isRecord(node)) continue;
      const ord = typeof node.chapterOrdinal === 'number' ? node.chapterOrdinal : undefined;
      const k = registerRef(node.locationId ?? node.locationRef ?? node.location, ord);
      if (k && prevNodePlace && k !== prevNodePlace) {
        registerClue(prevNodePlace, k);
      }
      if (k) prevNodePlace = k;
    }
  }

  return {
    places: [...placesByKey.values()],
    clues,
  };
}

/** Filters detected places down to those not yet placed on the workspace. */
export function filterUnmappedBookPlaces(
  detected: readonly BookDetectedPlace[],
  workspace: AtlasWorkspace | undefined,
): BookDetectedPlace[] {
  if (!workspace) return [...detected];
  const mappedLocationIds = new Set<string>();
  const mappedTitles = new Set<string>();
  for (const obj of Object.values(workspace.objects)) {
    if (obj.locationId) mappedLocationIds.add(obj.locationId);
    mappedTitles.add(normalizePlaceName(obj.title));
  }
  return detected.filter((place) => {
    if (place.locationId && mappedLocationIds.has(place.locationId)) return false;
    if (mappedTitles.has(normalizePlaceName(place.title))) return false;
    return true;
  });
}

/**
 * Builds deterministic `candidate` AtlasDelta[] for the live preview draft
 * ("grow initial map from book's settings & outline").
 */
export function buildBookGrowthDraft(input: {
  workspace: AtlasWorkspace;
  starterMode: 'topology' | 'region';
  detected: BookDetectionResult;
  mapTitle: string;
  layerTitle: string;
  fallbackPlaceTitles: readonly [string, string, string];
  newId?: () => string;
}): BookGrowthDraft {
  const { workspace, starterMode, detected, mapTitle, layerTitle, fallbackPlaceTitles } = input;
  const makeId = input.newId ?? (() => crypto.randomUUID());

  const existingDomain = Object.values(workspace.domains).find((d) => d.geometryKind === 'plane');
  const domainId = existingDomain?.domainId ?? makeId();
  const existingFrame = Object.values(workspace.frames).find((f) => f.domainId === domainId);
  const frameId = existingFrame?.frameId ?? makeId();
  const mapId = makeId();
  const layerId = makeId();

  const deltas: AtlasDelta[] = [];
  if (!existingDomain) {
    deltas.push({
      op: 'put',
      collection: 'domains',
      id: domainId,
      value: {
        domainId,
        version: 0,
        title: mapTitle,
        geometryKind: 'plane',
        dimension: 2,
        capabilities: {
          read: true,
          write: true,
          compute: ['geometry', 'route', 'finite-route'],
          generate: ['geography'],
          render: ['plane', 'topology'],
        },
        ruleRefs: [],
      },
    });
  }
  if (!existingFrame) {
    deltas.push({
      op: 'put',
      collection: 'frames',
      id: frameId,
      value: {
        frameId,
        domainId,
        version: 0,
        spaceKind: 'schematic',
        unit: null,
        precision: 'schematic',
      },
    });
  }

  deltas.push(
    {
      op: 'put',
      collection: 'maps',
      id: mapId,
      value: {
        mapId,
        domainId,
        frameId,
        version: 0,
        title: mapTitle,
        viewKind: starterMode,
        submapLinks: [],
      },
    },
    {
      op: 'put',
      collection: 'layers',
      id: layerId,
      value: {
        layerId,
        mapId,
        version: 0,
        title: layerTitle,
        order: 0,
        visible: true,
        locked: false,
      },
    },
  );

  const sourcePlaces: BookDetectedPlace[] =
    detected.places.length > 0
      ? detected.places.slice(0, 36)
      : fallbackPlaceTitles.map((title, idx) => ({
          key: `starter:${idx}`,
          title,
          kind: starterMode === 'topology' ? 'building' : idx === 0 ? 'settlement' : 'landmark',
        }));

  const sourceClues: BookDetectedClue[] =
    detected.places.length > 0
      ? detected.clues
      : [
          { fromKey: 'starter:0', toKey: 'starter:1' },
          { fromKey: 'starter:1', toKey: 'starter:2' },
        ];

  const objectIdByKey = new Map<string, string>();
  const degreeByKey = new Map<string, number>();
  for (const clue of sourceClues) {
    degreeByKey.set(clue.fromKey, (degreeByKey.get(clue.fromKey) ?? 0) + 1);
    degreeByKey.set(clue.toKey, (degreeByKey.get(clue.toKey) ?? 0) + 1);
  }
  for (const place of sourcePlaces) {
    objectIdByKey.set(place.key, makeId());
  }

  const layoutNodes: TopologyLayoutNode[] = sourcePlaces.map((place) => ({
    objectId: objectIdByKey.get(place.key)!,
    title: place.title,
    kind: place.kind,
    degree: degreeByKey.get(place.key) ?? 0,
  }));
  const layoutEdges: TopologyLayoutEdge[] = [];
  for (const clue of sourceClues) {
    const fromId = objectIdByKey.get(clue.fromKey);
    const toId = objectIdByKey.get(clue.toKey);
    if (!fromId || !toId) continue;
    layoutEdges.push({ connectionId: `${fromId}:${toId}`, fromObjectId: fromId, toObjectId: toId });
  }

  const positions = computeTopologyLayout(layoutNodes, layoutEdges, 'force', {
    origin: { x: 0, y: 0 },
    spacingX: starterMode === 'topology' ? 220 : 180,
    spacingY: starterMode === 'topology' ? 128 : 130,
  });

  for (const place of sourcePlaces) {
    const objectId = objectIdByKey.get(place.key)!;
    const featureId = makeId();
    const point = positions[objectId] ?? { x: 0, y: 0 };
    const object: SpatialObject = {
      objectId,
      version: 0,
      title: place.title,
      kind: place.kind,
      domainId,
      frameId,
      ...(place.locationId ? { locationId: place.locationId } : {}),
      geometry: { type: 'point', point },
      sourceRefs: [],
      adoption: 'candidate',
      authored: true,
    };
    const feature: MapFeature = {
      featureId,
      version: 0,
      mapId,
      layerId,
      objectId,
      presentation: { position: point },
    };
    deltas.push(
      { op: 'put', collection: 'objects', id: objectId, value: object },
      { op: 'put', collection: 'features', id: featureId, value: feature },
    );
  }

  let clueCount = 0;
  for (const clue of sourceClues) {
    const fromId = objectIdByKey.get(clue.fromKey);
    const toId = objectIdByKey.get(clue.toKey);
    if (!fromId || !toId) continue;
    const connectionId = makeId();
    const connection: Connection = {
      connectionId,
      version: 0,
      from: { objectId: fromId },
      destination: { kind: 'object', objectId: toId },
      direction: 'bidirectional',
      passageKind: starterMode === 'topology' ? 'path' : 'road',
      condition: { kind: 'constant', value: 'true' },
      sourceRefs: [],
      adoption: 'candidate',
    };
    deltas.push({ op: 'put', collection: 'connections', id: connectionId, value: connection });
    clueCount++;
  }

  return {
    starterMode,
    mapId,
    layerId,
    placeCount: sourcePlaces.length,
    clueCount,
    deltas,
  };
}

export interface AtlasOnboardingGuideProps {
  detected: BookDetectionResult;
  disabled?: boolean;
  onGrowFromBook: (starterMode: 'topology' | 'region') => void;
  onCreateBlankTopology: () => void;
  onCreateBlankRegion: () => void;
  onOpenTerrainGenerator?: () => void;
  locale?: AtlasLocale;
}

export function AtlasOnboardingGuide({
  detected,
  disabled = false,
  onGrowFromBook,
  onCreateBlankTopology,
  onCreateBlankRegion,
  onOpenTerrainGenerator,
  locale,
}: AtlasOnboardingGuideProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale ?? resolvedLocale);
  const [starterMode, setStarterMode] = useState<'topology' | 'region'>('topology');

  const detectedSummary =
    detected.places.length > 0
      ? detected.clues.length > 0
        ? t('atlas.onboarding.detectedSummary', {
            locations: detected.places.length,
            clues: detected.clues.length,
          })
        : t('atlas.onboarding.detectedLocationsOnly', { locations: detected.places.length })
      : t('atlas.onboarding.starterSkeletonHint');

  return (
    <section
      className="atlas-onboarding-guide closure-glass"
      aria-label={t('atlas.onboarding.title')}
    >
      <div className="atlas-onboarding-guide__header">
        <h2>{t('atlas.onboarding.title')}</h2>
        <p>{t('atlas.onboarding.subtitle')}</p>
      </div>

      <div className="atlas-onboarding-hero">
        <div className="atlas-onboarding-hero__top">
          <div className="atlas-onboarding-hero__copy">
            <strong>
              <Sparkle size="sm" tone="accent" />
              <span>{t('atlas.onboarding.growFromBook')}</span>
            </strong>
            <span>{detectedSummary}</span>
          </div>
          <div
            className="atlas-onboarding-hero__modes"
            role="group"
            aria-label={t('atlas.onboarding.chooseStarterMode')}
          >
            <ToggleButton
              size="small"
              checked={starterMode === 'topology'}
              appearance={starterMode === 'topology' ? 'primary' : 'subtle'}
              onClick={() => setStarterMode('topology')}
            >
              {t('atlas.viewMode.topologyShort')}
            </ToggleButton>
            <ToggleButton
              size="small"
              checked={starterMode === 'region'}
              appearance={starterMode === 'region' ? 'primary' : 'subtle'}
              onClick={() => setStarterMode('region')}
            >
              {t('atlas.viewMode.regionShort')}
            </ToggleButton>
          </div>
        </div>
        <Button
          appearance="primary"
          icon={<Sparkle size="sm" tone="current" />}
          disabled={disabled}
          onClick={() => onGrowFromBook(starterMode)}
        >
          {t('atlas.onboarding.growFromBook')}
        </Button>
      </div>

      <div className="atlas-onboarding-paths">
        <Button
          appearance="subtle"
          className="atlas-onboarding-card"
          disabled={disabled}
          icon={<FluentIcon name="tab" />}
          onClick={onCreateBlankTopology}
        >
          <span className="atlas-onboarding-card__copy">
            <strong>{t('atlas.onboarding.createBlankTopology')}</strong>
            <span>{t('atlas.viewMode.topologyHint')}</span>
          </span>
        </Button>

        <Button
          appearance="subtle"
          className="atlas-onboarding-card"
          disabled={disabled}
          icon={<FluentIcon name="image" />}
          onClick={onCreateBlankRegion}
        >
          <span className="atlas-onboarding-card__copy">
            <strong>{t('atlas.onboarding.createBlankRegion')}</strong>
            <span>{t('atlas.viewMode.regionHint')}</span>
          </span>
        </Button>
      </div>

      {onOpenTerrainGenerator && (
        <div className="atlas-onboarding-footer">
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="sparkle" />}
            disabled={disabled}
            onClick={onOpenTerrainGenerator}
          >
            {t('atlas.onboarding.openTerrainGenerator')}
          </Button>
        </div>
      )}
    </section>
  );
}

export interface AtlasUnmappedPlacesPillProps {
  unmappedPlaces: readonly BookDetectedPlace[];
  disabled?: boolean;
  onPlaceSingle: (place: BookDetectedPlace) => void;
  onPlaceAllOnEdge: (places: readonly BookDetectedPlace[]) => void;
  locale?: AtlasLocale;
}

export function AtlasUnmappedPlacesPill({
  unmappedPlaces,
  disabled = false,
  onPlaceSingle,
  onPlaceAllOnEdge,
  locale,
}: AtlasUnmappedPlacesPillProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale ?? resolvedLocale);
  const [expanded, setExpanded] = useState(false);
  const drawerId = useId();

  if (unmappedPlaces.length === 0) return null;

  return (
    <div className="atlas-unmapped-wrap">
      <SpringCollapse open={expanded} id={drawerId} className="atlas-collapse-motion">
        <div
          className="atlas-unmapped-drawer closure-glass"
          role="region"
          aria-label={t('atlas.onboarding.unmappedDrawerTitle')}
        >
          <div className="atlas-unmapped-drawer__header">
            <strong>{t('atlas.onboarding.unmappedDrawerTitle')}</strong>
            <div className="atlas-actions">
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="add" />}
                disabled={disabled}
                onClick={() => {
                  onPlaceAllOnEdge(unmappedPlaces);
                  setExpanded(false);
                }}
              >
                {t('atlas.onboarding.placeAllOnEdge')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('atlas.evolution.cancelChange')}
                onClick={() => setExpanded(false)}
              />
            </div>
          </div>
          <p className="atlas-unmapped-drawer__hint">{t('atlas.onboarding.dragToCanvasHint')}</p>
          <ul className="atlas-unmapped-list">
            {unmappedPlaces.map((place) => (
              <li key={place.key} className="atlas-unmapped-item">
                <div className="atlas-unmapped-item__info">
                  <span className="atlas-unmapped-item__title">{place.title}</span>
                  {place.sourceChapterOrdinal !== undefined && (
                    <span className="atlas-unmapped-item__meta">
                      {t('atlas.onboarding.sourceChapterHint', {
                        chapter: place.sourceChapterOrdinal,
                      })}
                    </span>
                  )}
                </div>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="pin" />}
                  disabled={disabled}
                  onClick={() => onPlaceSingle(place)}
                >
                  {t('atlas.onboarding.placeOne')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      </SpringCollapse>
      <Button
        size="small"
        appearance="secondary"
        className="atlas-unmapped-pill closure-glass"
        icon={
          <FluentIcon
            name="chevronDown"
            className={`atlas-collapse-chevron-down${expanded ? ' is-open' : ''}`}
          />
        }
        aria-expanded={expanded}
        aria-controls={expanded ? drawerId : undefined}
        onClick={() => setExpanded((v) => !v)}
      >
        {t('atlas.onboarding.unmappedPill', { count: unmappedPlaces.length })}
      </Button>
    </div>
  );
}
