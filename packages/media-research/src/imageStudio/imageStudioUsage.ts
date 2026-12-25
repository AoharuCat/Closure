import type { z } from 'zod';
import {
  extractAtlasBindingTargetId,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
  type AtlasWorkspace,
  type NarrativeSpatialExtensionV1,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import type { projectDocumentSchema } from '@closure/shared-contracts';
import type {
  MediaUseTarget,
  StudioContextInput,
  StudioPreparedContext,
  StudioSourceEntry,
  StudioUsageTarget,
} from '@closure/shared-contracts';
import { StudioError } from './store';

type ProjectDocument = z.infer<typeof projectDocumentSchema>;
type AssetCard = NonNullable<ProjectDocument['asset_cards']>[number];

export interface StudioAtlasContextOptions {
  atlas?: AtlasWorkspace | null;
  /** Optional story-time label or point for temporal visual prompt context. */
  storyTime?: string | null;
  /** Optional per-object temporal/world state snapshot (e.g. weather, battle damage, faction control). */
  temporalStateByObjectId?: Readonly<Record<string, Record<string, unknown>>>;
}

export interface AtlasMapStudioContext {
  kind: 'atlas-map';
  mapId: string;
  title: string;
  domainId: string;
  viewKind: 'region' | 'floor' | 'topology';
  baseImageRef: string | null;
  baseImagePlacement: unknown;
  visibleLandmarks: Array<{ objectId: string; title: string; kind: SpatialObject['kind'] }>;
  storyTime: string | null;
}

export interface AtlasLandmarkStudioContext {
  kind: 'atlas-object';
  objectId: string;
  title: string;
  objectKind: SpatialObject['kind'];
  domainId: string;
  mapId: string | null;
  locationCardId: string | null;
  environment: {
    terrain?: string;
    climate?: string;
    palette?: string;
    lighting?: string;
    sound?: string;
    smell?: string;
    moodKeywords?: string[];
  } | null;
  narrativeSpatial: NarrativeSpatialExtensionV1['payload'] | null;
  temporalState: Record<string, unknown> | null;
  storyTime: string | null;
  spatialProperties: Record<string, unknown> | null;
  visualBrief: string;
}

function scenes(document: ProjectDocument) {
  return document.meta.type === 'script'
    ? (document.script?.scenes ?? []).map((scene) => ({
        id: scene.id,
        label: scene.title,
        sourceId: `script-scene:${scene.id}`,
        value: scene,
      }))
    : (document.scene_graph?.nodes ?? []).map((scene) => ({
        id: scene.id,
        label: scene.title ?? scene.id,
        sourceId: `scene-graph:${scene.id}`,
        value: scene,
      }));
}

function isAtlasObjectHiddenSecret(obj: SpatialObject): boolean {
  const fog = readSpatialFogExtension(obj.extensions);
  if (fog?.defaultVisibility === 'secret_author_only') return true;
  if (
    obj.properties &&
    (obj.properties.visibility === 'author_only' ||
      obj.properties.visibility === 'hidden' ||
      obj.properties.secret === true)
  ) {
    return true;
  }
  return false;
}

function resolvePrimaryMapIdForObject(atlas: AtlasWorkspace, obj: SpatialObject): string | null {
  for (const feature of Object.values(atlas.features ?? {})) {
    if (feature.objectId === obj.objectId && atlas.maps?.[feature.mapId]) {
      return feature.mapId;
    }
  }
  for (const map of Object.values(atlas.maps ?? {})) {
    if (map.domainId === obj.domainId) return map.mapId;
  }
  return null;
}

function resolveLocationCardForObject(
  document: ProjectDocument,
  atlas: AtlasWorkspace,
  obj: SpatialObject,
): Extract<AssetCard, { type: 'location' }> | undefined {
  const locationCards = (document.asset_cards ?? []).filter(
    (card): card is Extract<AssetCard, { type: 'location' }> => card.type === 'location',
  );
  if (locationCards.length === 0) return undefined;

  if (obj.locationId) {
    const direct = locationCards.find((card) => card.id === obj.locationId);
    if (direct) return direct;
  }
  for (const binding of Object.values(atlas.bindings ?? {})) {
    if (binding.objectId !== obj.objectId || binding.targetKind !== 'location') continue;
    const targetId = extractAtlasBindingTargetId(binding.target);
    if (!targetId) continue;
    const bound = locationCards.find((card) => card.id === targetId);
    if (bound) return bound;
  }
  const normalizedTitle = obj.title.trim().toLowerCase();
  return locationCards.find((card) => card.name.trim().toLowerCase() === normalizedTitle);
}

function buildAtlasLandmarkContext(
  document: ProjectDocument,
  atlas: AtlasWorkspace,
  obj: SpatialObject,
  options?: StudioAtlasContextOptions,
): AtlasLandmarkStudioContext {
  const locationCard = resolveLocationCardForObject(document, atlas, obj);
  const rawEnv = locationCard?.environment ?? null;
  const environment = rawEnv
    ? {
        ...(rawEnv.terrain ? { terrain: rawEnv.terrain } : {}),
        ...(rawEnv.climate ? { climate: rawEnv.climate } : {}),
        ...(rawEnv.palette ? { palette: rawEnv.palette } : {}),
        ...(rawEnv.lighting ? { lighting: rawEnv.lighting } : {}),
        ...(rawEnv.sound ? { sound: rawEnv.sound } : {}),
        ...(rawEnv.smell ? { smell: rawEnv.smell } : {}),
        ...(rawEnv.moodKeywords?.length ? { moodKeywords: [...rawEnv.moodKeywords] } : {}),
      }
    : null;
  const narrativeSpatial = readNarrativeSpatialExtension(obj.extensions) ?? null;
  const temporalState = options?.temporalStateByObjectId?.[obj.objectId] ?? null;
  const storyTime = options?.storyTime ?? null;
  const mapId = resolvePrimaryMapIdForObject(atlas, obj);

  const briefParts: string[] = [`地标「${obj.title}」（${obj.kind}）`];
  if (environment) {
    const envBits = [
      environment.terrain ? `地形：${environment.terrain}` : '',
      environment.climate ? `气候：${environment.climate}` : '',
      environment.palette ? `色调：${environment.palette}` : '',
      environment.lighting ? `光影：${environment.lighting}` : '',
      environment.moodKeywords?.length ? `氛围：${environment.moodKeywords.join('、')}` : '',
    ].filter(Boolean);
    if (envBits.length > 0) briefParts.push(envBits.join('；'));
  }
  if (narrativeSpatial) {
    const stateBits = [
      narrativeSpatial.controlStatus ? `态势：${narrativeSpatial.controlStatus}` : '',
      narrativeSpatial.damageSummary ? `战损/现状：${narrativeSpatial.damageSummary}` : '',
      narrativeSpatial.tacticalTraits?.length
        ? `地势特征：${narrativeSpatial.tacticalTraits.join('、')}`
        : '',
    ].filter(Boolean);
    if (stateBits.length > 0) briefParts.push(stateBits.join('；'));
  }
  if (storyTime) briefParts.push(`时点：${storyTime}`);
  if (temporalState && Object.keys(temporalState).length > 0) {
    const stateSummary = Object.entries(temporalState)
      .slice(0, 6)
      .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join('、');
    briefParts.push(`当前状态：${stateSummary}`);
  }

  return {
    kind: 'atlas-object',
    objectId: obj.objectId,
    title: obj.title,
    objectKind: obj.kind,
    domainId: obj.domainId,
    mapId,
    locationCardId: locationCard?.id ?? null,
    environment,
    narrativeSpatial,
    temporalState,
    storyTime,
    spatialProperties: obj.properties ? { ...obj.properties } : null,
    visualBrief: briefParts.join('｜'),
  };
}

function buildAtlasMapContext(
  atlas: AtlasWorkspace,
  mapId: string,
  options?: StudioAtlasContextOptions,
): AtlasMapStudioContext | undefined {
  const map = atlas.maps?.[mapId];
  if (!map) return undefined;
  const featureObjectIds = new Set(
    Object.values(atlas.features ?? {})
      .filter((f) => f.mapId === mapId && typeof f.objectId === 'string')
      .map((f) => f.objectId!),
  );
  const visibleLandmarks = Object.values(atlas.objects ?? {})
    .filter(
      (obj) =>
        obj.adoption === 'adopted' &&
        obj.kind !== 'annotation' &&
        !isAtlasObjectHiddenSecret(obj) &&
        (featureObjectIds.has(obj.objectId) || obj.domainId === map.domainId),
    )
    .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))
    .slice(0, 32)
    .map((obj) => ({ objectId: obj.objectId, title: obj.title, kind: obj.kind }));

  return {
    kind: 'atlas-map',
    mapId: map.mapId,
    title: map.title,
    domainId: map.domainId,
    viewKind: map.viewKind,
    baseImageRef: map.baseImageRef ?? null,
    baseImagePlacement: map.baseImagePlacement ?? null,
    visibleLandmarks,
    storyTime: options?.storyTime ?? null,
  };
}

