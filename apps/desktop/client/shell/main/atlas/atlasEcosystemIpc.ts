/**
 * Dedicated Shell IPC registration for the Wave 8B Atlas Ecosystem read-only projection
 * & lightweight mutation endpoints:
 *   - `atlas-ecosystem:snapshot`
 *   - `atlas-ecosystem:bootstrap`
 *   - `atlas-ecosystem:continuity-issues`
 *   - `atlas-ecosystem:adopt-base-image`
 *
 * Kept separate from `registerAtlasWorkspaceIpc` so the strict `AtlasWorkspaceApi`
 * channel parity contract stays intact while every feature page (Writing / Overview /
 * Outline / Structure / Setting / WorldState / DeepInquiry / ImageStudio / Timeline)
 * can consume unified projections without opening a full Atlas editor session.
 */
import { createHash } from 'node:crypto';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  readTextOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import * as electron from 'electron';
import { app, type BrowserWindow } from 'electron';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { z } from 'zod';
import {
  assetCardsSchema,
  episodeOutlinesSchema,
  hasExplicitR18Tag,
  infoReleaseMapSchema,
  outlineV2Schema,
  promiseRegistrySchema,
  reduceSubject,
  relationshipGraphSchema,
  sceneGraphSchema,
  type AssetCard,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  applyStoryPatch,
  buildBootstrapAtlasCommand,
  buildEmptyAtlasWorkspace,
  buildWorkspaceLocationIndex,
  checkPhaseSpatialAlignment,
  classifyConnectionPassableStatus,
  cloneJson,
  computeSpatialContinuityIssuesPure,
  estimateConnectionTravel,
  extractAtlasBindingTargetId,
  isEntityVisibleInViewpoint,
  isId,
  makeAtlasCommand,
  ownValue,
  projectCharactersOnAtlas,
  readAtlasDocument,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
  resolveAtlasObjectIdFromRef,
  resolveObjectHierarchyChain,
  retainNormalizedAtlasImagePlacement,
  serializeAtlasDocument,
  syncSpatialFogWithPromisesAndInfoRelease,
  type AdoptAssetAsBaseImageResult,
  type AssetRef,
  type AtlasDelta,
  type AtlasFogBindingSummary,
  type AtlasProjectSnapshot,
  type AtlasProjectSnapshotOptions,
  type AtlasSnapshotConnectionSummary,
  type AtlasSnapshotDomainSummary,
  type AtlasSnapshotLocationBinding,
  type AtlasSnapshotMapSummary,
  type AtlasSnapshotNeighborSummary,
  type AtlasSnapshotUnmappedLocation,
  type AtlasTerritoryOverlay,
  type AtlasWorkspace,
  type AuthorityRef,
  type BaseImagePlacementV1,
  type BootstrapAtlasFromProjectOptions,
  type BootstrapAtlasFromProjectResult,
  type CharacterRelationEdgeInput,
  type CharacterWorldLocationInput,
  type Connection,
  type Entity,
  type Geometry2,
  type HistoryEntry,
  type MapFeature,
  type NamespacedExtension,
  type Point2,
  type SpatialContinuityIssue,
  type SpatialObject,
  type TerritoryControlStatus,
} from '@closure/shared-contracts/atlas';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { findVisualAssetBySha256 } from '@closure/storage-engine/db/visualRegistryRepository';
import { aggregateCustomWorldTablesByLocation } from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  collectAdultProjectEpisodeIds,
  listWorldPatches,
  listWorldSlices,
  listWorldSubjects,
  parseEpisodeIdFromSliceId,
} from '../db/worldStateRepository';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { hasPrivatePromptMetadata, wipeImagePrivateMetadata } from '@closure/media-research/fs/manuscriptExportVisuals';
import { registerSelfWrite } from '../fs/projectWatcher';
import {
  assertProjectRestoreAdmissionOpen,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { loadProjectVisualPathAuthorityMap } from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import { wipePngMetadataAndStealthSync } from '@closure/media-research/imageStudio/visualPixelCodec';
import {
  assertAtlasSessionRevisionCurrent,
  assertAtlasWriteGateOpen,
  getAtlasSessionRevisionEpoch,
} from '../ipc/gitRestoreCoordinator';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import {
  assertNotInternalProjectMetadataPath,
  assertWithinProject,
} from '@closure/shell-core/core/pathGuard';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import {
  isShowcaseSandboxTarget,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';
import { inspectLocationCardChangesForAtlas } from './locationLifecycle';
import {
  assertOrdinaryAtlasPath,
  ATLAS_IMAGE_LIMITS,
  decodeAtlasImageWithNativeImage,
  qualifyAtlasImage,
  readAtlasFileBytes,
  type AtlasDecodedImage,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';
import { readAtlasSyncConflictInbox } from '@closure/creative-domains/atlas/syncConflictInbox';

const projectPathSchema = z.string().min(1).max(32768);
const point2Schema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
const placementInputSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    frameId: z.string().min(1).max(256).optional(),
    floorId: z.string().min(1).max(256).optional(),
    origin: point2Schema,
    xAxis: point2Schema,
    yAxis: point2Schema,
  })
  .strict();
const snapshotRequestSchema = z
  .object({
    projectPath: projectPathSchema,
    asOfChapterOrdinal: z.number().int().nonnegative().optional(),
    viewpoint: z.string().min(1).max(256).optional(),
  })
  .strict();
const bootstrapRequestSchema = z
  .object({
    projectPath: projectPathSchema,
    mode: z.enum(['region', 'topology']),
    includeIds: z.array(z.string().min(1).max(256)).max(2048).optional(),
    title: z.string().min(1).max(200).optional(),
  })
  .strict();
const continuityRequestSchema = z.object({ projectPath: projectPathSchema }).strict();
const adoptBaseImageRequestSchema = z
  .object({
    projectPath: projectPathSchema,
    mapId: z.string().min(1).max(256),
    relativePath: z.string().min(1).max(4096),
    placement: z.unknown().optional(),
  })
  .strict();
const VALID_TERRITORY_STATUSES = new Set<TerritoryControlStatus>([
  'controlled',
  'contested',
  'besieged',
  'fallen',
  'ruins',
]);

// ── Shared Helpers ──

function readProjectDocSafe(projectPath: string): Record<string, unknown> {
  try {
    return readNativeChapterProjectDocumentWithSha(projectPath).doc;
  } catch {
    return {};
  }
}

function buildEpisodeOrderMap(doc: Record<string, unknown>): Record<string, number> {
  const map: Record<string, number> = {};
  const episodesRes = episodeOutlinesSchema.safeParse(doc.episode_outlines ?? []);
  if (episodesRes.success) {
    episodesRes.data.forEach((ep, idx) => {
      map[ep.id] = idx + 1;
    });
  }
  const novel = doc.novel;
  if (novel && typeof novel === 'object' && !Array.isArray(novel)) {
    const chapters = (novel as { chapters?: unknown }).chapters;
    if (Array.isArray(chapters)) {
      const sorted = [...chapters]
        .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
        .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0));
      sorted.forEach((ch, idx) => {
        const ordinal = idx + 1;
        if (typeof ch.id === 'string' && ch.id) {
          map[ch.id] = ordinal;
        }
        if (Array.isArray(ch.episodeRefs)) {
          for (const epId of ch.episodeRefs) {
            if (typeof epId === 'string' && epId) {
              map[epId] = ordinal;
            }
          }
        }
      });
    }
  }
  return map;
}

/**
 * Folds non-undone `story_change` history entries into a read-only clone of `workspace`,
 * optionally truncated to `asOfChapterOrdinal` based on `eventRef.payload.episodeId`.
 */
function foldActiveStoryPatches(
  workspace: AtlasWorkspace,
  episodeOrderMap: Readonly<Record<string, number>>,
  asOfChapterOrdinal?: number,
  adultEpisodeIds?: ReadonlySet<string>,
): AtlasWorkspace {
  const projected = cloneJson(workspace);
  const entries = new Map<string, HistoryEntry>();
  const roots = new Map<string, string>();
  const active = new Map<string, HistoryEntry>();

  for (const entry of workspace.history) {
    entries.set(entry.operationId, entry);
    const ref = entry.undoOf ?? entry.redoOf;
    const root = ref ? (roots.get(ref) ?? ref) : entry.operationId;
    roots.set(entry.operationId, root);
    if (entry.undoOf) active.delete(root);
    else if (entry.redoOf) {
      const original = entries.get(root);
      if (original?.storyPatches) active.set(original.operationId, original);
    } else if (entry.storyPatches?.length) active.set(entry.operationId, entry);
  }

  for (const entry of active.values()) {
    const payload = entry.eventRef?.payload;
    const episodeId =
      payload &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      typeof payload.episodeId === 'string'
        ? payload.episodeId
        : undefined;
    if (episodeId && adultEpisodeIds?.has(episodeId)) continue;
    if (
      asOfChapterOrdinal !== undefined &&
      episodeId &&
      Object.hasOwn(episodeOrderMap, episodeId)
    ) {
      if (episodeOrderMap[episodeId]! > asOfChapterOrdinal) continue;
    }
    for (const patch of entry.storyPatches ?? []) {
      const target = ownValue<Entity>(projected[patch.collection], patch.id);
      if (!target) continue;
      const after = applyStoryPatch(target, patch);
      if (after) Object.assign(projected[patch.collection], { [patch.id]: after });
    }
  }
  return projected;
}

function geometryAnchor(geometry: Geometry2 | undefined): Point2 | undefined {
  if (!geometry) return undefined;
  if (geometry.type === 'point') return geometry.point;
  if (geometry.type === 'polyline' && geometry.points.length > 0) {
    return geometry.points[Math.floor(geometry.points.length / 2)];
  }
  if (geometry.type === 'polygon' && geometry.exterior.length > 0) {
    let sumX = 0;
    let sumY = 0;
    for (const p of geometry.exterior) {
      sumX += p.x;
      sumY += p.y;
    }
    return { x: sumX / geometry.exterior.length, y: sumY / geometry.exterior.length };
  }
  if (geometry.type === 'terrain') {
    return {
      x: geometry.origin.x + (geometry.width * geometry.cellSize) / 2,
      y: geometry.origin.y + (geometry.height * geometry.cellSize) / 2,
    };
  }
  return undefined;
}

function formatQuantityLabel(q: { value: number; unit: string } | undefined): string | undefined {
  if (!q || !Number.isFinite(q.value)) return undefined;
  return `${q.value}${q.unit}`;
}

function inferSpatialObjectKindFromCard(
  card: Extract<AssetCard, { type: 'location' }>,
): SpatialObject['kind'] {
  const typeText = `${card.basics?.type ?? ''} ${card.name}`.toLowerCase();
  if (/域|洲|境|省|国|帝国|王国|大陆|region|continent|kingdom/i.test(typeText)) return 'region';
  if (/城|镇|村|寨|都|港|聚落|营|city|town|village|settlement|port/i.test(typeText))
    return 'settlement';
  if (/殿|楼|阁|塔|宫|府|宅|院|寺|观|堡|祠|building|tower|palace|hall|mansion/i.test(typeText))
    return 'building';
  if (/室|厅|房|堂|窟|牢|舱|room|chamber/i.test(typeText)) return 'room';
  if (/河|江|溪|river/i.test(typeText)) return 'river';
  if (/湖|海|潭|池|沼|water|lake|sea/i.test(typeText)) return 'water';
  if (/路|道|街|巷|桥|road|street|bridge/i.test(typeText)) return 'road';
  return 'landmark';
}

