import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AtlasDelta,
  AtlasWorkspace,
  JsonValue,
  NamespacedExtension,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import {
  extractAtlasBindingTargetId,
  makeAtlasCommand,
  ownValue,
} from '@closure/shared-contracts/atlas';
import type {
  AssetCard,
  EpisodeOutline,
  OutlineV2,
  PromiseRegistry,
  SceneGraph,
  StoryUnit,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  ProgressBar,
  Select,
  Switch,
  Tooltip,
  makeStyles,
  shorthands,
  tokens,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { useSettingStore } from '../../shared/store/settingStore';
import type { AtlasWorkspaceHost } from './atlasWorkspaceHost';
import { AtlasVisualBackdropStrip } from './AtlasVisualBackdropStrip';

type LocationCard = Extract<AssetCard, { type: 'location' }>;
type CharacterCard = Extract<AssetCard, { type: 'character' }>;
type OrganizationCard = Extract<AssetCard, { type: 'organization' }>;
type FogVisibility = 'known' | 'rumored' | 'hidden';

const OBJECT_KINDS: readonly SpatialObject['kind'][] = [
  'settlement',
  'landmark',
  'building',
  'room',
  'region',
  'road',
  'river',
  'water',
  'door',
  'stairs',
  'terrain',
  'annotation',
];

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-sm)',
    minWidth: 0,
  },
  card: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-xs)',
    padding: 'var(--space-sm)',
    borderRadius: 'var(--radius-card)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--card-bg)',
    minWidth: 0,
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    minWidth: 0,
  },
  cardTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 'var(--space-2xs)',
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: 'var(--on-surface)',
  },
  mutedText: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: '1.45',
    color: 'var(--on-surface-variant)',
    overflowWrap: 'anywhere',
  },
  jumpGrid: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 'var(--space-2xs)',
  },
  artCta: {
    width: '100%',
    justifyContent: 'center',
  },
  metaGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 'var(--space-2xs)',
  },
  metaItem: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    padding: 'var(--space-2xs) var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
    backgroundColor: 'var(--surface-container-low)',
    minWidth: 0,
  },
  metaLabel: {
    fontSize: tokens.fontSizeBase200,
    color: 'var(--on-surface-variant)',
  },
  metaValue: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightMedium,
    color: 'var(--on-surface)',
    overflowWrap: 'anywhere',
  },
  chipRow: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 'var(--space-2xs)',
    alignItems: 'center',
  },
  listItem: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    padding: 'var(--space-2xs) var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--border-subtle)'),
    backgroundColor: 'var(--surface-container-low)',
    minWidth: 0,
  },
  listItemCopy: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    minWidth: 0,
    flex: 1,
  },
  listItemTitle: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightMedium,
    color: 'var(--on-surface)',
    overflowWrap: 'anywhere',
  },
  metricRow: {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: 'var(--space-2xs) var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
    backgroundColor: 'var(--surface-container-low)',
  },
  metricTop: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    fontSize: tokens.fontSizeBase200,
    color: 'var(--on-surface)',
  },
  inlineRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    gap: 'var(--space-xs)',
  },
  growField: {
    flex: '1 1 140px',
    minWidth: 0,
  },
  fogBanner: {
    padding: 'var(--space-2xs) var(--space-xs)',
    borderRadius: 'var(--radius-sm)',
    ...shorthands.border('1px', 'solid', 'var(--atlas-fog-stroke)'),
    backgroundColor: 'var(--atlas-fog-fill)',
    color: 'var(--atlas-fog-text)',
    fontSize: tokens.fontSizeBase200,
  },
});

function readFogConfig(object: SpatialObject): {
  visibility: FogVisibility;
  surfaceFacadeTitle: string;
  linkedPromiseId: string;
} {
  const ext = (object.extensions ?? []).find(
    (entry) => entry.namespace === 'closure:spatial-fog' && entry.schemaVersion === 1,
  );
  const payload =
    ext && ext.payload && typeof ext.payload === 'object' && !Array.isArray(ext.payload)
      ? (ext.payload as Record<string, JsonValue>)
      : undefined;
  const props = object.properties ?? {};
  const rawVis = payload?.defaultVisibility ?? props.fogVisibility;
  const visibility: FogVisibility =
    rawVis === 'hidden' || rawVis === 'rumored' || rawVis === 'known' ? rawVis : 'known';
  const rawFacade = payload?.surfaceFacadeTitle ?? props.surfaceFacadeTitle;
  const surfaceFacadeTitle = typeof rawFacade === 'string' ? rawFacade : '';
  const rawPromise = payload?.linkedPromiseId ?? props.linkedPromiseId;
  const linkedPromiseId = typeof rawPromise === 'string' ? rawPromise : '';
  return { visibility, surfaceFacadeTitle, linkedPromiseId };
}

function asAssetCards(raw: unknown): AssetCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is AssetCard =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as { id?: unknown }).id === 'string' &&
      typeof (item as { name?: unknown }).name === 'string' &&
      typeof (item as { type?: unknown }).type === 'string',
  );
}

function asOutline(raw: unknown): OutlineV2 | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as OutlineV2;
}

function asEpisodes(raw: unknown): EpisodeOutline[] {
  return Array.isArray(raw) ? (raw as EpisodeOutline[]) : [];
}

function asSceneGraph(raw: unknown): SceneGraph | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const g = raw as SceneGraph;
  return Array.isArray(g.nodes) ? g : undefined;
}

function asPromiseRegistry(raw: unknown): PromiseRegistry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const reg = raw as PromiseRegistry;
  return Array.isArray(reg.promises) ? reg : undefined;
}

export interface AtlasOverviewTabProps {
  workspace: AtlasWorkspace;
  projectedWorkspace: AtlasWorkspace;
  object: SpatialObject;
  projectPath: string;
  host: AtlasWorkspaceHost;
  asOfChapterOrdinal?: number;
  horizonMode: 'author' | 'reader' | 'character';
  onSelectObject: (objectId: string | null) => void;
  onWorkspaceUpdated?: (ws: AtlasWorkspace) => void;
}