/** Canonical source subjects only. A locator grants neither execution nor scene facts. */
export function readStudioContextSubject(
  document: ProjectDocument,
  sourceId: string,
  options?: StudioAtlasContextOptions,
): unknown {
  if (sourceId === 'project.yaml:meta') return document.meta;
  if (sourceId.startsWith('asset-card:'))
    return document.asset_cards?.find((card) => card.id === sourceId.slice(11));
  if (sourceId.startsWith('atlas-map:') && options?.atlas) {
    return buildAtlasMapContext(options.atlas, sourceId.slice('atlas-map:'.length), options);
  }
  if (sourceId.startsWith('atlas-object:') && options?.atlas) {
    const objId = sourceId.slice('atlas-object:'.length);
    const obj = options.atlas.objects?.[objId];
    if (!obj || obj.adoption !== 'adopted') return undefined;
    return buildAtlasLandmarkContext(document, options.atlas, obj, options);
  }
  return scenes(document).find((scene) => scene.sourceId === sourceId)?.value;
}

export function studioSourceEntries(
  document: ProjectDocument,
  context: StudioPreparedContext,
  options?: StudioAtlasContextOptions,
): StudioSourceEntry[] {
  const scope = {
    novelId: document.meta.id,
    expectedSourceRevision: String(document.meta.version),
    horizon: context.horizon,
    storyTime: context.storyTime,
    viewpoint: context.viewpoint,
    referenceRoles: [],
  };
  const entries: StudioSourceEntry[] = [
    {
      kind: 'project',
      label: document.meta.name,
      context: { ...scope, sourceId: 'project.yaml:meta', returnTarget: { kind: 'image_gen' } },
    },
    ...(document.asset_cards ?? []).map((card) => ({
      kind: 'asset-card' as const,
      label: card.name,
      cardType: card.type,
      context: {
        ...scope,
        sourceId: `asset-card:${card.id}`,
        returnTarget: { kind: 'asset-card' as const, cardId: card.id },
      },
    })),
    ...scenes(document).map((scene) => ({
      kind: 'scene' as const,
      label: scene.label,
      context: {
        ...scope,
        sourceId: scene.sourceId,
        returnTarget: { kind: 'scene' as const, sceneId: scene.id },
      },
    })),
  ];

  const atlas = options?.atlas;
  if (atlas) {
    for (const map of Object.values(atlas.maps ?? {}).sort((a, b) =>
      a.mapId < b.mapId ? -1 : a.mapId > b.mapId ? 1 : 0,
    )) {
      entries.push({
        kind: 'project',
        label: map.title,
        context: {
          ...scope,
          sourceId: `atlas-map:${map.mapId}`,
          returnTarget: { kind: 'atlas-map', mapId: map.mapId },
        },
      });
    }
    for (const obj of Object.values(atlas.objects ?? {})
      .filter((o) => o.adoption === 'adopted' && o.kind !== 'annotation')
      .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))) {
      const primaryMapId = resolvePrimaryMapIdForObject(atlas, obj);
      entries.push({
        kind: 'asset-card',
        cardType: 'location',
        label: obj.title,
        context: {
          ...scope,
          sourceId: `atlas-object:${obj.objectId}`,
          returnTarget: {
            kind: 'atlas-object',
            objectId: obj.objectId,
            ...(primaryMapId ? { mapId: primaryMapId } : {}),
          },
        },
      });
    }
  }

  return entries;
}