function makeUniqueAtlasId(prefix: string, seed: string, used: Set<string>): string {
  const cleaned = seed
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  const base =
    cleaned && isId(cleaned) && !used.has(cleaned) ? cleaned : `${prefix}-${cleaned || 'node'}`;
  let candidate = isId(base)
    ? base
    : `${prefix}-${createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
  let suffix = 2;
  while (used.has(candidate) || !isId(candidate)) {
    candidate = `${prefix}-${createHash('sha256').update(`${seed}:${suffix}`).digest('hex').slice(0, 12)}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function extractLocationRefFromState(state: Record<string, unknown>): string | undefined {
  for (const key of ['location', 'currentLocation', 'position', 'place', 'at']) {
    const val = state[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function readLocationAliases(rawCards: readonly unknown[], cardId: string): string[] {
  for (const raw of rawCards) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.id !== cardId) continue;
    const basics =
      rec.basics && typeof rec.basics === 'object' && !Array.isArray(rec.basics)
        ? (rec.basics as { aliases?: unknown })
        : undefined;
    const list = [
      ...(Array.isArray(basics?.aliases) ? basics.aliases : []),
      ...(Array.isArray(rec.aliases) ? rec.aliases : []),
    ];
    return list.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
  }
  return [];
}

function resolveRegistryProjectIdSafe(projectPath: string): string | undefined {
  try {
    return getProject(path.resolve(projectPath))?.projectId;
  } catch {
    return undefined;
  }
}

function resolveExpectedAtlasProjectId(
  root: string,
  doc?: Record<string, unknown>,
): string | undefined {
  const registryProjectId = resolveRegistryProjectIdSafe(root);
  if (registryProjectId) return registryProjectId;
  const identity = resolveProjectWorkIdentity(root);
  if (identity.ok) return identity.identity.registryId;
  const meta = doc?.meta;
  const rawId =
    meta && typeof meta === 'object' ? (meta as { project_id?: unknown }).project_id : undefined;
  return typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined;
}

const ATLAS_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const hasAdultAtlasText = (text?: string): boolean =>
  Boolean(text && stripRestrictedTextBlocks(text, ATLAS_ADULT_PRUNE) !== text);
const matchesAdultAtlasId = (id: string | undefined, adultIds: ReadonlySet<string>): boolean => {
  if (!id || adultIds.size === 0) return false;
  if (adultIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultIds.has(id.slice(colon + 1));
};
const resolveAtlasEcosystemAllowAdult = (root: string, projectId?: string): boolean =>
  !isShowcaseSandboxTarget({ projectId, projectDir: root }) &&
  resolveProjectEffectiveRatingTrack(root).allowAdult;

function isAdultAtlasCardRecord(rec: Record<string, unknown>): boolean {
  if (isRestrictedJsonRecord(rec, ATLAS_ADULT_PRUNE)) return true;
  const tags = Array.isArray(rec.tags)
    ? rec.tags.filter((t): t is string => typeof t === 'string')
    : [];
  if (hasExplicitR18Tag(tags)) return true;
  if (typeof rec.name === 'string' && hasAdultAtlasText(rec.name)) return true;
  const legacy = Array.isArray(rec.legacyFields) ? rec.legacyFields : [];
  return legacy.some((f) => {
    if (!f || typeof f !== 'object') return false;
    const lf = f as { path?: unknown; value?: unknown };
    const p = typeof lf.path === 'string' ? lf.path.toLowerCase() : '';
    return (
      ((p.endsWith('ratingscope') || p.endsWith('rating_scope')) && lf.value === 'adult_only') ||
      ((p.endsWith('adult_only') || p.endsWith('adultonly')) && lf.value === true) ||
      ((p.endsWith('distributionmode') || p.endsWith('distribution_mode')) &&
        lf.value === 'internal_unlocked')
    );
  });
}

function partitionCardsForAtlasTrack(
  rawCards: readonly unknown[],
  parsedCards: readonly AssetCard[],
  allowAdult: boolean,
): {
  adultCardIds: Set<string>;
  cards: AssetCard[];
  rawCards: unknown[];
} {
  if (allowAdult)
    return { adultCardIds: new Set(), cards: [...parsedCards], rawCards: [...rawCards] };
  const adultCardIds = new Set<string>();
  const rawById = new Map<string, Record<string, unknown>>();
  for (const item of rawCards) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (id) rawById.set(id, rec);
    if (id && isAdultAtlasCardRecord(rec)) adultCardIds.add(id);
  }
  for (const c of parsedCards) {
    if (
      isAdultAtlasCardRecord(c as unknown as Record<string, unknown>) ||
      (rawById.has(c.id) && isAdultAtlasCardRecord(rawById.get(c.id)!))
    ) {
      adultCardIds.add(c.id);
    }
  }
  const safeCards = parsedCards
    .filter((c) => !adultCardIds.has(c.id))
    .map((c) => pruneRestrictedJsonValue(c, ATLAS_ADULT_PRUNE));
  const safeRaw = rawCards
    .filter((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      return !(id && adultCardIds.has(id)) && !isAdultAtlasCardRecord(rec);
    })
    .map((item) => pruneRestrictedJsonValue(item, ATLAS_ADULT_PRUNE));
  return { adultCardIds, cards: safeCards, rawCards: safeRaw };
}

function sanitizeWorkspaceForAllAges(
  ws: AtlasWorkspace,
  adultCardIds: ReadonlySet<string>,
): {
  workspace: AtlasWorkspace;
  adultObjectIds: Set<string>;
} {
  const adultObjectIds = new Set<string>();
  for (const binding of Object.values(ws.bindings)) {
    const tid = extractAtlasBindingTargetId(binding);
    if (tid && matchesAdultAtlasId(tid, adultCardIds)) adultObjectIds.add(binding.objectId);
  }
  for (const obj of Object.values(ws.objects)) {
    if (
      (obj.locationId && matchesAdultAtlasId(obj.locationId, adultCardIds)) ||
      isRestrictedJsonRecord(obj as unknown as Record<string, unknown>, ATLAS_ADULT_PRUNE) ||
      hasAdultAtlasText(obj.title)
    ) {
      adultObjectIds.add(obj.objectId);
    }
  }
  const objects: Record<string, SpatialObject> = {};
  for (const [id, obj] of Object.entries(ws.objects)) {
    if (adultObjectIds.has(id)) continue;
    const cleaned = pruneRestrictedJsonValue(cloneJson(obj), ATLAS_ADULT_PRUNE);
    if (cleaned.parentObjectId && adultObjectIds.has(cleaned.parentObjectId))
      delete cleaned.parentObjectId;
    objects[id] = cleaned;
  }
  const connections: Record<string, Connection> = {};
  for (const [id, conn] of Object.entries(ws.connections)) {
    if (
      adultObjectIds.has(conn.from.objectId) ||
      (conn.destination.kind === 'object' && adultObjectIds.has(conn.destination.objectId))
    )
      continue;
    if (isRestrictedJsonRecord(conn as unknown as Record<string, unknown>, ATLAS_ADULT_PRUNE))
      continue;
    connections[id] = pruneRestrictedJsonValue(cloneJson(conn), ATLAS_ADULT_PRUNE);
  }
  const features: AtlasWorkspace['features'] = {};
  for (const [id, feat] of Object.entries(ws.features)) {
    if (feat.objectId && adultObjectIds.has(feat.objectId)) continue;
    features[id] = pruneRestrictedJsonValue(cloneJson(feat), ATLAS_ADULT_PRUNE);
  }
  const bindings: AtlasWorkspace['bindings'] = {};
  for (const [id, binding] of Object.entries(ws.bindings)) {
    if (adultObjectIds.has(binding.objectId)) continue;
    bindings[id] = pruneRestrictedJsonValue(cloneJson(binding), ATLAS_ADULT_PRUNE);
  }
  return { workspace: { ...ws, objects, connections, features, bindings }, adultObjectIds };
}

// ── 1. Read-Only Ecosystem Snapshot Projection ──

export async function readAtlasProjectSnapshot(
  projectPath: string,
  opts?: AtlasProjectSnapshotOptions,
): Promise<AtlasProjectSnapshot> {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);

  const doc = readProjectDocSafe(root);
  const registryProjectId = resolveRegistryProjectIdSafe(root);
  const identity = resolveProjectWorkIdentity(root);
  const workId = identity.ok ? identity.identity.workId : undefined;
  const resolvedProjectId = registryProjectId ?? resolveExpectedAtlasProjectId(root, doc);
  const allowAdult = resolveAtlasEcosystemAllowAdult(root, resolvedProjectId);
  const adultEpisodeIds = allowAdult ? new Set<string>() : collectAdultProjectEpisodeIds(root);

  const rawCardsAll = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
  const parsedCards = assetCardsSchema.safeParse(rawCardsAll);
  const { adultCardIds, cards, rawCards } = partitionCardsForAtlasTrack(
    rawCardsAll,
    parsedCards.success ? parsedCards.data : [],
    allowAdult,
  );

  const locationCards = cards.filter(
    (c): c is Extract<AssetCard, { type: 'location' }> =>
      c.type === 'location' && c.status !== 'deprecated',
  );
  const characterCards = cards.filter(
    (c): c is Extract<AssetCard, { type: 'character' }> =>
      c.type === 'character' && c.status !== 'deprecated',
  );
  const orgCards = cards.filter(
    (c): c is Extract<AssetCard, { type: 'organization' }> =>
      c.type === 'organization' && c.status !== 'deprecated',
  );
  const locationCardLookups = locationCards.map((c) => ({
    id: c.id,
    name: c.name,
    aliases: readLocationAliases(rawCards, c.id),
    progressionTier: c.progressionTier,
  }));

  const outlineParsed = outlineV2Schema.safeParse(doc.outline_v2 ?? doc.outline);
  const rawPhases = outlineParsed.success ? outlineParsed.data.phases : [];
  const phases = allowAdult ? rawPhases : pruneRestrictedJsonValue(rawPhases, ATLAS_ADULT_PRUNE);
  const episodesParsed = episodeOutlinesSchema.safeParse(doc.episode_outlines ?? []);
  const rawEpisodes = episodesParsed.success ? episodesParsed.data : [];
  const episodes = allowAdult
    ? rawEpisodes
    : pruneRestrictedJsonValue(
        rawEpisodes.filter(
          (ep) =>
            !adultEpisodeIds.has(ep.id) &&
            !isRestrictedJsonRecord(ep as unknown as Record<string, unknown>, ATLAS_ADULT_PRUNE) &&
            !hasAdultAtlasText(ep.title),
        ),
        ATLAS_ADULT_PRUNE,
      );
  const promiseParsed = promiseRegistrySchema.safeParse(doc.promise_registry);
  const promiseRegistry = promiseParsed.success
    ? allowAdult
      ? promiseParsed.data
      : pruneRestrictedJsonValue(promiseParsed.data, ATLAS_ADULT_PRUNE)
    : undefined;
  const infoReleaseParsed = infoReleaseMapSchema.safeParse(doc.info_release_map);
  const infoReleaseMap = infoReleaseParsed.success
    ? allowAdult
      ? infoReleaseParsed.data
      : pruneRestrictedJsonValue(infoReleaseParsed.data, ATLAS_ADULT_PRUNE)
    : undefined;
  const relGraphParsed = relationshipGraphSchema.safeParse(doc.relationship_graph);
  const relGraph = relGraphParsed.success
    ? allowAdult
      ? relGraphParsed.data
      : pruneRestrictedJsonValue(relGraphParsed.data, ATLAS_ADULT_PRUNE)
    : undefined;
  const sceneGraphParsed = sceneGraphSchema.safeParse(doc.scene_graph);
  const sceneGraph = sceneGraphParsed.success
    ? allowAdult
      ? sceneGraphParsed.data
      : {
          ...sceneGraphParsed.data,
          nodes: pruneRestrictedJsonValue(
            sceneGraphParsed.data.nodes.filter(
              (n) =>
                !(n.episodeId && adultEpisodeIds.has(n.episodeId)) &&
                !isRestrictedJsonRecord(
                  n as unknown as Record<string, unknown>,
                  ATLAS_ADULT_PRUNE,
                ) &&
                !hasAdultAtlasText(n.title) &&
                !(n.location_refs ?? []).some((ref) => matchesAdultAtlasId(ref, adultCardIds)),
            ),
            ATLAS_ADULT_PRUNE,
          ),
        }
    : undefined;

  const episodeOrderMap = buildEpisodeOrderMap(doc);
  const syncInboxCount = readAtlasSyncConflictInbox(root).openCount;

  const atlasRaw = await readTextOrNullAsync(atlasPath);
  if (atlasRaw === null) {
    const unmappedLocations: AtlasSnapshotUnmappedLocation[] = locationCards.map((card) => ({
      locationId: card.id,
      name: card.name,
      ...(card.basics?.region ? { region: card.basics.region } : {}),
      ...(card.basics?.type ? { locationType: card.basics.type } : {}),
      ...(card.progressionTier?.levelRange ? { levelRange: card.progressionTier.levelRange } : {}),
      ...(card.progressionTier?.ceilingLimit
        ? { ceilingLimit: card.progressionTier.ceilingLimit }
        : {}),
    }));
    const phaseAlignments = checkPhaseSpatialAlignment({
      phases,
      locationCards: locationCardLookups,
      episodes,
    }).issues;
    const emptySnapshot: AtlasProjectSnapshot = {
      hasAtlas: false,
      revision: 0,
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      ...(opts?.asOfChapterOrdinal !== undefined
        ? { asOfChapterOrdinal: opts.asOfChapterOrdinal }
        : {}),
      ...(opts?.viewpoint ? { viewpoint: opts.viewpoint } : {}),
      domains: [],
      maps: [],
      locationBindings: [],
      unmappedLocations,
      characterPlacements: [],
      collisionAlerts: [],
      territoryOverlays: [],
      fogBindings: [],
      customTableLocationMetrics: [],
      syncInboxCount,
      connections: [],
      phaseAlignments,
    };
    return allowAdult ? emptySnapshot : pruneRestrictedJsonValue(emptySnapshot, ATLAS_ADULT_PRUNE);
  }

  const parsedDoc = readAtlasDocument(atlasRaw, resolvedProjectId);
  if (parsedDoc.status !== 'ok') {
    throw new Error(`atlas-ecosystem:corrupt-workspace:${parsedDoc.status}`);
  }

  const foldedWorkspace = foldActiveStoryPatches(
    parsedDoc.workspace,
    episodeOrderMap,
    opts?.asOfChapterOrdinal,
    allowAdult ? undefined : adultEpisodeIds,
  );
  const { workspace: projectedWorkspace, adultObjectIds } = allowAdult
    ? { workspace: foldedWorkspace, adultObjectIds: new Set<string>() }
    : sanitizeWorkspaceForAllAges(foldedWorkspace, adultCardIds);
  const index = buildWorkspaceLocationIndex(projectedWorkspace, locationCardLookups);
  const fogSync = syncSpatialFogWithPromisesAndInfoRelease({
    workspace: projectedWorkspace,
    promiseRegistry,
    infoReleaseMap,
    asOfChapterOrdinal: opts?.asOfChapterOrdinal,
    episodeOrderMap,
  });
  const fogByObjectId = new Map(
    fogSync.fogBindings.filter((b) => b.targetCollection === 'objects').map((b) => [b.targetId, b]),
  );
  const fogByConnectionId = new Map(
    fogSync.fogBindings
      .filter((b) => b.targetCollection === 'connections')
      .map((b) => [b.targetId, b]),
  );

  const resolveEffectiveFogExtensions = (
    rawExtensions: readonly NamespacedExtension[] | undefined,
    fogSummary: AtlasFogBindingSummary | undefined,
  ): readonly NamespacedExtension[] | undefined => {
    if (!fogSummary) return rawExtensions;
    const rawFog = readSpatialFogExtension(rawExtensions);
    if (!rawFog && fogSummary.isRevealedToReader && !fogSummary.readerUnlockedAtEpisodeId)
      return rawExtensions;
    const mergedPayload = {
      defaultVisibility: rawFog?.defaultVisibility ?? fogSummary.defaultVisibility,
      ...(fogSummary.discoveredByCharacterIds.length > 0
        ? { discoveredByCharacterIds: fogSummary.discoveredByCharacterIds }
        : {}),
      ...((rawFog?.readerUnlockedAtEpisodeId ?? fogSummary.readerUnlockedAtEpisodeId)
        ? {
            readerUnlockedAtEpisodeId:
              rawFog?.readerUnlockedAtEpisodeId ?? fogSummary.readerUnlockedAtEpisodeId,
          }
        : {}),
      ...((rawFog?.surfaceFacadeTitle ?? fogSummary.surfaceFacadeTitle)
        ? { surfaceFacadeTitle: rawFog?.surfaceFacadeTitle ?? fogSummary.surfaceFacadeTitle }
        : {}),
      ...((rawFog?.surfaceFacadeNote ?? fogSummary.surfaceFacadeNote)
        ? { surfaceFacadeNote: rawFog?.surfaceFacadeNote ?? fogSummary.surfaceFacadeNote }
        : {}),
      ...((rawFog?.linkedPromiseId ?? fogSummary.linkedPromiseId)
        ? { linkedPromiseId: rawFog?.linkedPromiseId ?? fogSummary.linkedPromiseId }
        : {}),
      ...((rawFog?.linkedInfoReleaseEntryId ?? fogSummary.linkedInfoReleaseEntryId)
        ? {
            linkedInfoReleaseEntryId:
              rawFog?.linkedInfoReleaseEntryId ?? fogSummary.linkedInfoReleaseEntryId,
          }
        : {}),
    };
    return [
      ...(rawExtensions ?? []).filter(
        (e) => !(e.namespace === 'closure:spatial-fog' && e.schemaVersion === 1),
      ),
      {
        namespace: 'closure:spatial-fog' as const,
        schemaVersion: 1 as const,
        payload: mergedPayload,
      },
    ];
  };

  const viewpoint = opts?.viewpoint ?? 'author';
  const isAuthorView = viewpoint === 'author';
  const visibleObjectIds = new Set<string>();
  const maskedObjectIds = new Set<string>();
  const maskedTitleByObjectId = new Map<string, string>();
  for (const obj of Object.values(projectedWorkspace.objects)) {
    const vis = isEntityVisibleInViewpoint(
      resolveEffectiveFogExtensions(obj.extensions, fogByObjectId.get(obj.objectId)),
      viewpoint,
      { asOfChapterOrdinal: opts?.asOfChapterOrdinal, episodeOrderMap },
    );
    if (!vis.visible) continue;
    visibleObjectIds.add(obj.objectId);
    if (!isAuthorView && vis.masked) {
      maskedObjectIds.add(obj.objectId);
      if (vis.displayTitle) maskedTitleByObjectId.set(obj.objectId, vis.displayTitle);
    }
  }

  const visibleConnections: Connection[] = [];
  const visibleConnectionIds = new Set<string>();
  const maskedConnectionIds = new Set<string>();
  const maskedTitleByConnectionId = new Map<string, string>();
  for (const conn of Object.values(projectedWorkspace.connections)) {
    if (!visibleObjectIds.has(conn.from.objectId)) continue;
    if (conn.destination.kind === 'object' && !visibleObjectIds.has(conn.destination.objectId))
      continue;
    const vis = isEntityVisibleInViewpoint(
      resolveEffectiveFogExtensions(conn.extensions, fogByConnectionId.get(conn.connectionId)),
      viewpoint,
      { asOfChapterOrdinal: opts?.asOfChapterOrdinal, episodeOrderMap },
    );
    if (!vis.visible) continue;
    visibleConnections.push(conn);
    visibleConnectionIds.add(conn.connectionId);
    if (!isAuthorView && vis.masked) {
      maskedConnectionIds.add(conn.connectionId);
      if (vis.displayTitle) maskedTitleByConnectionId.set(conn.connectionId, vis.displayTitle);
    }
  }

  // Construct view-restricted workspace BEFORE downstream projections (hierarchy, characters,
  // 1-hop collisions, custom table metrics, phase alignments) so non-author viewpoints never
  // see hidden nodes, secret passages, hidden ancestors, or unmasked titles/properties.
  const viewWorkspace: AtlasWorkspace = isAuthorView
    ? projectedWorkspace
    : (() => {
        const filteredObjects: Record<string, SpatialObject> = {};
        for (const obj of Object.values(projectedWorkspace.objects)) {
          if (!visibleObjectIds.has(obj.objectId)) continue;
          const isMasked = maskedObjectIds.has(obj.objectId);
          const displayTitle = maskedTitleByObjectId.get(obj.objectId) ?? obj.title;
          let visibleParentId = obj.parentObjectId;
          const seenParents = new Set<string>([obj.objectId]);
          while (
            visibleParentId &&
            !visibleObjectIds.has(visibleParentId) &&
            !seenParents.has(visibleParentId)
          ) {
            seenParents.add(visibleParentId);
            visibleParentId = ownValue(projectedWorkspace.objects, visibleParentId)?.parentObjectId;
          }
          if (visibleParentId && !visibleObjectIds.has(visibleParentId)) {
            visibleParentId = undefined;
          }
          const cloned = cloneJson(obj);
          cloned.title = displayTitle;
          if (visibleParentId) {
            cloned.parentObjectId = visibleParentId;
          } else {
            delete cloned.parentObjectId;
          }
          if (isMasked) {
            delete cloned.properties;
            if (cloned.extensions) {
              cloned.extensions = cloned.extensions.filter(
                (ext) => ext.namespace !== 'closure:narrative-spatial',
              );
            }
          }
          filteredObjects[obj.objectId] = cloned;
        }
        const filteredConnections: Record<string, Connection> = {};
        for (const conn of visibleConnections) {
          filteredConnections[conn.connectionId] = cloneJson(conn);
        }
        const filteredFeatures: AtlasWorkspace['features'] = {};
        for (const [fId, feat] of Object.entries(projectedWorkspace.features)) {
          if (feat.objectId && !visibleObjectIds.has(feat.objectId)) continue;
          const clonedFeat = cloneJson(feat);
          if (clonedFeat.objectId && maskedTitleByObjectId.has(clonedFeat.objectId)) {
            clonedFeat.presentation = {
              ...clonedFeat.presentation,
              label: maskedTitleByObjectId.get(clonedFeat.objectId),
            };
          }
          filteredFeatures[fId] = clonedFeat;
        }
        const filteredBindings: AtlasWorkspace['bindings'] = {};
        for (const [bId, binding] of Object.entries(projectedWorkspace.bindings)) {
          if (!visibleObjectIds.has(binding.objectId)) continue;
          filteredBindings[bId] = cloneJson(binding);
        }
        return {
          ...projectedWorkspace,
          objects: filteredObjects,
          connections: filteredConnections,
          features: filteredFeatures,
          bindings: filteredBindings,
        };
      })();

  const visibleLocationCardLookups = isAuthorView
    ? locationCardLookups
    : locationCardLookups
        .filter((card) => {
          const boundObjId =
            index.locationIdToObjectId.get(card.id) ??
            (index.byObjectId.has(card.id) ? card.id : undefined);
          return !boundObjId || visibleObjectIds.has(boundObjId);
        })
        .map((card) => {
          const boundObjId =
            index.locationIdToObjectId.get(card.id) ??
            (index.byObjectId.has(card.id) ? card.id : undefined);
          if (boundObjId && maskedObjectIds.has(boundObjId)) {
            return {
              id: card.id,
              name: maskedTitleByObjectId.get(boundObjId) ?? card.name,
              aliases: [] as string[],
            };
          }
          return card;
        });

  const hiddenOrMaskedLocationIds = new Set<string>();
  const hiddenOrMaskedRawKeys = new Set<string>();
  if (!isAuthorView) {
    for (const obj of Object.values(projectedWorkspace.objects)) {
      if (visibleObjectIds.has(obj.objectId) && !maskedObjectIds.has(obj.objectId)) continue;
      hiddenOrMaskedRawKeys.add(obj.objectId.trim().toLowerCase());
      if (obj.title.trim()) hiddenOrMaskedRawKeys.add(obj.title.trim().toLowerCase());
      const locId = index.objectIdToLocationId.get(obj.objectId);
      if (locId) {
        hiddenOrMaskedLocationIds.add(locId);
        hiddenOrMaskedRawKeys.add(locId.trim().toLowerCase());
      }
    }
    for (const card of locationCardLookups) {
      if (!hiddenOrMaskedLocationIds.has(card.id)) continue;
      if (card.name.trim()) hiddenOrMaskedRawKeys.add(card.name.trim().toLowerCase());
      for (const alias of card.aliases) {
        if (alias.trim()) hiddenOrMaskedRawKeys.add(alias.trim().toLowerCase());
      }
    }
  }

  // Feature position map
  const positionByObjectId = new Map<string, Point2>();
  for (const obj of Object.values(projectedWorkspace.objects)) {
    const pt = geometryAnchor(obj.geometry);
    if (pt) positionByObjectId.set(obj.objectId, pt);
  }
  for (const feature of Object.values(projectedWorkspace.features)) {
    if (!feature.objectId || positionByObjectId.has(feature.objectId)) continue;
    const pt = feature.presentation.position ?? geometryAnchor(feature.presentation.geometry);
    if (pt) positionByObjectId.set(feature.objectId, pt);
  }

  // Scene refs from SceneGraph (supplements explicit Atlas scene bindings)
  const sceneIdsByObjectId = new Map<string, Set<string>>();
  for (const [objId, sceneList] of index.objectIdToSceneIds.entries()) {
    sceneIdsByObjectId.set(objId, new Set(sceneList));
  }
  for (const node of sceneGraph?.nodes ?? []) {
    const refs = [...(node.location_refs ?? []), ...(node.assetRefs ?? [])];
    for (const ref of refs) {
      const objId =
        index.locationIdToObjectId.get(ref) ?? (index.byObjectId.has(ref) ? ref : undefined);
      if (!objId) continue;
      const set = sceneIdsByObjectId.get(objId) ?? new Set<string>();
      set.add(node.id);
      sceneIdsByObjectId.set(objId, set);
    }
  }

  // Domains & maps summaries
  const domains: AtlasSnapshotDomainSummary[] = Object.values(projectedWorkspace.domains).map(
    (d) => ({
      domainId: d.domainId,
      title: d.title,
      geometryKind: d.geometryKind,
      mapIds: Object.values(projectedWorkspace.maps)
        .filter((m) => m.domainId === d.domainId)
        .map((m) => m.mapId),
    }),
  );

  const maps: AtlasSnapshotMapSummary[] = Object.values(projectedWorkspace.maps).map((m) => {
    const mapObjectIds = new Set<string>();
    for (const objId of visibleObjectIds) {
      if (index.objectIdToMapId.get(objId) === m.mapId) mapObjectIds.add(objId);
    }
    const mapConnCount = visibleConnections.filter(
      (c) =>
        mapObjectIds.has(c.from.objectId) ||
        (c.destination.kind === 'object' && mapObjectIds.has(c.destination.objectId)),
    ).length;
    return {
      mapId: m.mapId,
      title: m.title,
      domainId: m.domainId,
      viewKind: m.viewKind,
      hasBaseImage: Boolean(m.baseImageRef),
      ...(m.baseImageRef ? { baseImageAssetId: m.baseImageRef } : {}),
      objectCount: mapObjectIds.size,
      connectionCount: mapConnCount,
    };
  });

  // Neighbor adjacency list
  const neighborsByObjectId = new Map<string, AtlasSnapshotNeighborSummary[]>();
  const connectionSummaries: AtlasSnapshotConnectionSummary[] = [];
  for (const conn of visibleConnections) {
    const status = classifyConnectionPassableStatus(conn);
    const est = estimateConnectionTravel(conn);
    const distLabel = formatQuantityLabel(conn.distance);
    const durLabel =
      formatQuantityLabel(conn.duration) ??
      (est.source !== 'hops_only' ? est.humanLabel : undefined);
    connectionSummaries.push({
      connectionId: conn.connectionId,
      fromObjectId: conn.from.objectId,
      ...(conn.destination.kind === 'object' ? { toObjectId: conn.destination.objectId } : {}),
      passageKind: conn.passageKind,
      direction: conn.direction,
      passableStatus: status,
      ...(distLabel ? { distanceLabel: distLabel } : {}),
      ...(durLabel ? { durationLabel: durLabel } : {}),
    });

    if (conn.destination.kind !== 'object') continue;
    const fromId = conn.from.objectId;
    const toId = conn.destination.objectId;
    const pushNeighbor = (ownerId: string, peerId: string) => {
      const peerObj = index.byObjectId.get(peerId);
      if (!peerObj) return;
      const list = neighborsByObjectId.get(ownerId) ?? [];
      list.push({
        connectionId: conn.connectionId,
        objectId: peerId,
        ...(index.objectIdToLocationId.get(peerId)
          ? { locationId: index.objectIdToLocationId.get(peerId) }
          : {}),
        title: maskedTitleByObjectId.get(peerId) ?? peerObj.title,
        passageKind: conn.passageKind,
        direction: conn.direction,
        passableStatus: status,
        ...(distLabel ? { distanceLabel: distLabel } : {}),
        ...(durLabel ? { durationLabel: durLabel } : {}),
        ...(positionByObjectId.get(peerId) ? { position: positionByObjectId.get(peerId) } : {}),
      });
      neighborsByObjectId.set(ownerId, list);
    };
    pushNeighbor(fromId, toId);
    if (conn.direction === 'bidirectional') {
      pushNeighbor(toId, fromId);
    }
  }

  // Location bindings & territory overlays
  const orgNameById = new Map(orgCards.map((o) => [o.id, o.name]));
  const locationBindings: AtlasSnapshotLocationBinding[] = [];
  const territoryOverlays: AtlasTerritoryOverlay[] = [];

  for (const obj of Object.values(projectedWorkspace.objects)) {
    if (!visibleObjectIds.has(obj.objectId)) continue;
    const isMasked = !isAuthorView && maskedObjectIds.has(obj.objectId);
    const viewObj = ownValue(viewWorkspace.objects, obj.objectId);
    const locId = index.objectIdToLocationId.get(obj.objectId);
    const mapId = index.objectIdToMapId.get(obj.objectId);
    const mapTitle = mapId ? ownValue(projectedWorkspace.maps, mapId)?.title : undefined;
    const { hierarchyPath } = resolveObjectHierarchyChain(viewWorkspace, obj.objectId);
    const visibleParentObjectId = viewObj?.parentObjectId;
    const narrativeExt = isMasked ? undefined : readNarrativeSpatialExtension(obj.extensions);
    const fogSummary = fogByObjectId.get(obj.objectId);
    const rawFog = readSpatialFogExtension(obj.extensions);
    const props = isMasked ? {} : (obj.properties ?? {});
    const storyState =
      !isMasked && typeof props.storyState === 'string' ? props.storyState : undefined;
    const propFactionId = isMasked
      ? undefined
      : typeof props.controllingFactionId === 'string'
        ? props.controllingFactionId
        : props.controllingFactionId === null
          ? null
          : undefined;
    const controllingFactionId = isMasked
      ? undefined
      : propFactionId !== undefined
        ? propFactionId
        : narrativeExt?.controllingFactionId;
    const rawControlStatus = isMasked
      ? undefined
      : typeof props.controlStatus === 'string'
        ? props.controlStatus
        : narrativeExt?.controlStatus;
    const controlStatus =
      !isMasked &&
      rawControlStatus &&
      VALID_TERRITORY_STATUSES.has(rawControlStatus as TerritoryControlStatus)
        ? (rawControlStatus as TerritoryControlStatus)
        : undefined;
    const damageSummary = isMasked
      ? undefined
      : (narrativeExt?.damageSummary ??
        (typeof props.sealReason === 'string' ? props.sealReason : undefined));
    const neighbors = neighborsByObjectId.get(obj.objectId) ?? [];
    const sceneIds = [...(sceneIdsByObjectId.get(obj.objectId) ?? [])];
    const displayTitle = maskedTitleByObjectId.get(obj.objectId) ?? obj.title;
    const linkedPromiseId = isMasked
      ? undefined
      : (fogSummary?.linkedPromiseId ?? rawFog?.linkedPromiseId);

    locationBindings.push({
      objectId: obj.objectId,
      ...(locId ? { locationId: locId } : {}),
      title: displayTitle,
      kind: obj.kind,
      domainId: obj.domainId,
      ...(mapId ? { mapId } : {}),
      ...(mapTitle ? { mapTitle } : {}),
      ...(obj.floorId ? { floorId: obj.floorId } : {}),
      ...(visibleParentObjectId ? { parentObjectId: visibleParentObjectId } : {}),
      hierarchyPath,
      ...(positionByObjectId.get(obj.objectId)
        ? { position: positionByObjectId.get(obj.objectId) }
        : {}),
      ...(storyState ? { storyState } : {}),
      ...(damageSummary ? { damageSummary } : {}),
      ...(typeof controllingFactionId === 'string' ? { controllingFactionId } : {}),
      ...(controlStatus ? { controlStatus } : {}),
      ...(narrativeExt?.mapTierRank !== undefined ? { mapTierRank: narrativeExt.mapTierRank } : {}),
      ...(narrativeExt?.powerCeilingLabel
        ? { powerCeilingLabel: narrativeExt.powerCeilingLabel }
        : {}),
      ...(narrativeExt?.tacticalTraits ? { tacticalTraits: narrativeExt.tacticalTraits } : {}),
      fogVisibility: fogSummary?.defaultVisibility ?? rawFog?.defaultVisibility ?? 'public',
      ...((fogSummary?.surfaceFacadeTitle ?? rawFog?.surfaceFacadeTitle)
        ? { surfaceFacadeTitle: fogSummary?.surfaceFacadeTitle ?? rawFog?.surfaceFacadeTitle }
        : {}),
      ...(linkedPromiseId ? { linkedPromiseId } : {}),
      sceneIds,
      neighborCount: neighbors.length,
      neighbors,
    });

    if (!isMasked && (controllingFactionId !== undefined || controlStatus !== undefined)) {
      const factionIdVal = controllingFactionId ?? null;
      territoryOverlays.push({
        objectId: obj.objectId,
        ...(locId ? { locationId: locId } : {}),
        title: displayTitle,
        ...(mapId ? { mapId } : {}),
        controllingFactionId: factionIdVal,
        ...(factionIdVal && orgNameById.has(factionIdVal)
          ? { factionName: orgNameById.get(factionIdVal) }
          : {}),
        controlStatus: controlStatus ?? 'controlled',
        ...(typeof props.territoryColor === 'string'
          ? { territoryColor: props.territoryColor }
          : {}),
        ...(typeof props.territoryChangeReason === 'string'
          ? { reason: props.territoryChangeReason }
          : {}),
      });
    }
  }

  // Unmapped location cards (enriched with auto-bind suggestions)
  const changeInspection = inspectLocationCardChangesForAtlas(root, rawCards, {
    projectId: projectedWorkspace.projectId,
    workId,
  });
  const suggestionByLocId = new Map(changeInspection.suggestions.map((s) => [s.locationId, s]));
  const boundLocIdSet = new Set(changeInspection.alreadyBoundLocationIds);
  const unmappedLocations: AtlasSnapshotUnmappedLocation[] = locationCards
    .filter((card) => !boundLocIdSet.has(card.id))
    .map((card) => {
      const rawSug = suggestionByLocId.get(card.id);
      const sug =
        rawSug && (isAuthorView || visibleObjectIds.has(rawSug.objectId)) ? rawSug : undefined;
      return {
        locationId: card.id,
        name: card.name,
        ...(card.basics?.region ? { region: card.basics.region } : {}),
        ...(card.basics?.type ? { locationType: card.basics.type } : {}),
        ...(card.progressionTier?.levelRange
          ? { levelRange: card.progressionTier.levelRange }
          : {}),
        ...(card.progressionTier?.ceilingLimit
          ? { ceilingLimit: card.progressionTier.ceilingLimit }
          : {}),
        ...(sug ? { suggestedObjectId: sug.objectId, matchReason: sug.matchReason } : {}),
      };
    });

  // Character placements, collision alerts & custom table location metrics (SQLite-backed)
  let asOfStoryTime: number | undefined;
  const charInputs: CharacterWorldLocationInput[] = [];
  let customTableLocationMetrics: AtlasProjectSnapshot['customTableLocationMetrics'] = [];

  if (registryProjectId) {
    try {
      const allSlices =
        !allowAdult || opts?.asOfChapterOrdinal !== undefined
          ? listWorldSlices(registryProjectId)
          : [];
      const adultSliceIds = allowAdult
        ? new Set<string>()
        : new Set(
            allSlices
              .filter((s) => {
                const ep = s.episodeId?.trim() || parseEpisodeIdFromSliceId(s.id);
                return (
                  (ep && adultEpisodeIds.has(ep)) ||
                  hasAdultAtlasText(s.title) ||
                  hasAdultAtlasText(s.summary) ||
                  hasAdultAtlasText(s.kind)
                );
              })
              .map((s) => s.id),
          );
      if (opts?.asOfChapterOrdinal !== undefined) {
        let maxT: number | undefined;
        for (const s of allSlices) {
          if (adultSliceIds.has(s.id)) continue;
          if (
            s.episodeId &&
            Object.hasOwn(episodeOrderMap, s.episodeId) &&
            episodeOrderMap[s.episodeId]! <= opts.asOfChapterOrdinal
          ) {
            maxT = maxT === undefined ? s.storyTime : Math.max(maxT, s.storyTime);
          }
        }
        asOfStoryTime = maxT;
      }

      const subjects = listWorldSubjects(registryProjectId);
      const rawPhysicalPatches = listWorldPatches(
        registryProjectId,
        undefined,
        asOfStoryTime,
        'physical',
      );
      const physicalPatches = allowAdult
        ? rawPhysicalPatches
        : rawPhysicalPatches.flatMap((p) => {
            const ep = parseEpisodeIdFromSliceId(p.sliceId);
            if (
              adultSliceIds.has(p.sliceId) ||
              (ep && adultEpisodeIds.has(ep)) ||
              matchesAdultAtlasId(p.subjectId, adultCardIds) ||
              hasAdultAtlasText(p.path)
            )
              return [];
            if (
              p.value &&
              typeof p.value === 'object' &&
              !Array.isArray(p.value) &&
              isRestrictedJsonRecord(p.value as Record<string, unknown>, ATLAS_ADULT_PRUNE)
            )
              return [];
            const prunedVal =
              p.value !== undefined
                ? pruneRestrictedJsonValue(p.value, ATLAS_ADULT_PRUNE)
                : undefined;
            if (
              typeof p.value === 'string' &&
              p.value.trim() &&
              typeof prunedVal === 'string' &&
              !prunedVal.trim()
            )
              return [];
            if (
              typeof prunedVal === 'string' &&
              matchesAdultAtlasId(prunedVal.trim(), adultCardIds)
            )
              return [];
            return [
              {
                ...p,
                value: prunedVal,
                ...(p.summary !== undefined
                  ? { summary: stripRestrictedTextBlocks(p.summary, ATLAS_ADULT_PRUNE) }
                  : {}),
              },
            ];
          });
      const patchesBySubject = new Map<string, typeof physicalPatches>();
      for (const p of physicalPatches) {
        const bucket = patchesBySubject.get(p.subjectId) ?? [];
        bucket.push(p);
        patchesBySubject.set(p.subjectId, bucket);
      }

      const charCardById = new Map(characterCards.map((c) => [c.id, c]));
      for (const subj of subjects) {
        if (
          !allowAdult &&
          (matchesAdultAtlasId(subj.sourceCardId, adultCardIds) ||
            matchesAdultAtlasId(subj.id, adultCardIds) ||
            hasAdultAtlasText(subj.name) ||
            hasAdultAtlasText(subj.id))
        )
          continue;
        const linkedCard = subj.sourceCardId
          ? charCardById.get(subj.sourceCardId)
          : charCardById.get(subj.id);
        const isChar = subj.type === 'character' || Boolean(linkedCard);
        if (!isChar) continue;
        const subjPatches = patchesBySubject.get(subj.id) ?? [];
        if (!subjPatches.length) continue;

        const reduced = reduceSubject(subjPatches, subj.id, asOfStoryTime);
        const currentLoc = extractLocationRefFromState(reduced.state);
        if (
          !currentLoc ||
          (!allowAdult &&
            (matchesAdultAtlasId(currentLoc, adultCardIds) || adultObjectIds.has(currentLoc)))
        )
          continue;

        const historicalRefs: string[] = [];
        let lastT: number | undefined;
        for (const p of subjPatches) {
          if (
            (p.path === '/location' || p.path === '/currentLocation' || p.path === '/position') &&
            typeof p.value === 'string' &&
            p.value.trim()
          ) {
            const locRef = p.value.trim();
            if (
              !allowAdult &&
              (matchesAdultAtlasId(locRef, adultCardIds) || adultObjectIds.has(locRef))
            )
              continue;
            historicalRefs.push(locRef);
            lastT = p.storyTime;
          }
        }

        const roleText =
          `${linkedCard?.basics?.functionalRole ?? ''} ${(linkedCard?.tags ?? []).join(' ')}`.toLowerCase();
        const role: CharacterWorldLocationInput['role'] = /主角|protagonist|主视角|男主|女主/i.test(
          roleText,
        )
          ? 'protagonist'
          : /反派|宿敌|敌|antagonist|villain|rival/i.test(roleText)
            ? 'rival'
            : /同伴|盟友|队友|ally|companion/i.test(roleText)
              ? 'ally'
              : 'neutral';

        charInputs.push({
          subjectId: subj.id,
          ...(linkedCard
            ? { sourceCardId: linkedCard.id }
            : subj.sourceCardId
              ? { sourceCardId: subj.sourceCardId }
              : {}),
          name: linkedCard?.name ?? subj.name ?? subj.id,
          role,
          locationRef: currentLoc,
          ...(lastT !== undefined ? { storyTime: lastT } : {}),
          ...(opts?.asOfChapterOrdinal !== undefined
            ? { chapterOrdinal: opts.asOfChapterOrdinal }
            : {}),
          historicalLocationRefs: historicalRefs,
        });
      }

      const agg = aggregateCustomWorldTablesByLocation(registryProjectId, {
        ...(asOfStoryTime !== undefined ? { atStoryTime: asOfStoryTime } : {}),
        allowAdult,
        adultSubjectIds: adultCardIds,
        workspace: viewWorkspace,
        locationCards: visibleLocationCardLookups,
      });
      const trackMetrics = allowAdult
        ? agg.metrics
        : agg.metrics.filter(
            (m) =>
              !(m.locationId && matchesAdultAtlasId(m.locationId, adultCardIds)) &&
              !(m.objectId && adultObjectIds.has(m.objectId)),
          );
      if (isAuthorView) {
        customTableLocationMetrics = trackMetrics;
      } else {
        customTableLocationMetrics = trackMetrics
          .filter((metric) => {
            const trueObjId =
              metric.objectId ??
              resolveAtlasObjectIdFromRef(index, metric.locationId ?? metric.locationKey) ??
              resolveAtlasObjectIdFromRef(index, metric.locationKey);
            if (trueObjId)
              return visibleObjectIds.has(trueObjId) && !maskedObjectIds.has(trueObjId);
            if (metric.locationId && hiddenOrMaskedLocationIds.has(metric.locationId)) return false;
            return !hiddenOrMaskedRawKeys.has(metric.locationKey.trim().toLowerCase());
          })
          .map((metric) =>
            metric.objectId && maskedTitleByObjectId.has(metric.objectId)
              ? { ...metric, locationTitle: maskedTitleByObjectId.get(metric.objectId)! }
              : metric,
          );
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), projectPath: root },
        'atlasEcosystem snapshot SQLite projection skipped cleanly',
      );
    }
  }

  // Extract character relation edges from relationship_graph
  const relations: CharacterRelationEdgeInput[] = [];
  if (relGraph) {
    const nodeToAssetId = new Map(relGraph.nodes.map((n) => [n.id, n.assetCardId ?? n.id]));
    for (const edge of relGraph.edges) {
      const fromId = nodeToAssetId.get(edge.from) ?? edge.from;
      const toId = nodeToAssetId.get(edge.to) ?? edge.to;
      if (
        !allowAdult &&
        (matchesAdultAtlasId(fromId, adultCardIds) || matchesAdultAtlasId(toId, adultCardIds))
      )
        continue;
      relations.push({
        fromCharacterId: fromId,
        toCharacterId: toId,
        relationType: edge.label?.trim()
          ? `${edge.relationType}·${edge.label.trim()}`
          : edge.relationType,
        bidirectional: edge.direction === 'symmetric',
      });
    }
  }

  const viewCharInputs: CharacterWorldLocationInput[] = isAuthorView
    ? charInputs
    : charInputs.flatMap((ch) => {
        const currentObjId = resolveAtlasObjectIdFromRef(index, ch.locationRef);
        if (!currentObjId || !visibleObjectIds.has(currentObjId)) return [];
        const visibleHistory: string[] = [];
        for (const ref of ch.historicalLocationRefs ?? []) {
          const histObjId = resolveAtlasObjectIdFromRef(index, ref);
          if (histObjId && visibleObjectIds.has(histObjId)) {
            visibleHistory.push(histObjId);
          }
        }
        return [{ ...ch, locationRef: currentObjId, historicalLocationRefs: visibleHistory }];
      });

  const charProjection = projectCharactersOnAtlas({
    workspace: viewWorkspace,
    characters: viewCharInputs,
    relations,
    locationCards: visibleLocationCardLookups,
  });

  // Hide character placements located inside secret fog-hidden objects and mask titles for non-author viewpoints
  const visiblePlacements = isAuthorView
    ? charProjection.placements
    : charProjection.placements
        .filter((p) => visibleObjectIds.has(p.objectId))
        .map((p) => {
          const filteredTrailIds: string[] = [];
          const filteredTrailTitles: string[] = [];
          for (let i = 0; i < p.trailObjectIds.length; i += 1) {
            const tid = p.trailObjectIds[i]!;
            if (!visibleObjectIds.has(tid)) continue;
            if (filteredTrailIds[filteredTrailIds.length - 1] === tid) continue;
            filteredTrailIds.push(tid);
            filteredTrailTitles.push(
              maskedTitleByObjectId.get(tid) ??
                ownValue(viewWorkspace.objects, tid)?.title ??
                p.trailLocationTitles[i] ??
                tid,
            );
          }
          const maskedLocTitle =
            maskedTitleByObjectId.get(p.objectId) ??
            ownValue(viewWorkspace.objects, p.objectId)?.title ??
            p.locationTitle;
          const maskedRegionTitle =
            p.regionObjectId && visibleObjectIds.has(p.regionObjectId)
              ? (maskedTitleByObjectId.get(p.regionObjectId) ??
                ownValue(viewWorkspace.objects, p.regionObjectId)?.title ??
                p.regionTitle)
              : undefined;
          const { regionObjectId: _rId, regionTitle: _rTitle, ...rest } = p;
          return {
            ...rest,
            locationTitle: maskedLocTitle,
            ...(maskedRegionTitle && p.regionObjectId
              ? { regionObjectId: p.regionObjectId, regionTitle: maskedRegionTitle }
              : {}),
            trailObjectIds: filteredTrailIds,
            trailLocationTitles: filteredTrailTitles,
          };
        });
  const visibleCollisions = charProjection.collisionAlerts.filter(
    (c) => visibleObjectIds.has(c.characterAObjectId) && visibleObjectIds.has(c.characterBObjectId),
  );

  const visibleFogBindings: AtlasFogBindingSummary[] = isAuthorView
    ? fogSync.fogBindings
    : fogSync.fogBindings.flatMap((binding) => {
        if (binding.targetCollection === 'objects') {
          if (!visibleObjectIds.has(binding.targetId)) return [];
          const isMasked = maskedObjectIds.has(binding.targetId);
          const sanitizedTitle =
            maskedTitleByObjectId.get(binding.targetId) ??
            (isMasked ? (binding.surfaceFacadeTitle ?? binding.targetTitle) : binding.targetTitle);
          if (!isMasked) return [{ ...binding, targetTitle: sanitizedTitle }];
          return [
            {
              targetCollection: binding.targetCollection,
              targetId: binding.targetId,
              targetTitle: sanitizedTitle,
              ...(binding.locationId ? { locationId: binding.locationId } : {}),
              ...(binding.mapId ? { mapId: binding.mapId } : {}),
              defaultVisibility: binding.defaultVisibility,
              discoveredByCharacterIds: [],
              ...(binding.surfaceFacadeTitle
                ? { surfaceFacadeTitle: binding.surfaceFacadeTitle }
                : {}),
              ...(binding.surfaceFacadeNote
                ? { surfaceFacadeNote: binding.surfaceFacadeNote }
                : {}),
              isRevealedToReader: false,
            },
          ];
        }
        if (!visibleConnectionIds.has(binding.targetId)) return [];
        const isMasked = maskedConnectionIds.has(binding.targetId);
        const conn = ownValue(projectedWorkspace.connections, binding.targetId);
        const fromTitle = conn
          ? (maskedTitleByObjectId.get(conn.from.objectId) ??
            ownValue(viewWorkspace.objects, conn.from.objectId)?.title ??
            conn.from.objectId)
          : '';
        const toTitle = conn
          ? conn.destination.kind === 'object'
            ? (maskedTitleByObjectId.get(conn.destination.objectId) ??
              ownValue(viewWorkspace.objects, conn.destination.objectId)?.title ??
              conn.destination.objectId)
            : '未知终点'
          : '';
        const sanitizedTitle =
          (isMasked ? maskedTitleByConnectionId.get(binding.targetId) : undefined) ??
          (conn
            ? `${fromTitle} → ${toTitle}`
            : (binding.surfaceFacadeTitle ?? binding.targetTitle));
        if (!isMasked) return [{ ...binding, targetTitle: sanitizedTitle }];
        return [
          {
            targetCollection: binding.targetCollection,
            targetId: binding.targetId,
            targetTitle: sanitizedTitle,
            ...(binding.mapId ? { mapId: binding.mapId } : {}),
            defaultVisibility: binding.defaultVisibility,
            discoveredByCharacterIds: [],
            ...(binding.surfaceFacadeTitle
              ? { surfaceFacadeTitle: binding.surfaceFacadeTitle }
              : {}),
            ...(binding.surfaceFacadeNote ? { surfaceFacadeNote: binding.surfaceFacadeNote } : {}),
            isRevealedToReader: false,
          },
        ];
      });

  const phaseAlignments = checkPhaseSpatialAlignment({
    phases,
    workspace: viewWorkspace,
    locationCards: visibleLocationCardLookups,
    episodes,
  }).issues;

  const snapshot: AtlasProjectSnapshot = {
    hasAtlas: true,
    revision: projectedWorkspace.revision,
    projectId: projectedWorkspace.projectId,
    ...(opts?.asOfChapterOrdinal !== undefined
      ? { asOfChapterOrdinal: opts.asOfChapterOrdinal }
      : {}),
    viewpoint,
    domains,
    maps,
    locationBindings,
    unmappedLocations,
    characterPlacements: visiblePlacements,
    collisionAlerts: visibleCollisions,
    territoryOverlays,
    fogBindings: visibleFogBindings,
    customTableLocationMetrics,
    syncInboxCount,
    connections: connectionSummaries,
    phaseAlignments,
  };
  return allowAdult ? snapshot : pruneRestrictedJsonValue(snapshot, ATLAS_ADULT_PRUNE);
}