export function AtlasOverviewTab({
  workspace,
  projectedWorkspace,
  object,
  projectPath,
  host,
  asOfChapterOrdinal,
  horizonMode,
  onWorkspaceUpdated,
}: AtlasOverviewTabProps) {
  const styles = useStyles();
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const creativeFields = useAppStore((s) => s.creativeFields);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const worldCustomTables = useWorldStateStore((s) => s.worldCustomTables);
  const worldCustomTableDetail = useWorldStateStore((s) => s.worldCustomTableDetail);
  const worldOverview = useWorldStateStore((s) => s.worldOverview);
  const navigateFromAtlas = useAppStore((s) => s.navigateFromAtlas);
  const selectChapter = useAppStore((s) => s.selectChapter);
  const selectSettingCard = useSettingStore((s) => s.selectSettingCard);
  const setSettingTab = useSettingStore((s) => s.setSettingTab);
  const requestSettingDetailOpen = useSettingStore((s) => s.requestSettingDetailOpen);

  const projectedObject = ownValue(projectedWorkspace.objects, object.objectId) ?? object;
  const isLocked = Boolean(object.locks?.length);

  // Editable basics
  const [nameDraft, setNameDraft] = useState(object.title);
  const [kindDraft, setKindDraft] = useState<SpatialObject['kind']>(object.kind);
  const [bindCardId, setBindCardId] = useState('');

  // Fog + promise editor state
  const fogConfig = useMemo(() => readFogConfig(projectedObject), [projectedObject]);
  const [fogVisibility, setFogVisibility] = useState<FogVisibility>(fogConfig.visibility);
  const [surfaceFacade, setSurfaceFacade] = useState(fogConfig.surfaceFacadeTitle);
  const [linkedPromiseId, setLinkedPromiseId] = useState(fogConfig.linkedPromiseId);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ intent: 'success' | 'warning'; text: string } | null>(
    null,
  );

  const lastSyncedRef = useRef({
    objectId: object.objectId,
    title: object.title,
    kind: object.kind,
  });

  useEffect(() => {
    const prevSynced = lastSyncedRef.current;
    const sameObject = prevSynced.objectId === object.objectId;
    setNameDraft((current) =>
      !sameObject || current === prevSynced.title ? object.title : current,
    );
    setKindDraft((current) => (!sameObject || current === prevSynced.kind ? object.kind : current));
    lastSyncedRef.current = {
      objectId: object.objectId,
      title: object.title,
      kind: object.kind,
    };
    const nextFog = readFogConfig(projectedObject);
    setFogVisibility(nextFog.visibility);
    setSurfaceFacade(nextFog.surfaceFacadeTitle);
    setLinkedPromiseId(nextFog.linkedPromiseId);
    if (!sameObject) setFeedback(null);
  }, [object.objectId, object.version, object.title, object.kind, projectedObject]);

  // Aggregate project entities
  const assetCards = useMemo(
    () => asAssetCards(creativeFields.asset_cards),
    [creativeFields.asset_cards],
  );
  const locationCards = useMemo(
    () => assetCards.filter((card): card is LocationCard => card.type === 'location'),
    [assetCards],
  );
  const characterCards = useMemo(
    () => assetCards.filter((card): card is CharacterCard => card.type === 'character'),
    [assetCards],
  );
  const organizationCards = useMemo(
    () => assetCards.filter((card): card is OrganizationCard => card.type === 'organization'),
    [assetCards],
  );

  // Resolve bound location card ID via object.locationId OR workspace.bindings
  const resolvedLocationCardId = useMemo(() => {
    if (object.locationId?.trim()) return object.locationId.trim();
    for (const binding of Object.values(workspace.bindings)) {
      if (binding.objectId !== object.objectId || binding.targetKind !== 'location') continue;
      const extracted = extractAtlasBindingTargetId(binding, 'location');
      if (extracted) return extracted;
    }
    return undefined;
  }, [object.locationId, object.objectId, workspace.bindings]);

  const linkedLocationCard = useMemo(
    () =>
      resolvedLocationCardId
        ? locationCards.find((card) => card.id === resolvedLocationCardId)
        : undefined,
    [locationCards, resolvedLocationCardId],
  );

  // Resolve map context
  const ownerMapId = useMemo(() => {
    const feat = Object.values(workspace.features).find(
      (item) => item.objectId === object.objectId,
    );
    return feat?.mapId ?? Object.keys(workspace.maps)[0];
  }, [workspace.features, workspace.maps, object.objectId]);

  const submapLinks = useMemo(() => {
    const map = ownerMapId ? ownValue(workspace.maps, ownerMapId) : undefined;
    if (!map) return [];
    return map.submapLinks
      .filter((link) => link.objectId === object.objectId)
      .map((link) => ({
        mapId: link.mapId,
        title: ownValue(workspace.maps, link.mapId)?.title ?? link.mapId,
      }));
  }, [ownerMapId, workspace.maps, object.objectId]);

  // Card 2: Outline Phases, StoryUnits, Episodes, Scenes, Chapters linked to this place
  const narrativeLinks = useMemo(() => {
    const matchKeys = new Set<string>(
      [
        object.objectId,
        object.title.trim(),
        resolvedLocationCardId,
        linkedLocationCard?.name.trim(),
      ]
        .filter((v): v is string => Boolean(v && v.length > 0))
        .map((v) => v.toLowerCase()),
    );
    const matchesRef = (ref: string | undefined) =>
      Boolean(ref && matchKeys.has(ref.trim().toLowerCase()));

    const outline = asOutline(creativeFields.outline);
    const episodes = asEpisodes(creativeFields.episode_outlines);
    const sceneGraph = asSceneGraph(creativeFields.scene_graph);

    const boundSceneIds = new Set<string>();
    for (const binding of Object.values(workspace.bindings)) {
      if (binding.objectId !== object.objectId || binding.targetKind !== 'scene') continue;
      const sid = extractAtlasBindingTargetId(binding, 'scene');
      if (sid) boundSceneIds.add(sid);
    }

    const matchedScenes = (sceneGraph?.nodes ?? []).filter(
      (node) =>
        boundSceneIds.has(node.id) ||
        (node.assetRefs ?? []).some((ref) => matchesRef(ref)) ||
        (Array.isArray((node as { location_refs?: unknown }).location_refs) &&
          (node as { location_refs: string[] }).location_refs.some((ref) => matchesRef(ref))),
    );
    const sceneEpisodeIds = new Set(
      matchedScenes.flatMap((node) => [
        ...(node.episodeId ? [node.episodeId] : []),
        ...(node.presentationSpans ?? []).map((span) => span.episodeId),
      ]),
    );

    const matchedPhases: Array<{ id: string; title: string }> = [];
    const matchedUnits: Array<{
      id: string;
      title: string;
      phaseId?: string;
      phaseTitle?: string;
    }> = [];
    const seenUnits = new Set<string>();

    for (const phase of outline?.phases ?? []) {
      const phaseMatch = (phase.map_location_refs ?? []).some((ref) => matchesRef(ref));
      if (phaseMatch) matchedPhases.push({ id: phase.id, title: phase.title });
      for (const unit of phase.story_units ?? []) {
        const unitLocations = unit as StoryUnit & {
          location_refs?: string[];
          spatial_trajectory?: { locationRefs?: string[] };
        };
        const unitMatch =
          phaseMatch ||
          (unitLocations.location_refs ?? []).some((ref) => matchesRef(ref)) ||
          (unitLocations.spatial_trajectory?.locationRefs ?? []).some((ref) => matchesRef(ref)) ||
          episodes.some((ep) => ep.unit_ref === unit.id && sceneEpisodeIds.has(ep.id));
        if (unitMatch && !seenUnits.has(unit.id)) {
          seenUnits.add(unit.id);
          matchedUnits.push({
            id: unit.id,
            title: unit.title,
            phaseId: phase.id,
            phaseTitle: phase.title,
          });
        }
      }
    }
    for (const unit of outline?.story_units ?? []) {
      const unitLocations = unit as StoryUnit & { location_refs?: string[] };
      const unitMatch =
        (unitLocations.location_refs ?? []).some((ref) => matchesRef(ref)) ||
        episodes.some((ep) => ep.unit_ref === unit.id && sceneEpisodeIds.has(ep.id));
      if (unitMatch && !seenUnits.has(unit.id)) {
        seenUnits.add(unit.id);
        matchedUnits.push({ id: unit.id, title: unit.title, phaseId: unit.phase_ref });
      }
    }

    const matchedEpisodes = episodes.filter((ep) => {
      const epLocations = (ep as unknown as { location_refs?: unknown }).location_refs;
      return (
        sceneEpisodeIds.has(ep.id) ||
        (ep.unit_ref && seenUnits.has(ep.unit_ref)) ||
        (Array.isArray(epLocations) &&
          epLocations.some((ref) => typeof ref === 'string' && matchesRef(ref)))
      );
    });

    // Resolve chapters from novelChapters by episode id/index/sourceRef
    const sourceChapterIds = new Set<string>(
      object.sourceRefs
        .map((ref) => ref.id)
        .filter((id) => novelChapters.some((ch) => ch.id === id)),
    );
    const matchedChapters = novelChapters.filter(
      (ch, idx) =>
        sourceChapterIds.has(ch.id) ||
        matchedEpisodes.some((ep) => ep.id === ch.id || ep.index === idx + 1) ||
        matchedScenes.some((sc) => sc.presentationOrder.chapter === idx + 1),
    );

    return {
      phases: matchedPhases,
      units: matchedUnits,
      episodes: matchedEpisodes,
      scenes: matchedScenes,
      chapters: matchedChapters,
    };
  }, [
    creativeFields.outline,
    creativeFields.episode_outlines,
    creativeFields.scene_graph,
    novelChapters,
    workspace.bindings,
    object.objectId,
    object.title,
    object.sourceRefs,
    resolvedLocationCardId,
    linkedLocationCard,
  ]);

  // Card 3: Promise Registry matches
  const promiseRegistry = useMemo(
    () => asPromiseRegistry(creativeFields.promise_registry),
    [creativeFields.promise_registry],
  );
  const allPromises = promiseRegistry?.promises ?? [];
  const linkedPromises = useMemo(() => {
    return allPromises.filter(
      (entry) =>
        entry.id === linkedPromiseId ||
        (resolvedLocationCardId !== undefined &&
          entry.related_asset_ids.includes(resolvedLocationCardId)) ||
        entry.related_asset_ids.includes(object.objectId),
    );
  }, [allPromises, linkedPromiseId, resolvedLocationCardId, object.objectId]);

  // Card 4: Custom System Table metrics
  const linkedMetrics = useMemo(() => {
    const items: Array<{
      tableId?: string;
      tableName: string;
      label: string;
      valueText: string;
      ratio?: number;
    }> = [];
    const matchIds = new Set(
      [
        object.objectId,
        resolvedLocationCardId,
        object.title.trim(),
        linkedLocationCard?.name.trim(),
      ]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.toLowerCase()),
    );

    // Check inline object.properties.systemMetrics if pre-projected
    const inlineMetrics = projectedObject.properties?.systemMetrics;
    if (Array.isArray(inlineMetrics)) {
      for (const entry of inlineMetrics) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, JsonValue>;
        const label =
          typeof rec.label === 'string'
            ? rec.label
            : typeof rec.column === 'string'
              ? rec.column
              : '';
        const value = rec.value;
        if (!label) continue;
        const max = typeof rec.max === 'number' && rec.max > 0 ? rec.max : undefined;
        const num = typeof value === 'number' ? value : undefined;
        items.push({
          tableId: typeof rec.tableId === 'string' ? rec.tableId : undefined,
          tableName: typeof rec.tableName === 'string' ? rec.tableName : '',
          label,
          valueText:
            max !== undefined && num !== undefined ? `${num} / ${max}` : String(value ?? ''),
          ...(max !== undefined && num !== undefined
            ? { ratio: Math.max(0, Math.min(1, num / max)) }
            : {}),
        });
      }
    }

    // Check active worldCustomTableDetail
    if (
      worldCustomTableDetail &&
      'def' in worldCustomTableDetail &&
      Array.isArray(worldCustomTableDetail.rows)
    ) {
      const def = worldCustomTableDetail.def as {
        tableId: string;
        name: string;
        ownerSubjectId?: string;
        spatialBinding?: {
          enabled?: boolean;
          locationColumnKey?: string;
          primaryMetricKey?: string;
        };
        columns: Array<{ key: string; label: string; type: string; max?: number; unit?: string }>;
      };
      const locCol = def.spatialBinding?.locationColumnKey;
      for (const row of worldCustomTableDetail.rows) {
        const keyHit = matchIds.has(row.rowKey.toLowerCase());
        const colVal = locCol ? row.values[locCol] : undefined;
        const colHit = typeof colVal === 'string' && matchIds.has(colVal.toLowerCase());
        const ownerHit = Boolean(
          def.ownerSubjectId && matchIds.has(def.ownerSubjectId.toLowerCase()),
        );
        if (!keyHit && !colHit && !ownerHit) continue;
        for (const col of def.columns.slice(0, 4)) {
          if (col.key === locCol) continue;
          const val = row.values[col.key];
          if (val === undefined || val === null || val === '') continue;
          const num = typeof val === 'number' ? val : undefined;
          const max = typeof col.max === 'number' && col.max > 0 ? col.max : undefined;
          items.push({
            tableId: def.tableId,
            tableName: def.name,
            label: col.label,
            valueText: `${String(val)}${col.unit ? ` ${col.unit}` : ''}${max !== undefined && num !== undefined ? ` / ${max}` : ''}`,
            ...(max !== undefined && num !== undefined
              ? { ratio: Math.max(0, Math.min(1, num / max)) }
              : {}),
          });
        }
      }
    }

    // Check worldCustomTables summary matches by ownerSubjectId
    if (items.length === 0) {
      for (const tbl of worldCustomTables) {
        const ownerSubjectId = tbl.def?.ownerSubjectId;
        const tableName = tbl.def?.name ?? tbl.tableId;
        if (ownerSubjectId && matchIds.has(ownerSubjectId.toLowerCase())) {
          items.push({
            tableId: tbl.tableId,
            tableName,
            label: tableName,
            valueText: String(tbl.rowCount),
          });
        }
      }
    }
    return items.slice(0, 6);
  }, [
    projectedObject.properties,
    worldCustomTableDetail,
    worldCustomTables,
    object.objectId,
    object.title,
    resolvedLocationCardId,
    linkedLocationCard,
  ]);

  // Card 5: Present characters & Controlling faction
  const castAndFaction = useMemo(() => {
    const props = projectedObject.properties ?? {};
    const presentIds = new Set<string>();
    if (Array.isArray(props.presentCharacterIds)) {
      for (const id of props.presentCharacterIds) {
        if (typeof id === 'string' && id.trim()) presentIds.add(id.trim());
      }
    }
    // Also infer from scenes occurring at this place (filtered by asOfChapterOrdinal when set)
    const scenePool =
      asOfChapterOrdinal !== undefined
        ? narrativeLinks.scenes.filter((sc) => sc.presentationOrder.chapter <= asOfChapterOrdinal)
        : narrativeLinks.scenes;
    const latestScenes =
      asOfChapterOrdinal !== undefined && scenePool.length > 0
        ? scenePool.filter(
            (sc) =>
              sc.presentationOrder.chapter ===
              Math.max(...scenePool.map((item) => item.presentationOrder.chapter)),
          )
        : scenePool.slice(0, 3);
    for (const sc of latestScenes) {
      for (const ref of sc.assetRefs ?? []) {
        if (characterCards.some((c) => c.id === ref)) presentIds.add(ref);
      }
    }

    const presentCharacters = [...presentIds].map((id) => {
      const card = characterCards.find((c) => c.id === id);
      return { id, name: card?.name ?? id, hasCard: Boolean(card) };
    });

    const factionId =
      typeof props.controllingFactionId === 'string' && props.controllingFactionId.trim()
        ? props.controllingFactionId.trim()
        : undefined;
    const factionCard =
      (factionId ? organizationCards.find((c) => c.id === factionId) : undefined) ??
      organizationCards.find(
        (c) =>
          c.basics?.headquarters &&
          (c.basics.headquarters === resolvedLocationCardId ||
            c.basics.headquarters === linkedLocationCard?.name ||
            c.basics.headquarters === object.title),
      );
    const factionName =
      factionCard?.name ??
      (typeof props.controllingFactionName === 'string' && props.controllingFactionName.trim()
        ? props.controllingFactionName.trim()
        : undefined) ??
      linkedLocationCard?.progressionTier?.localPowerRegime;
    const controlStatus =
      typeof props.controlStatus === 'string' && props.controlStatus.trim()
        ? props.controlStatus.trim()
        : undefined;

    return {
      presentCharacters,
      factionId: factionCard?.id ?? factionId,
      factionName,
      controlStatus,
    };
  }, [
    projectedObject.properties,
    asOfChapterOrdinal,
    narrativeLinks.scenes,
    characterCards,
    organizationCards,
    resolvedLocationCardId,
    linkedLocationCard,
    object.title,
  ]);

  const storyStateSummary = useMemo(() => {
    const raw = projectedObject.properties?.storyState;
    if (typeof raw === 'string' && raw.trim()) {
      return t(`atlasDetail.drawer.statusLabels.${raw.trim()}`);
    }
    return t('atlasDetail.drawer.statusLabels.intact');
  }, [projectedObject.properties, t]);

  // Execute safe workspace edit + readback
  const commitDeltas = async (deltas: AtlasDelta[], successMessage: string) => {
    if (saving || isLocked) return;
    setSaving(true);
    setFeedback(null);
    const abort = new AbortController();
    try {
      const command = makeAtlasCommand(
        workspace,
        {
          operationId: crypto.randomUUID(),
          projectId: workspace.projectId,
          actor: { id: 'author', kind: 'author' },
        },
        deltas,
        'design_revision',
      );
      const delivery = await host.port.edit(command, abort.signal);
      if (
        delivery.status === 'settled' &&
        (delivery.delivery.receipt.status === 'applied' ||
          delivery.delivery.receipt.status === 'no-op')
      ) {
        try {
          const fresh = await host.port.read(workspace.projectId, abort.signal);
          onWorkspaceUpdated?.(fresh);
        } catch {
          // Readback optional if host already pushes updates.
        }
        setFeedback({ intent: 'success', text: successMessage });
      } else {
        setFeedback({ intent: 'warning', text: t('atlas.saveError') });
      }
    } catch {
      setFeedback({ intent: 'warning', text: t('atlas.saveError') });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveBasics = () => {
    const nextTitle = nameDraft.trim();
    if (!nextTitle) return;
    const updated: SpatialObject = {
      ...object,
      title: resolvedLocationCardId ? object.title : nextTitle,
      kind: kindDraft,
      authored: true,
    };
    void commitDeltas(
      [{ op: 'put', collection: 'objects', id: object.objectId, value: updated }],
      t('atlas.applied'),
    );
  };

  const handleBindLocationCard = () => {
    if (!bindCardId) return;
    const card = locationCards.find((c) => c.id === bindCardId);
    if (!card) return;
    const updated: SpatialObject = {
      ...object,
      locationId: card.id,
      title: card.name,
      authored: true,
    };
    void commitDeltas(
      [{ op: 'put', collection: 'objects', id: object.objectId, value: updated }],
      t('atlas.applied'),
    );
    setBindCardId('');
  };

  const handleUnlinkLocationCard = () => {
    const updated: SpatialObject = { ...object, authored: true };
    delete updated.locationId;
    void commitDeltas(
      [{ op: 'put', collection: 'objects', id: object.objectId, value: updated }],
      t('atlas.applied'),
    );
  };

  const handleSaveFogSettings = () => {
    const payload: Record<string, JsonValue> = {
      defaultVisibility: fogVisibility,
      ...(surfaceFacade.trim() ? { surfaceFacadeTitle: surfaceFacade.trim() } : {}),
      ...(linkedPromiseId ? { linkedPromiseId } : {}),
    };
    const nextExt: NamespacedExtension = {
      namespace: 'closure:spatial-fog',
      schemaVersion: 1,
      payload,
    };
    const otherExtensions = (object.extensions ?? []).filter(
      (entry) => !(entry.namespace === 'closure:spatial-fog' && entry.schemaVersion === 1),
    );
    const nextProps: Record<string, JsonValue> = {
      ...(object.properties ?? {}),
      fogVisibility,
    };
    if (surfaceFacade.trim()) nextProps.surfaceFacadeTitle = surfaceFacade.trim();
    else delete nextProps.surfaceFacadeTitle;
    if (linkedPromiseId) nextProps.linkedPromiseId = linkedPromiseId;
    else delete nextProps.linkedPromiseId;

    const updated: SpatialObject = {
      ...object,
      extensions: [...otherExtensions, nextExt],
      properties: nextProps,
      authored: true,
    };
    void commitDeltas(
      [{ op: 'put', collection: 'objects', id: object.objectId, value: updated }],
      t('atlasDetail.overview.fogSavedHint'),
    );
  };

  // Cross-page jump handlers (using panelsSlice.navigateFromAtlas)
  const navMeta = { sourceMapId: ownerMapId, sourceObjectId: object.objectId };

  const openSettingCard = (
    cardId?: string,
    cardType: 'location' | 'character' | 'organization' = 'location',
  ) => {
    if (cardId && cardType === 'location' && host.port.openDetail) {
      void host.port.openDetail(
        { ...object, locationId: cardId },
        { projectId: workspace.projectId, revision: workspace.revision },
        new AbortController().signal,
      );
      return;
    }
    if (cardId) {
      setSettingTab('cards');
      selectSettingCard(cardId);
      requestSettingDetailOpen();
    }
    navigateFromAtlas(
      projectPath,
      {
        host: 'setting',
        ...(cardId ? { assetCardId: cardId } : {}),
        cardType,
        objectId: object.objectId,
      },
      navMeta,
    );
  };

  const primaryChapter = narrativeLinks.chapters[0];
  const primaryUnit = narrativeLinks.units[0];
  const primaryPhase = narrativeLinks.phases[0];
  const primaryScene = narrativeLinks.scenes[0];

  const handleJumpWriting = (chapterId?: string) => {
    const targetChapterId = chapterId ?? primaryChapter?.id;
    if (targetChapterId) selectChapter(targetChapterId);
    navigateFromAtlas(
      projectPath,
      {
        host: 'writing',
        ...(targetChapterId ? { chapterId: targetChapterId } : {}),
        ...(asOfChapterOrdinal !== undefined ? { chapterOrdinal: asOfChapterOrdinal } : {}),
        ...(resolvedLocationCardId ? { locationCardId: resolvedLocationCardId } : {}),
        objectId: object.objectId,
      },
      navMeta,
    );
  };

  const handleJumpOutline = (phaseId?: string, unitId?: string) => {
    navigateFromAtlas(
      projectPath,
      {
        host: 'outline',
        ...((phaseId ?? primaryPhase?.id) ? { phaseId: phaseId ?? primaryPhase?.id } : {}),
        ...((unitId ?? primaryUnit?.id) ? { unitId: unitId ?? primaryUnit?.id } : {}),
        ...(resolvedLocationCardId ? { locationCardId: resolvedLocationCardId } : {}),
        objectId: object.objectId,
      },
      navMeta,
    );
  };

  const handleJumpStructure = (sceneId?: string) => {
    navigateFromAtlas(
      projectPath,
      {
        host: 'structure',
        ...((sceneId ?? primaryScene?.id) ? { sceneId: sceneId ?? primaryScene?.id } : {}),
        ...(primaryPhase?.id ? { phaseId: primaryPhase.id } : {}),
        ...(primaryUnit?.id ? { unitId: primaryUnit.id } : {}),
        ...(asOfChapterOrdinal !== undefined ? { chapterOrdinal: asOfChapterOrdinal } : {}),
        ...(resolvedLocationCardId ? { locationCardId: resolvedLocationCardId } : {}),
        objectId: object.objectId,
      },
      navMeta,
    );
  };

  const handleJumpImageStudio = () => {
    useVisualStudioStore.getState().setVisualActiveStudioTab('composer');
    navigateFromAtlas(
      projectPath,
      {
        host: 'imageStudio',
        ...(resolvedLocationCardId ? { locationCardId: resolvedLocationCardId } : {}),
        objectId: object.objectId,
        objectTitle: linkedLocationCard?.name ?? object.title,
        storyStateSummary,
        ...(asOfChapterOrdinal !== undefined ? { asOfStoryTime: asOfChapterOrdinal } : {}),
        intent: 'generate-landmark',
      },
      navMeta,
    );
  };

  const handleJumpWorldState = (tableId?: string) => {
    const worldSubjectId = worldOverview?.subjects?.find(
      (subj) => subj.sourceCardId === resolvedLocationCardId || subj.id === resolvedLocationCardId,
    )?.id;
    navigateFromAtlas(
      projectPath,
      {
        host: 'worldState',
        ...(worldSubjectId ? { subjectId: worldSubjectId } : {}),
        ...(resolvedLocationCardId ? { locationCardId: resolvedLocationCardId } : {}),
        ...(tableId ? { tableId } : {}),
        ...(asOfChapterOrdinal !== undefined ? { asOfChapterOrdinal } : {}),
      },
      navMeta,
    );
  };

  return (
    <div className={styles.root} data-atlas-tab="overview">
      {feedback && (
        <MessageBar intent={feedback.intent}>
          <MessageBarBody>{feedback.text}</MessageBarBody>
        </MessageBar>
      )}

      {/* Cross-page quick jump bar */}
      <section className={styles.card} aria-label={t('atlasDetail.overview.quickJumpTitle')}>
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="openInNew" />
            {t('atlasDetail.overview.quickJumpTitle')}
          </h3>
        </div>
        <div className={styles.jumpGrid}>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="edit" />}
            data-atlas-jump="writing"
            onClick={() => handleJumpWriting()}
          >
            {t('atlas.inspector.jumpWriting')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="book" />}
            data-atlas-jump="outline"
            onClick={() => handleJumpOutline()}
          >
            {t('atlas.inspector.jumpOutline')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="branch" />}
            data-atlas-jump="structure"
            onClick={() => handleJumpStructure()}
          >
            {t('atlas.inspector.jumpStructure')}
          </Button>
          <Tooltip
            label={
              resolvedLocationCardId
                ? t('atlasDetail.overview.settingCardOpen')
                : t('atlas.inspector.jumpDisabledNoLink')
            }
          >
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="library" />}
              data-atlas-jump="setting"
              disabled={!resolvedLocationCardId}
              onClick={() => openSettingCard(resolvedLocationCardId, 'location')}
            >
              {t('atlas.inspector.jumpSetting')}
            </Button>
          </Tooltip>
        </div>
        <Button
          size="small"
          appearance="secondary"
          className={styles.artCta}
          icon={<FluentIcon name="image" />}
          data-atlas-jump="imageStudio"
          onClick={handleJumpImageStudio}
        >
          {t('atlasDetail.overview.generateLandmarkArt')}
        </Button>
      </section>

      {/* Wave 9B: Master Background & Lighting Variants Visual Preview Strip */}
      <AtlasVisualBackdropStrip
        projectPath={projectPath}
        projectId={workspace.projectId}
        objectId={object.objectId}
        locationCardId={resolvedLocationCardId}
        objectTitle={linkedLocationCard?.name ?? object.title}
        onOpenVisualStudio={handleJumpImageStudio}
      />

      {/* Link Card 1: Linked Setting Card */}
      <section className={styles.card} data-ecosystem-card="setting-card">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="library" />
            {t('atlasDetail.overview.settingCardTitle')}
          </h3>
          {resolvedLocationCardId && (
            <div className={styles.chipRow}>
              <Button
                size="small"
                appearance="subtle"
                onClick={() => openSettingCard(resolvedLocationCardId, 'location')}
              >
                {t('atlasDetail.overview.settingCardOpen')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={saving || isLocked}
                onClick={handleUnlinkLocationCard}
              >
                {t('atlas.inspector.unlinkBookSetting')}
              </Button>
            </div>
          )}
        </div>
        {linkedLocationCard ? (
          <>
            <p className={styles.listItemTitle}>{linkedLocationCard.name}</p>
            {linkedLocationCard.summary && (
              <p className={styles.mutedText}>{linkedLocationCard.summary}</p>
            )}
            {(linkedLocationCard.progressionTier?.levelRange ||
              linkedLocationCard.progressionTier?.ceilingLimit ||
              linkedLocationCard.progressionTier?.localPowerRegime ||
              (linkedLocationCard.progressionTier?.coreResources?.length ?? 0) > 0) && (
              <div className={styles.metaGrid}>
                {linkedLocationCard.progressionTier?.levelRange && (
                  <div className={styles.metaItem}>
                    <span className={styles.metaLabel}>{t('atlasDetail.overview.tierRange')}</span>
                    <span className={styles.metaValue}>
                      {linkedLocationCard.progressionTier.levelRange}
                    </span>
                  </div>
                )}
                {linkedLocationCard.progressionTier?.ceilingLimit && (
                  <div className={styles.metaItem}>
                    <span className={styles.metaLabel}>
                      {t('atlasDetail.overview.tierCeiling')}
                    </span>
                    <span className={styles.metaValue}>
                      {linkedLocationCard.progressionTier.ceilingLimit}
                    </span>
                  </div>
                )}
                {linkedLocationCard.progressionTier?.localPowerRegime && (
                  <div className={styles.metaItem}>
                    <span className={styles.metaLabel}>{t('atlasDetail.overview.tierRegime')}</span>
                    <span className={styles.metaValue}>
                      {linkedLocationCard.progressionTier.localPowerRegime}
                    </span>
                  </div>
                )}
                {(linkedLocationCard.progressionTier?.coreResources?.length ?? 0) > 0 && (
                  <div className={styles.metaItem}>
                    <span className={styles.metaLabel}>
                      {t('atlasDetail.overview.tierResources')}
                    </span>
                    <span className={styles.metaValue}>
                      {linkedLocationCard.progressionTier!.coreResources!.join(' · ')}
                    </span>
                  </div>
                )}
              </div>
            )}
            {(linkedLocationCard.environment?.moodKeywords?.length ?? 0) > 0 && (
              <div className={styles.chipRow}>
                {linkedLocationCard.environment!.moodKeywords!.map((kw) => (
                  <Badge key={kw} appearance="tint" size="small">
                    {kw}
                  </Badge>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <p className={styles.mutedText}>
              {resolvedLocationCardId
                ? `${t('atlas.inspector.linkedBookSetting')}：${resolvedLocationCardId}`
                : t('atlasDetail.overview.settingCardUnbound')}
            </p>
            {locationCards.length > 0 && !resolvedLocationCardId && (
              <div className={styles.inlineRow}>
                <Field
                  label={t('atlasDetail.overview.settingCardBindLabel')}
                  className={styles.growField}
                >
                  <Select
                    size="small"
                    value={bindCardId}
                    disabled={saving || isLocked}
                    onChange={(_, data) => setBindCardId(data.value)}
                  >
                    <option value="">{t('atlasDetail.overview.settingCardChoose')}</option>
                    {locationCards.map((card) => (
                      <option key={card.id} value={card.id}>
                        {card.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button
                  size="small"
                  appearance="secondary"
                  disabled={!bindCardId || saving || isLocked}
                  onClick={handleBindLocationCard}
                >
                  {t('atlasDetail.overview.settingCardBindAction')}
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {/* Link Card 2: StoryUnits, Episodes & Chapters */}
      <section className={styles.card} data-ecosystem-card="story-units">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="book" />
            {t('atlasDetail.overview.storyUnitsTitle')}
          </h3>
        </div>
        {narrativeLinks.units.length === 0 &&
        narrativeLinks.phases.length === 0 &&
        narrativeLinks.chapters.length === 0 &&
        narrativeLinks.scenes.length === 0 ? (
          <p className={styles.mutedText}>{t('atlasDetail.overview.storyUnitsEmpty')}</p>
        ) : (
          <>
            {narrativeLinks.units.map((unit) => (
              <div key={unit.id} className={styles.listItem}>
                <div className={styles.listItemCopy}>
                  <span className={styles.listItemTitle}>{unit.title}</span>
                  <span className={styles.mutedText}>
                    {unit.phaseTitle
                      ? `${unit.phaseTitle} · ${t('atlasDetail.overview.unitTag')}`
                      : t('atlasDetail.overview.unitTag')}
                  </span>
                </div>
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => handleJumpOutline(unit.phaseId, unit.id)}
                >
                  {t('atlasDetail.overview.jumpToUnit')}
                </Button>
              </div>
            ))}
            {narrativeLinks.chapters.slice(0, 5).map((chapter) => (
              <div key={chapter.id} className={styles.listItem}>
                <div className={styles.listItemCopy}>
                  <span className={styles.listItemTitle}>{chapter.title || chapter.id}</span>
                  <span className={styles.mutedText}>{t('atlasDetail.overview.chapterTag')}</span>
                </div>
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => handleJumpWriting(chapter.id)}
                >
                  {t('atlasDetail.overview.jumpToChapter')}
                </Button>
              </div>
            ))}
            {narrativeLinks.scenes.slice(0, 4).map((scene) => (
              <div key={scene.id} className={styles.listItem}>
                <div className={styles.listItemCopy}>
                  <span className={styles.listItemTitle}>{scene.title ?? scene.id}</span>
                  <span className={styles.mutedText}>{t('atlasDetail.overview.sceneTag')}</span>
                </div>
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => handleJumpStructure(scene.id)}
                >
                  {t('atlasDetail.overview.jumpToScene')}
                </Button>
              </div>
            ))}
          </>
        )}
      </section>

      {/* Link Card 3: Foreshadowing & Spatial Fog / Surface Facade */}
      <section className={styles.card} data-ecosystem-card="fog-promises">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="eye" />
            {t('atlasDetail.overview.fogPromiseTitle')}
          </h3>
          {fogVisibility !== 'known' && (
            <Badge appearance="outline" size="small">
              {t('atlas.fog.secretUnrevealed')}
            </Badge>
          )}
        </div>
        {horizonMode !== 'author' && fogVisibility !== 'known' && (
          <div className={styles.fogBanner}>
            {surfaceFacade.trim() ? surfaceFacade.trim() : t('atlas.fog.unknownArea')}
          </div>
        )}
        <Switch
          label={t('atlasDetail.overview.fogHidden')}
          checked={fogVisibility !== 'known'}
          disabled={saving || isLocked}
          onChange={(_, data) => setFogVisibility(data.checked ? 'hidden' : 'known')}
        />
        {fogVisibility !== 'known' && (
          <>
            <Field label={t('atlasDetail.overview.fogVisibilityLabel')}>
              <Select
                size="small"
                value={fogVisibility}
                disabled={saving || isLocked}
                onChange={(_, data) => setFogVisibility(data.value as FogVisibility)}
              >
                <option value="hidden">{t('atlasDetail.overview.fogHidden')}</option>
                <option value="rumored">{t('atlasDetail.overview.fogRumored')}</option>
              </Select>
            </Field>
            <Field label={t('atlasDetail.overview.surfaceFacadeLabel')}>
              <Input
                size="small"
                value={surfaceFacade}
                disabled={saving || isLocked}
                placeholder={t('atlasDetail.overview.surfaceFacadePlaceholder')}
                onChange={(_, data) => setSurfaceFacade(data.value)}
              />
            </Field>
          </>
        )}
        <Field label={t('atlasDetail.overview.linkedPromiseLabel')}>
          <Select
            size="small"
            value={linkedPromiseId}
            disabled={saving || isLocked}
            onChange={(_, data) => setLinkedPromiseId(data.value)}
          >
            <option value="">{t('atlasDetail.overview.linkedPromiseNone')}</option>
            {allPromises.map((promise) => (
              <option key={promise.id} value={promise.id}>
                {promise.title}
              </option>
            ))}
          </Select>
        </Field>
        {linkedPromises.length > 0 && (
          <div className={styles.chipRow}>
            {linkedPromises.map((promise) => (
              <Badge key={promise.id} appearance="tint" size="small">
                {`${promise.title} · ${
                  promise.status === 'fulfilled'
                    ? t('atlasDetail.overview.promiseFulfilled')
                    : promise.paused
                      ? t('atlasDetail.overview.promisePaused')
                      : promise.status === 'abandoned'
                        ? t('atlasDetail.overview.promiseAbandoned')
                        : t('atlasDetail.overview.promiseOpen')
                }`}
              </Badge>
            ))}
          </div>
        )}
        <div className="atlas-actions">
          <Button
            size="small"
            appearance="secondary"
            disabled={saving || isLocked}
            onClick={handleSaveFogSettings}
          >
            {t('atlasDetail.overview.saveFogSettings')}
          </Button>
        </div>
      </section>

      {/* Link Card 4: Linked System Table Metrics */}
      <section className={styles.card} data-ecosystem-card="system-metrics">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="table" />
            {t('atlasDetail.overview.metricsTitle')}
          </h3>
          <Button
            size="small"
            appearance="subtle"
            onClick={() => handleJumpWorldState(linkedMetrics[0]?.tableId)}
          >
            {linkedMetrics.length > 0
              ? t('atlasDetail.overview.metricsOpenWorldState')
              : t('atlasDetail.overview.metricsLinkAction')}
          </Button>
        </div>
        {linkedMetrics.length === 0 ? (
          <p className={styles.mutedText}>{t('atlasDetail.overview.metricsEmpty')}</p>
        ) : (
          linkedMetrics.map((metric, idx) => (
            <div key={`${metric.label}:${idx}`} className={styles.metricRow}>
              <div className={styles.metricTop}>
                <span>
                  {metric.tableName ? `${metric.tableName} · ${metric.label}` : metric.label}
                </span>
                <strong>{metric.valueText}</strong>
              </div>
              {metric.ratio !== undefined && <ProgressBar value={metric.ratio} />}
            </div>
          ))
        )}
      </section>

      {/* Link Card 5: Present Characters & Controlling Faction */}
      <section className={styles.card} data-ecosystem-card="cast-faction">
        <div className={styles.cardHead}>
          <h3 className={styles.cardTitle}>
            <FluentIcon name="people" />
            {t('atlasDetail.overview.castFactionTitle')}
          </h3>
        </div>
        <div className={styles.listItem}>
          <div className={styles.listItemCopy}>
            <span className={styles.metaLabel}>{t('atlasDetail.overview.factionLabel')}</span>
            <span className={styles.listItemTitle}>
              {castAndFaction.factionName ?? t('atlasDetail.overview.factionUnset')}
            </span>
          </div>
          {castAndFaction.controlStatus && (
            <Badge appearance="tint" size="small">
              {t(`atlasDetail.drawer.statusLabels.${castAndFaction.controlStatus}`)}
            </Badge>
          )}
          {castAndFaction.factionId && (
            <Button
              size="small"
              appearance="subtle"
              onClick={() => openSettingCard(castAndFaction.factionId, 'organization')}
            >
              {t('atlasDetail.overview.openFactionCard')}
            </Button>
          )}
        </div>
        {castAndFaction.presentCharacters.length === 0 ? (
          <p className={styles.mutedText}>{t('atlasDetail.overview.castEmpty')}</p>
        ) : (
          <div className={styles.chipRow}>
            {castAndFaction.presentCharacters.map((char) => (
              <Button
                key={char.id}
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="people" />}
                onClick={() => openSettingCard(char.id, 'character')}
              >
                {char.name}
              </Button>
            ))}
          </div>
        )}
      </section>

      {/* Place Basics & Submaps */}
      <section className={styles.card} data-ecosystem-card="place-basics">
        <div className={styles.inlineRow}>
          <Field
            label={t('atlasDetail.overview.placeNameLabel')}
            hint={resolvedLocationCardId ? t('atlas.inspector.renameSyncHint') : undefined}
            className={styles.growField}
          >
            <Input
              size="small"
              value={nameDraft}
              disabled={saving || isLocked || Boolean(resolvedLocationCardId)}
              onChange={(_, data) => setNameDraft(data.value)}
            />
          </Field>
          <Field label={t('atlasDetail.overview.placeKindLabel')} className={styles.growField}>
            <Select
              size="small"
              value={kindDraft}
              disabled={saving || isLocked}
              onChange={(_, data) => setKindDraft(data.value as SpatialObject['kind'])}
            >
              {OBJECT_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`atlasDetail.drawer.kindLabels.${kind}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="atlas-actions">
          <Button
            size="small"
            appearance="secondary"
            disabled={
              saving ||
              isLocked ||
              !nameDraft.trim() ||
              (nameDraft.trim() === object.title && kindDraft === object.kind)
            }
            onClick={handleSaveBasics}
          >
            {t('atlasDetail.overview.saveBasics')}
          </Button>
        </div>
        {submapLinks.length > 0 && (
          <div className={styles.chipRow}>
            {submapLinks.map((sub) => (
              <Button
                key={sub.mapId}
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="openFolder" />}
                onClick={() => {
                  if (host.port.openSubmap) {
                    void host.port.openSubmap(
                      sub.mapId,
                      { projectId: workspace.projectId, revision: workspace.revision },
                      new AbortController().signal,
                    );
                  }
                }}
              >
                {`${t('atlasDetail.overview.submapDrill')} · ${sub.title}`}
              </Button>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