/** The existing media-use table owns adoption; semantic cards gain no image fields. */
export function studioUsageTargets(
  document: ProjectDocument,
  options?: StudioAtlasContextOptions,
): StudioUsageTarget[] {
  const revision = String(document.meta.version);
  const targets: StudioUsageTarget[] = [
    {
      label: document.meta.name,
      sourceId: 'project.yaml:meta',
      sourceRevision: revision,
      target: { kind: 'project-cover', subjectId: document.meta.id, slot: 'cover' },
    },
    ...(document.asset_cards ?? [])
      .filter((card) => card.type === 'character')
      .map((card) => ({
        label: card.name,
        sourceId: `asset-card:${card.id}`,
        sourceRevision: revision,
        target: { kind: 'character-avatar' as const, subjectId: card.id, slot: 'avatar' as const },
      })),
    ...scenes(document).map((scene) => ({
      label: scene.label,
      sourceId: scene.sourceId,
      sourceRevision: revision,
      target: { kind: 'scene-illustration' as const, subjectId: scene.id, slot: 'illustration' },
    })),
  ];

  const atlas = options?.atlas;
  if (atlas) {
    const atlasRevision = String(atlas.revision);
    for (const map of Object.values(atlas.maps ?? {}).sort((a, b) =>
      a.mapId < b.mapId ? -1 : a.mapId > b.mapId ? 1 : 0,
    )) {
      targets.push({
        label: map.title,
        sourceId: `atlas-map:${map.mapId}`,
        sourceRevision: atlasRevision,
        target: { kind: 'atlas-base-image', subjectId: map.mapId, slot: 'base' },
      });
    }
    for (const obj of Object.values(atlas.objects ?? {})
      .filter((o) => o.adoption === 'adopted' && o.kind !== 'annotation')
      .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0))) {
      targets.push({
        label: obj.title,
        sourceId: `atlas-object:${obj.objectId}`,
        sourceRevision: atlasRevision,
        target: { kind: 'atlas-landmark-visual', subjectId: obj.objectId, slot: 'landmark' },
      });
    }
  }

  return targets;
}