// ── 2. Bootstrap Atlas Nodes From Project Location Cards ──

export async function bootstrapAtlasFromProjectWork(
  projectPath: string,
  opts: BootstrapAtlasFromProjectOptions,
): Promise<BootstrapAtlasFromProjectResult> {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  const capturedEpoch = getAtlasSessionRevisionEpoch(root);

  return withProjectLock(root, async () => {
    const doc = readProjectDocSafe(root);
    const metaObj =
      doc.meta && typeof doc.meta === 'object' ? (doc.meta as Record<string, unknown>) : {};
    const identity = resolveProjectWorkIdentity(root);
    const expectedProjectId = resolveExpectedAtlasProjectId(root, doc);
    const projectId =
      expectedProjectId ??
      (typeof metaObj.id === 'string' && metaObj.id ? metaObj.id : 'project-atlas');
    const workId = identity.ok
      ? identity.identity.workId
      : typeof metaObj.id === 'string' && metaObj.id
        ? metaObj.id
        : undefined;

    let workspace: AtlasWorkspace;
    let newlyInitialized = false;

    const atlasRaw = await readTextOrNullAsync(atlasPath);
    if (atlasRaw === null) {
      const title =
        opts.title?.trim() ||
        (typeof metaObj.name === 'string' && metaObj.name.trim()
          ? `${metaObj.name.trim()}图册`
          : '世界图册');
      const baseCmd = buildBootstrapAtlasCommand(projectId, 'author', title);
      if (opts.mode === 'topology') {
        for (const d of baseCmd.deltas) {
          if (d.op === 'put' && d.collection === 'domains') {
            d.value = { ...d.value, geometryKind: 'topology' };
          } else if (d.op === 'put' && d.collection === 'maps') {
            d.value = { ...d.value, viewKind: 'topology' };
          }
        }
      }
      const applied = applyAtlasCommand(buildEmptyAtlasWorkspace(projectId), baseCmd, {
        check: () => [],
      });
      if (applied.receipt.status !== 'applied') {
        const diag = applied.receipt.diagnostics[0];
        return {
          ok: false,
          createdCount: 0,
          message: `初始化图册失败：${diag?.message ?? applied.receipt.status}`,
        };
      }
      workspace = applied.workspace;
      newlyInitialized = true;
    } else {
      const parsed = readAtlasDocument(atlasRaw, expectedProjectId);
      if (parsed.status !== 'ok') {
        return { ok: false, createdCount: 0, message: `现有图册文件解析失败（${parsed.status}）` };
      }
      workspace = parsed.workspace;
    }

    const maps = Object.values(workspace.maps);
    const targetMap = maps.find((m) => m.viewKind === opts.mode) ?? maps[0];
    if (!targetMap) {
      return { ok: false, createdCount: 0, message: '图册中不存在可用分图' };
    }
    const targetLayer =
      Object.values(workspace.layers).find((l) => l.mapId === targetMap.mapId && !l.locked) ??
      Object.values(workspace.layers).find((l) => l.mapId === targetMap.mapId);
    if (!targetLayer) {
      return { ok: false, createdCount: 0, message: '目标分图缺少可写图层' };
    }

    const allowAdult = resolveAtlasEcosystemAllowAdult(root, projectId);
    const rawCardsAll = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
    const parsedCards = assetCardsSchema.safeParse(rawCardsAll);
    const { cards: trackCards } = partitionCardsForAtlasTrack(
      rawCardsAll,
      parsedCards.success ? parsedCards.data : [],
      allowAdult,
    );
    const allLocCards = trackCards.filter(
      (c): c is Extract<AssetCard, { type: 'location' }> =>
        c.type === 'location' && c.status !== 'deprecated',
    );

    const includeSet = opts.includeIds?.length ? new Set(opts.includeIds) : undefined;
    const index = buildWorkspaceLocationIndex(workspace);
    const cardsToPlace = allLocCards.filter(
      (c) => (!includeSet || includeSet.has(c.id)) && !index.locationIdToObjectId.has(c.id),
    );

    // Optional live source ref for canonical location SpatialBindings
    let assetCardsSourceRef: AuthorityRef['payload'] extends unknown
      ? ReturnType<typeof observeSourceLive>
      : never;
    let cardSourceRef:
      | Extract<ReturnType<typeof observeSourceLive>, { ok: true }>['observation']['ref']
      | undefined;
    if (workId) {
      assetCardsSourceRef = observeSourceLive(root, {
        work: { namespace: 'project', workId, registryId: workspace.projectId },
        domain: 'creative-field',
        sourceId: 'asset_cards',
      });
      if (assetCardsSourceRef.ok) {
        cardSourceRef = assetCardsSourceRef.observation.ref;
      }
    }

    const usedObjectIds = new Set(Object.keys(workspace.objects));
    const usedFeatureIds = new Set(Object.keys(workspace.features));
    const usedBindingIds = new Set(Object.keys(workspace.bindings));
    const usedConnectionIds = new Set(Object.keys(workspace.connections));

    // Place new objects in a deterministic grid clear of existing objects
    let maxExistingY = 0;
    for (const obj of Object.values(workspace.objects)) {
      const pt = geometryAnchor(obj.geometry);
      if (pt && pt.y > maxExistingY) maxExistingY = pt.y;
    }
    const baseY = Object.keys(workspace.objects).length > 0 ? maxExistingY + 180 : 120;
    const cols = 4;
    const spacingX = 220;
    const spacingY = 160;

    const deltas: AtlasDelta[] = [];
    const createdObjectIds: string[] = [];
    const locIdToObjId = new Map(index.locationIdToObjectId);

    cardsToPlace.forEach((card, idx) => {
      const objId = makeUniqueAtlasId('loc', card.id, usedObjectIds);
      const featId = makeUniqueAtlasId('feat', objId, usedFeatureIds);
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const point: Point2 = { x: 120 + col * spacingX, y: baseY + row * spacingY };

      const extensions = card.progressionTier?.ceilingLimit
        ? [
            {
              namespace: 'closure:narrative-spatial' as const,
              schemaVersion: 1,
              payload: {
                powerCeilingLabel: card.progressionTier.ceilingLimit,
              },
            },
          ]
        : undefined;

      const obj: SpatialObject = {
        objectId: objId,
        version: 0,
        kind: inferSpatialObjectKindFromCard(card),
        title: card.name,
        locationId: card.id,
        domainId: targetMap.domainId,
        ...(targetMap.frameId ? { frameId: targetMap.frameId } : {}),
        ...(targetMap.floorId ? { floorId: targetMap.floorId } : {}),
        geometry: { type: 'point', point },
        sourceRefs: [],
        adoption: 'adopted',
        authored: true,
        ...(extensions ? { extensions } : {}),
      };

      const feature: MapFeature = {
        featureId: featId,
        version: 0,
        mapId: targetMap.mapId,
        layerId: targetLayer.layerId,
        objectId: objId,
        ...(targetMap.floorId ? { floorId: targetMap.floorId } : {}),
        presentation: { position: point, label: card.name },
      };

      deltas.push(
        { op: 'put', collection: 'objects', id: objId, value: obj },
        { op: 'put', collection: 'features', id: featId, value: feature },
      );

      if (cardSourceRef) {
        const bindingId = makeUniqueAtlasId('bind', `${objId}-${card.id}`, usedBindingIds);
        deltas.push({
          op: 'put',
          collection: 'bindings',
          id: bindingId,
          value: {
            bindingId,
            version: 0,
            objectId: objId,
            targetKind: 'location',
            target: {
              authority: 'closure:atlas-target',
              id: `location:${card.id}`,
              ...(cardSourceRef.revision ? { revision: cardSourceRef.revision } : {}),
              payload: { kind: 'location', id: card.id, source: cardSourceRef },
            },
            relationKind: 'located-at',
          },
        });
      }

      locIdToObjId.set(card.id, objId);
      createdObjectIds.push(objId);
    });

    // Infer connections between mapped locations from relationship_graph
    const relGraphParsed = relationshipGraphSchema.safeParse(doc.relationship_graph);
    if (relGraphParsed.success && createdObjectIds.length > 0) {
      const nodeToAssetId = new Map(
        relGraphParsed.data.nodes.map((n) => [n.id, n.assetCardId ?? n.id]),
      );
      const existingEdgePairs = new Set<string>();
      for (const c of Object.values(workspace.connections)) {
        if (c.destination.kind === 'object') {
          existingEdgePairs.add(`${c.from.objectId}->${c.destination.objectId}`);
          if (c.direction === 'bidirectional') {
            existingEdgePairs.add(`${c.destination.objectId}->${c.from.objectId}`);
          }
        }
      }
      for (const edge of relGraphParsed.data.edges) {
        const fromAsset = nodeToAssetId.get(edge.from) ?? edge.from;
        const toAsset = nodeToAssetId.get(edge.to) ?? edge.to;
        const fromObj = locIdToObjId.get(fromAsset);
        const toObj = locIdToObjId.get(toAsset);
        if (!fromObj || !toObj || fromObj === toObj) continue;
        if (existingEdgePairs.has(`${fromObj}->${toObj}`)) continue;
        existingEdgePairs.add(`${fromObj}->${toObj}`);
        existingEdgePairs.add(`${toObj}->${fromObj}`);
        const connId = makeUniqueAtlasId('conn', `${fromObj}-${toObj}`, usedConnectionIds);
        deltas.push({
          op: 'put',
          collection: 'connections',
          id: connId,
          value: {
            connectionId: connId,
            version: 0,
            from: { objectId: fromObj },
            destination: { kind: 'object', objectId: toObj },
            direction: 'bidirectional',
            passageKind: 'road',
            condition: { kind: 'constant', value: 'true' },
            sourceRefs: [],
            adoption: 'adopted',
            authored: true,
          },
        });
      }
    }

    if (deltas.length > 0) {
      const cmd = makeAtlasCommand(
        workspace,
        {
          operationId: `op-bootstrap-nodes:${Date.now()}:${createdObjectIds.length}`,
          projectId: workspace.projectId,
          actor: { id: 'author', kind: 'author' },
        },
        deltas,
        'design_revision',
      );
      const applied = applyAtlasCommand(workspace, cmd, { check: () => [] });
      if (applied.receipt.status !== 'applied') {
        const diag = applied.receipt.diagnostics[0];
        return {
          ok: false,
          createdCount: 0,
          message: `写入图册节点失败：${diag?.message ?? applied.receipt.status}`,
        };
      }
      workspace = applied.workspace;
    }

    if (newlyInitialized || deltas.length > 0) {
      assertProjectRestoreAdmissionOpen(root);
      assertAtlasWriteGateOpen(root);
      assertAtlasSessionRevisionCurrent(root, capturedEpoch);
      await ensureDirAsync(path.dirname(atlasPath));
      const serialized = serializeAtlasDocument(workspace);
      snapshotToLocalHistory(root, atlasPath, serialized, { force: true });
      registerSelfWrite(atlasPath);
      await atomicWriteFileAsync(atlasPath, serialized, 'utf-8');
      notifyUI({
        type: 'file:changed',
        projectPath: root,
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      });
    }

    return {
      ok: true,
      createdCount: createdObjectIds.length,
      mapId: targetMap.mapId,
      revision: workspace.revision,
      createdObjectIds,
      message:
        createdObjectIds.length > 0
          ? `已将 ${createdObjectIds.length} 处地点摆上世界图册`
          : newlyInitialized
            ? '已初始化空白世界图册'
            : '所有目标地点已在图册中',
    };
  });
}

// ── 3. Spatial Continuity Issues Computation ──

export async function computeProjectSpatialContinuityIssues(
  projectPath: string,
): Promise<SpatialContinuityIssue[]> {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);
  const atlasRaw = await readTextOrNullAsync(atlasPath);
  if (atlasRaw === null) return [];
  const doc = readProjectDocSafe(root);
  const expectedProjectId = resolveExpectedAtlasProjectId(root, doc);
  const allowAdult = resolveAtlasEcosystemAllowAdult(root, expectedProjectId);
  const adultEpisodeIds = allowAdult ? new Set<string>() : collectAdultProjectEpisodeIds(root);
  const parsedAtlas = readAtlasDocument(atlasRaw, expectedProjectId);
  if (parsedAtlas.status !== 'ok') return [];
  const episodeOrderMap = buildEpisodeOrderMap(doc);
  const rawCardsAll = Array.isArray(doc.asset_cards) ? doc.asset_cards : [];
  const cardsParsed = assetCardsSchema.safeParse(rawCardsAll);
  const { adultCardIds, cards, rawCards } = partitionCardsForAtlasTrack(
    rawCardsAll,
    cardsParsed.success ? cardsParsed.data : [],
    allowAdult,
  );
  const folded = foldActiveStoryPatches(
    parsedAtlas.workspace,
    episodeOrderMap,
    undefined,
    allowAdult ? undefined : adultEpisodeIds,
  );
  const { workspace, adultObjectIds } = allowAdult
    ? { workspace: folded, adultObjectIds: new Set<string>() }
    : sanitizeWorkspaceForAllAges(folded, adultCardIds);
  const sceneGraphParsed = sceneGraphSchema.safeParse(doc.scene_graph);
  if (!sceneGraphParsed.success || sceneGraphParsed.data.nodes.length === 0) return [];
  const filteredSceneGraph = allowAdult
    ? sceneGraphParsed.data
    : {
        ...sceneGraphParsed.data,
        nodes: pruneRestrictedJsonValue(
          sceneGraphParsed.data.nodes.filter(
            (n) =>
              !(n.episodeId && adultEpisodeIds.has(n.episodeId)) &&
              !isRestrictedJsonRecord(n as unknown as Record<string, unknown>, ATLAS_ADULT_PRUNE) &&
              !hasAdultAtlasText(n.title) &&
              !(n.location_refs ?? []).some((ref) => matchesAdultAtlasId(ref, adultCardIds)) &&
              !(n.assetRefs ?? []).some((ref) => matchesAdultAtlasId(ref, adultCardIds)),
          ),
          ATLAS_ADULT_PRUNE,
        ),
      };
  if (filteredSceneGraph.nodes.length === 0) return [];
  const outlineParsed = outlineV2Schema.safeParse(doc.outline_v2 ?? doc.outline);
  const episodesParsed = episodeOutlinesSchema.safeParse(doc.episode_outlines ?? []);
  const promiseParsed = promiseRegistrySchema.safeParse(doc.promise_registry);
  const infoReleaseParsed = infoReleaseMapSchema.safeParse(doc.info_release_map);
  const assetCards = cards.map((c) => ({
    id: c.id,
    name: c.name,
    type: c.type,
    status: c.status,
    aliases: readLocationAliases(rawCards, c.id),
  }));
  const episodes = episodesParsed.success
    ? allowAdult
      ? episodesParsed.data
      : pruneRestrictedJsonValue(
          episodesParsed.data.filter(
            (ep) =>
              !adultEpisodeIds.has(ep.id) &&
              !isRestrictedJsonRecord(
                ep as unknown as Record<string, unknown>,
                ATLAS_ADULT_PRUNE,
              ) &&
              !hasAdultAtlasText(ep.title),
          ),
          ATLAS_ADULT_PRUNE,
        )
    : [];
  const issues = computeSpatialContinuityIssuesPure({
    workspace,
    sceneGraph: filteredSceneGraph,
    episodes,
    phases: outlineParsed.success
      ? allowAdult
        ? outlineParsed.data.phases
        : pruneRestrictedJsonValue(outlineParsed.data.phases, ATLAS_ADULT_PRUNE)
      : [],
    assetCards,
    promiseRegistry: promiseParsed.success
      ? allowAdult
        ? promiseParsed.data
        : pruneRestrictedJsonValue(promiseParsed.data, ATLAS_ADULT_PRUNE)
      : undefined,
    infoReleaseMap: infoReleaseParsed.success
      ? allowAdult
        ? infoReleaseParsed.data
        : pruneRestrictedJsonValue(infoReleaseParsed.data, ATLAS_ADULT_PRUNE)
      : undefined,
    episodeOrderMap,
  });
  if (allowAdult) return issues;
  return pruneRestrictedJsonValue(
    issues.filter(
      (issue) =>
        !(issue.episodeId && adultEpisodeIds.has(issue.episodeId)) &&
        !(issue.characterId && matchesAdultAtlasId(issue.characterId, adultCardIds)) &&
        !(issue.fromObjectId && adultObjectIds.has(issue.fromObjectId)) &&
        !(issue.toObjectId && adultObjectIds.has(issue.toObjectId)),
    ),
    ATLAS_ADULT_PRUNE,
  );
}