export function isValidStudioReturnTarget(
  document: ProjectDocument,
  returnTarget: StudioContextInput['returnTarget'],
  options?: StudioAtlasContextOptions,
): boolean {
  switch (returnTarget.kind) {
    case 'image_gen':
      return true;
    case 'asset-card':
      return Boolean(document.asset_cards?.some((card) => card.id === returnTarget.cardId));
    case 'scene':
      return scenes(document).some((scene) => scene.id === returnTarget.sceneId);
    case 'atlas-map':
      return Boolean(options?.atlas?.maps?.[returnTarget.mapId]);
    case 'atlas-object': {
      const obj = options?.atlas?.objects?.[returnTarget.objectId];
      if (!obj || obj.adoption !== 'adopted') return false;
      if (returnTarget.mapId && !options?.atlas?.maps?.[returnTarget.mapId]) return false;
      return true;
    }
  }
}

export function assertStudioUsageTarget(
  document: ProjectDocument,
  target: MediaUseTarget,
  options?: StudioAtlasContextOptions,
): void {
  const candidates = studioUsageTargets(document, options);
  const matches = candidates.filter((entry) => {
    if (entry.target.kind !== target.kind || entry.target.subjectId !== target.subjectId)
      return false;
    if (target.kind === 'atlas-landmark-visual') {
      return typeof target.slot === 'string' && target.slot.trim().length > 0;
    }
    return entry.target.slot === target.slot;
  });
  if (matches.length !== 1)
    throw new StudioError('not_found', 'current image usage target unavailable');
}