// ── 4. Adopt Project Image Asset As Managed Base Image ──

function decodePngOrJpegHeader(bytes: Uint8Array): AtlasDecodedImage {
  const buf = Buffer.from(bytes);
  if (
    buf.length >= 24 &&
    buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    buf.readUInt32BE(8) === 13 &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return { mediaType: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 4 && buf[0] === 255 && buf[1] === 216) {
    let offset = 2;
    while (offset < buf.length) {
      if (buf[offset++] !== 255) break;
      while (offset < buf.length && buf[offset] === 255) offset++;
      const marker = buf[offset++];
      if (marker === 0xda || marker === 0xd9 || offset + 2 > buf.length) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const len = buf.readUInt16BE(offset);
      if (len < 2 || offset + len > buf.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        ) &&
        len >= 8
      ) {
        return {
          mediaType: 'image/jpeg',
          width: buf.readUInt16BE(offset + 5),
          height: buf.readUInt16BE(offset + 3),
        };
      }
      offset += len;
    }
  }
  throw new Error('atlas-image-invalid-format');
}

function defaultBaseImageDecoder(): AtlasImageDecoder {
  try {
    const ni = (electron as { nativeImage?: { createFromBuffer?: unknown } }).nativeImage;
    if (ni && typeof ni.createFromBuffer === 'function') {
      return decodeAtlasImageWithNativeImage;
    }
  } catch {
    // Partial electron test mocks without `nativeImage` fall back to strict PNG/JPEG header validation.
  }
  return decodePngOrJpegHeader;
}

function findVisualAssetBySha256Safe(
  projectId: string,
  sha256: string,
  options?: { includeDeleted?: boolean; ratingScope?: 'general' | 'adult_only' },
) {
  try {
    return findVisualAssetBySha256(projectId, sha256, options);
  } catch (err) {
    const rec = err as { code?: unknown; message?: unknown } | null;
    const code = typeof rec?.code === 'string' ? rec.code : '';
    const msg = typeof rec?.message === 'string' ? rec.message.toLowerCase() : '';
    if (code === 'ENOENT' || msg.includes('no such table')) return null;
    throw new Error(
      `VISUAL_AUTHORITY_DB_ERROR: 无法校验视觉资产 SHA-256 权威状态（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

function assertVisualAssetAllowedForAtlasBase(
  root: string,
  projectId: string,
  resolvedSource: string,
  sha256: string,
): void {
  const isShowcase =
    resolveExecutionPolicy({ projectId, projectPath: root }).mode === 'showcase-readonly';
  const allowAdult = !isShowcase && resolveProjectEffectiveRatingTrack(root).allowAdult;
  const normRelPath = path.relative(root, resolvedSource).replace(/\\/g, '/').toLowerCase();
  const pathAuthority = loadProjectVisualPathAuthorityMap(projectId);
  const authByPath = pathAuthority.byRelPath.get(normRelPath);
  if (authByPath && authByPath.deletedAt !== null) {
    throw new Error('deleted_visual_asset_blocked: 禁止采纳已软删的视觉资产作为图册底图');
  }
  const adultBySha = findVisualAssetBySha256Safe(projectId, sha256, {
    includeDeleted: true,
    ratingScope: 'adult_only',
  });
  if (!allowAdult && (authByPath?.rail === 'adult_only' || adultBySha !== null)) {
    throw new Error(
      'adult_rail_asset_blocked: 当前项目轨道禁止采纳 adult_only 视觉资产作为图册底图',
    );
  }
  const activeBySha = findVisualAssetBySha256Safe(projectId, sha256);
  if (!activeBySha) {
    const deletedBySha = findVisualAssetBySha256Safe(projectId, sha256, { includeDeleted: true });
    if (deletedBySha && deletedBySha.deletedAt !== null) {
      throw new Error('deleted_visual_asset_blocked: 禁止采纳已软删视觉资产的副本作为图册底图');
    }
  }
}

function stripBaseImageMetadataFailClosed(
  rawBytes: Buffer,
  mediaType: 'image/png' | 'image/jpeg',
): Buffer {
  let cleaned: Buffer;
  try {
    cleaned =
      mediaType === 'image/png'
        ? wipePngMetadataAndStealthSync(rawBytes, { writeNullComment: false }).bytes
        : wipeImagePrivateMetadata(rawBytes, 'image/jpeg').bytes;
  } catch (err) {
    throw new Error(
      `atlas_image_metadata_wipe_failed: 图像元数据/隐写剥离失败，已按 Fail-Closed 拒绝采纳（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  if (!cleaned.length || hasPrivatePromptMetadata(cleaned, mediaType)) {
    throw new Error(
      'atlas_image_metadata_wipe_failed: 图像隐私元数据或隐写残留未清零，已按 Fail-Closed 拒绝采纳',
    );
  }
  return cleaned;
}

export async function adoptProjectAssetAsBaseImage(
  projectPath: string,
  input: { mapId: string; relativePath: string; placement?: unknown },
  decodeImage?: AtlasImageDecoder,
): Promise<AdoptAssetAsBaseImageResult> {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  const capturedEpoch = getAtlasSessionRevisionEpoch(root);

  const rawRel = input.relativePath.trim();
  if (
    !rawRel ||
    rawRel.includes('\0') ||
    path.isAbsolute(rawRel) ||
    rawRel.split(/[\\/]+/).includes('..')
  ) {
    return { ok: false, mapId: input.mapId, message: '无效的资产相对路径（必须在当前项目目录内）' };
  }
  const resolvedSource = path.resolve(root, rawRel);
  assertWithinProject(root, resolvedSource);
  assertNotInternalProjectMetadataPath(resolvedSource, root);
  assertOrdinaryAtlasPath(resolvedSource, 'file');

  return withProjectLock(root, async () => {
    const atlasRaw = await readTextOrNullAsync(atlasPath);
    if (atlasRaw === null) {
      return { ok: false, mapId: input.mapId, message: '项目尚未初始化世界图册' };
    }
    const expectedProjectId = resolveExpectedAtlasProjectId(root, readProjectDocSafe(root));
    const parsed = readAtlasDocument(atlasRaw, expectedProjectId);
    if (parsed.status !== 'ok') {
      return { ok: false, mapId: input.mapId, message: `图册文件损坏（${parsed.status}）` };
    }
    const workspace = parsed.workspace;
    const map = ownValue(workspace.maps, input.mapId);
    if (!map) {
      return { ok: false, mapId: input.mapId, message: `未找到目标分图：${input.mapId}` };
    }
    if (!map.frameId) {
      return {
        ok: false,
        mapId: input.mapId,
        message: '目标分图缺少坐标系（frameId），无法绑定底图',
      };
    }

    const check = () => {
      assertWithinProject(root, resolvedSource);
      assertNotInternalProjectMetadataPath(resolvedSource, root);
      assertWithinProject(root, atlasPath);
    };
    const rawBytes = readAtlasFileBytes(resolvedSource, ATLAS_IMAGE_LIMITS.bytes, check);
    const authoritativeProjectId = expectedProjectId ?? workspace.projectId;
    const rawSha256 = createHash('sha256').update(rawBytes).digest('hex');
    assertVisualAssetAllowedForAtlasBase(root, authoritativeProjectId, resolvedSource, rawSha256);

    const declared = decodePngOrJpegHeader(rawBytes);
    const sanitizedBytes = stripBaseImageMetadataFailClosed(rawBytes, declared.mediaType);
    const sanitizedSha256 = createHash('sha256').update(sanitizedBytes).digest('hex');
    if (sanitizedSha256 !== rawSha256) {
      assertVisualAssetAllowedForAtlasBase(
        root,
        authoritativeProjectId,
        resolvedSource,
        sanitizedSha256,
      );
    }
    const qualified = await qualifyAtlasImage(
      Uint8Array.from(sanitizedBytes),
      decodeImage ?? defaultBaseImageDecoder(),
      check,
    );

    const identity = resolveProjectWorkIdentity(root);
    const workId = identity.ok ? identity.identity.workId : workspace.projectId;
    const operationId = `op-adopt-base-image:${Date.now()}:${qualified.contentDigest.slice(0, 12)}`;
    const assetId =
      'fileasset-' +
      createHash('sha256')
        .update(JSON.stringify([workId, operationId, qualified.contentDigest]))
        .digest('hex')
        .slice(0, 48);
    const ext = qualified.mediaType === 'image/png' ? 'png' : 'jpg';
    const assetRelPath = `assets/${assetId}.${ext}`;
    const managedDest = path.join(root, 'maps', 'assets', `${assetId}.${ext}`);
    assertWithinProject(root, managedDest);

    let placement: BaseImagePlacementV1 | undefined;
    if (input.placement !== undefined) {
      const parsedPlacement = placementInputSchema.safeParse(input.placement);
      if (!parsedPlacement.success) {
        return { ok: false, mapId: input.mapId, message: '底图对齐坐标格式无效' };
      }
      placement = retainNormalizedAtlasImagePlacement({
        schemaVersion: 1,
        frameId: parsedPlacement.data.frameId ?? map.frameId,
        ...((parsedPlacement.data.floorId ?? map.floorId)
          ? { floorId: parsedPlacement.data.floorId ?? map.floorId }
          : {}),
        origin: parsedPlacement.data.origin,
        xAxis: parsedPlacement.data.xAxis,
        yAxis: parsedPlacement.data.yAxis,
      });
      if (!placement) {
        return { ok: false, mapId: input.mapId, message: '底图对齐角点退化或非法，请重新拖拽对齐' };
      }
    } else if (map.baseImagePlacement) {
      placement = retainNormalizedAtlasImagePlacement(map.baseImagePlacement);
    }
    if (!placement) {
      placement = {
        schemaVersion: 1,
        frameId: map.frameId,
        ...(map.floorId !== undefined ? { floorId: map.floorId } : {}),
        origin: { x: 0, y: 0 },
        xAxis: { x: qualified.width, y: 0 },
        yAxis: { x: 0, y: qualified.height },
      };
    }

    const asset: AssetRef = {
      assetId,
      version: 0,
      relativePath: assetRelPath,
      mediaType: qualified.mediaType,
      contentDigest: qualified.contentDigest,
      byteSize: qualified.byteSize,
      origin: 'author-base-image',
    };

    const command = makeAtlasCommand(
      workspace,
      { operationId, projectId: workspace.projectId, actor: { id: 'author', kind: 'author' } },
      [
        { op: 'put', collection: 'assets', id: asset.assetId, value: asset },
        {
          op: 'put',
          collection: 'maps',
          id: map.mapId,
          value: { ...cloneJson(map), baseImageRef: asset.assetId, baseImagePlacement: placement },
        },
      ],
      'design_revision',
    );
    const applied = applyAtlasCommand(workspace, command, { check: () => [] });
    if (applied.receipt.status !== 'applied') {
      const diag = applied.receipt.diagnostics[0];
      return {
        ok: false,
        mapId: map.mapId,
        message: `采纳底图失败：${diag?.message ?? applied.receipt.status}`,
      };
    }

    assertProjectRestoreAdmissionOpen(root);
    assertAtlasWriteGateOpen(root);
    assertAtlasSessionRevisionCurrent(root, capturedEpoch);
    await ensureDirAsync(path.dirname(managedDest));
    const serialized = serializeAtlasDocument(applied.workspace);
    snapshotToLocalHistory(root, atlasPath, serialized, { force: true });
    registerSelfWrite(managedDest);
    await atomicWriteFileAsync(managedDest, sanitizedBytes);
    registerSelfWrite(atlasPath);
    await atomicWriteFileAsync(atlasPath, serialized, 'utf-8');
    notifyUI({
      type: 'file:changed',
      projectPath: root,
      path: 'maps/atlas.json',
      paths: ['maps/atlas.json'],
    });

    return {
      ok: true,
      mapId: map.mapId,
      assetId: asset.assetId,
      revision: applied.workspace.revision,
      width: qualified.width,
      height: qualified.height,
    };
  });
}

// ── IPC Registration (all 4 handlers guarded by project isolation & path safety) ──

export function registerAtlasEcosystemIpc(options: {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
}): () => void {
  const capture = createSceneAuthorCapture(options.getMainWindow, options.rendererDocumentUrl);
  const domain = defineGuardedIpcDomain({ domain: 'atlas', idempotent: false });
  let closed = false;

  domain.handle('atlas-ecosystem:snapshot', async (event, raw: unknown) => {
    const input = snapshotRequestSchema.parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      return await readAtlasProjectSnapshot(authorization.projectPath, {
        ...(input.asOfChapterOrdinal !== undefined
          ? { asOfChapterOrdinal: input.asOfChapterOrdinal }
          : {}),
        ...(input.viewpoint !== undefined ? { viewpoint: input.viewpoint } : {}),
      });
    } finally {
      request.dispose();
    }
  });

  domain.handle('atlas-ecosystem:bootstrap', async (event, raw: unknown) => {
    const input = bootstrapRequestSchema.parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      assertProjectRestoreAdmissionOpen(authorization.projectPath);
      assertAtlasWriteGateOpen(authorization.projectPath);
      return await bootstrapAtlasFromProjectWork(authorization.projectPath, {
        mode: input.mode,
        ...(input.includeIds ? { includeIds: input.includeIds } : {}),
        ...(input.title ? { title: input.title } : {}),
      });
    } finally {
      request.dispose();
    }
  });

  domain.handle('atlas-ecosystem:continuity-issues', async (event, raw: unknown) => {
    const input = continuityRequestSchema.parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      return await computeProjectSpatialContinuityIssues(authorization.projectPath);
    } finally {
      request.dispose();
    }
  });

  domain.handle('atlas-ecosystem:adopt-base-image', async (event, raw: unknown) => {
    const input = adoptBaseImageRequestSchema.parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      assertProjectRestoreAdmissionOpen(authorization.projectPath);
      assertAtlasWriteGateOpen(authorization.projectPath);
      return await adoptProjectAssetAsBaseImage(authorization.projectPath, {
        mapId: input.mapId,
        relativePath: input.relativePath,
        ...(input.placement !== undefined ? { placement: input.placement } : {}),
      });
    } finally {
      request.dispose();
    }
  });

  const dispose = (): void => {
    if (closed) return;
    closed = true;
    app.removeListener('will-quit', dispose);
    domain.dispose();
  };
  app.once('will-quit', dispose);
  return dispose;
}
