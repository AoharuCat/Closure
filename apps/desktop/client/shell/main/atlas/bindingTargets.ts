import { z } from 'zod';
import { assetCardsSchema, sceneGraphSchema } from '@closure/shared-contracts';
import {
  extractAtlasBindingTargetId,
  stableStringify,
  type AtlasWorkspace,
  type AuthorityRef,
} from '@closure/shared-contracts/atlas';
import {
  sourceRefSchema,
  type SourceRef,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import type {
  AtlasBindingChoice,
  AtlasBindingLocator,
  AtlasBindingPage,
  AtlasEntryResolution,
  AtlasEntryTarget,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { observeSourceLive } from '../fs/sourceObserver';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

const locatorSchema = z
  .object({ kind: z.enum(['location', 'scene']), id: z.string().min(1), source: sourceRefSchema })
  .strict();
const reference = (locator: AtlasBindingLocator): AuthorityRef => ({
  authority: 'closure:atlas-target',
  id: locator.kind + ':' + locator.id,
  ...(locator.source.revision ? { revision: locator.source.revision } : {}),
  payload: { kind: locator.kind, id: locator.id, source: locator.source },
});

/** Parses a locator only. Actual source/work/member qualification is separate. */
export function parseAtlasBindingTarget(ref: AuthorityRef): AtlasBindingLocator | undefined {
  if (ref.authority !== 'closure:atlas-target') return undefined;
  const parsed = locatorSchema.safeParse(ref.payload);
  if (
    !parsed.success ||
    parsed.data.source.domain !== 'creative-field' ||
    parsed.data.source.sourceId !==
      (parsed.data.kind === 'location' ? 'asset_cards' : 'scene_graph') ||
    extractAtlasBindingTargetId(ref, parsed.data.kind) !== parsed.data.id ||
    stableStringify(reference(parsed.data)) !== stableStringify(ref)
  )
    return undefined;
  return parsed.data;
}

export interface AtlasBindingRead {
  workspace: AtlasWorkspace;
  workId: string;
  projectPath: string;
  assertCurrent(): Promise<void>;
}

/** Uses current IDs and the actual field observer, never title-to-ID matching. */
export async function readAtlasBindingCatalog(
  read: AtlasBindingRead,
  signal: AbortSignal,
  chargeNative?: () => void,
  search?: string,
) {
  signal.throwIfAborted();
  await read.assertCurrent();
  chargeNative?.();
  const raw = readNativeChapterProjectDocumentWithShaReadonly(read.projectPath);
  const cards = assetCardsSchema.parse(raw.doc.asset_cards ?? []);
  const graph = sceneGraphSchema.parse(raw.doc.scene_graph ?? {});
  const items: AtlasBindingChoice[] = [];
  let remaining = 30_000;
  const charge = () => {
    signal.throwIfAborted();
    chargeNative?.();
    if (--remaining < 0) throw new Error('atlas:binding-member-budget');
  };
  const source = (sourceId: 'asset_cards' | 'scene_graph'): SourceRef => {
    charge();
    const observation = observeSourceLive(
      read.projectPath,
      {
        work: { namespace: 'project', workId: read.workId, registryId: read.workspace.projectId },
        domain: 'creative-field',
        sourceId,
      },
      signal,
    );
    if (!observation.ok) throw new Error(`atlas:binding-${observation.errorKind}`);
    return observation.observation.ref;
  };
  const needle = search?.toLowerCase();
  const add = (
    kind: AtlasBindingLocator['kind'],
    id: string,
    title: string,
    ref: SourceRef,
    aliases?: unknown,
  ) => {
    charge();
    if (
      needle &&
      !title.toLowerCase().includes(needle) &&
      !id.toLowerCase().includes(needle) &&
      !(
        Array.isArray(aliases) &&
        aliases.some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
      )
    )
      return;
    items.push({ kind, id, title, ref: reference({ kind, id, source: ref }) });
  };
  const seen = new Set<string>();
  const cardSource = cards.length ? source('asset_cards') : undefined;
  for (const [index, card] of cards.entries()) {
    charge();
    if (seen.has('location:' + card.id)) throw new Error('atlas:duplicate-card-identity');
    seen.add('location:' + card.id);
    if (card.type === 'location' && card.status !== 'deprecated' && cardSource) {
      // Legacy root aliases are not part of the normalized card schema. Read
      // them from the same validated source, with query_story's ?? semantics.
      const original = needle
        ? (
            raw.doc.asset_cards as Array<{
              basics?: { aliases?: unknown } | null;
              aliases?: unknown;
            }>
          )[index]
        : undefined;
      add(
        'location',
        card.id,
        card.name,
        cardSource,
        original?.basics?.aliases ?? original?.aliases,
      );
    }
  }
  const sceneSource = graph.nodes.length ? source('scene_graph') : undefined;
  for (const scene of graph.nodes) {
    charge();
    if (seen.has('scene:' + scene.id)) throw new Error('atlas:duplicate-scene-identity');
    seen.add('scene:' + scene.id);
    if (sceneSource) add('scene', scene.id, scene.title ?? scene.id, sceneSource);
  }
  items.sort((a, b) => (a.ref.id < b.ref.id ? -1 : a.ref.id > b.ref.id ? 1 : 0));
  await read.assertCurrent();
  signal.throwIfAborted();
  return {
    items,
    sourceRevision: nativeSourceHash({ source: raw.source, atlas: read.workspace.revision }),
    mapRevision: read.workspace.revision,
  };
}

export async function readAtlasBindingPage(
  read: AtlasBindingRead,
  request: { search?: string; cursor?: string },
  signal: AbortSignal,
): Promise<AtlasBindingPage> {
  const catalog = await readAtlasBindingCatalog(read, signal, undefined, request.search);
  let after = '';
  if (request.cursor) {
    const cursor = z
      .object({ sourceRevision: z.string(), search: z.string(), after: z.string() })
      .strict()
      .parse(JSON.parse(request.cursor));
    if (
      cursor.sourceRevision !== catalog.sourceRevision ||
      cursor.search !== (request.search ?? '')
    )
      throw new Error('atlas:binding-page-stale');
    after = cursor.after;
  }
  const selected = catalog.items.filter((item) => item.ref.id > after);
  const items = selected.slice(0, 256),
    more = selected.length > items.length;
  return {
    sourceRevision: catalog.sourceRevision,
    mapRevision: catalog.mapRevision,
    items,
    completeness: more ? 'incomplete' : 'complete',
    ...(more
      ? {
          nextCursor: JSON.stringify({
            sourceRevision: catalog.sourceRevision,
            search: request.search ?? '',
            after: items[items.length - 1].ref.id,
          }),
        }
      : {}),
  };
}

export async function resolveAtlasEntry(
  read: AtlasBindingRead,
  request: { requestId: string; target: AtlasEntryTarget },
  signal: AbortSignal,
): Promise<AtlasEntryResolution> {
  const catalog = await readAtlasBindingCatalog(read, signal);
  const kind = request.target.kind === 'location-card' ? 'location' : 'scene';
  const id =
    request.target.kind === 'location-card'
      ? request.target.assetCardId
      : request.target.actualsceneId;
  const exists = catalog.items.some((item) => item.kind === kind && item.id === id);
  const objects = new Set<string>();
  if (exists) {
    if (kind === 'location')
      for (const object of Object.values(read.workspace.objects)) {
        signal.throwIfAborted();
        if (object.locationId === id) objects.add(object.objectId);
      }
    for (const binding of Object.values(read.workspace.bindings)) {
      signal.throwIfAborted();
      const target = parseAtlasBindingTarget(binding.target);
      const targetId = extractAtlasBindingTargetId(binding, kind);
      if (
        binding.targetKind === kind &&
        target?.kind === kind &&
        targetId === id &&
        target.source.work.namespace === 'project' &&
        target.source.work.registryId === read.workspace.projectId &&
        target.source.work.workId === read.workId
      )
        objects.add(binding.objectId);
    }
  }
  const matches: AtlasEntryResolution['matches'] = [];
  for (const feature of Object.values(read.workspace.features)) {
    signal.throwIfAborted();
    if (
      !feature.objectId ||
      !objects.has(feature.objectId) ||
      !Object.hasOwn(read.workspace.objects, feature.objectId) ||
      !Object.hasOwn(read.workspace.maps, feature.mapId)
    )
      continue;
    const object = read.workspace.objects[feature.objectId],
      map = read.workspace.maps[feature.mapId];
    const floorId = feature.floorId ?? object.floorId ?? map.floorId;
    matches.push({
      mapId: map.mapId,
      objectId: object.objectId,
      featureId: feature.featureId,
      ...(floorId ? { floorId } : {}),
    });
  }
  await read.assertCurrent();
  signal.throwIfAborted();
  return {
    requestId: request.requestId,
    target: request.target,
    sourceRevision: catalog.sourceRevision,
    mapRevision: catalog.mapRevision,
    status: !exists
      ? 'missing'
      : !matches.length
        ? 'unmapped'
        : matches.length > 1
          ? 'ambiguous'
          : 'ready',
    matches,
  };
}

export interface AtlasLocationAutoBindSuggestion {
  locationId: string;
  locationName: string;
  objectId: string;
  objectTitle: string;
  suggestedBindingId: string;
  matchReason: 'exact-id' | 'exact-title' | 'alias';
}

export interface AtlasLocationBindingSuggestionReport {
  suggestions: AtlasLocationAutoBindSuggestion[];
  alreadyBoundLocationIds: string[];
  unboundLocationCardIds: string[];
  unboundObjectIds: string[];
}

function normalizeBindingLabel(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

/**
 * Pure read-only matcher proposing unambiguous Location Card <-> Atlas object bindings
 * for explicit author/agent application without touching existing strict `resolveAtlasEntry` read invariants.
 */
export function suggestAtlasLocationBindings(
  workspace: AtlasWorkspace,
  rawCards: readonly unknown[],
  workId?: string,
): AtlasLocationBindingSuggestionReport {
  const parsedCards = assetCardsSchema.safeParse(rawCards);
  const cards = parsedCards.success ? parsedCards.data : [];
  const locationCards = cards.filter((c) => c.type === 'location' && c.status !== 'deprecated');

  const boundLocationIds = new Set<string>();
  const boundObjectIds = new Set<string>();
  for (const obj of Object.values(workspace.objects)) {
    if (obj.locationId) {
      boundLocationIds.add(obj.locationId);
      boundObjectIds.add(obj.objectId);
    }
  }
  for (const binding of Object.values(workspace.bindings)) {
    if (binding.targetKind !== 'location') continue;
    boundObjectIds.add(binding.objectId);
    const extractedId = extractAtlasBindingTargetId(binding, 'location');
    if (!extractedId) continue;
    if (binding.target.authority === 'closure:atlas-target') {
      const parsedTarget = parseAtlasBindingTarget(binding.target);
      if (
        parsedTarget?.kind === 'location' &&
        parsedTarget.source.work.namespace === 'project' &&
        parsedTarget.source.work.registryId === workspace.projectId &&
        (!workId || parsedTarget.source.work.workId === workId)
      ) {
        boundLocationIds.add(extractedId);
      }
    } else {
      // Legacy bare-ID or prefixed non-archive binding: recognize via single-source extractor.
      boundLocationIds.add(extractedId);
    }
  }

  const unboundCards = locationCards.filter((card) => !boundLocationIds.has(card.id));
  const unboundObjects = Object.values(workspace.objects).filter(
    (obj) => !boundObjectIds.has(obj.objectId),
  );

  const suggestions: AtlasLocationAutoBindSuggestion[] = [];
  const matchedCardIds = new Set<string>();
  const matchedObjectIds = new Set<string>();

  const rawById = new Map<string, Record<string, unknown>>();
  for (const raw of rawCards) {
    if (
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      typeof (raw as { id?: unknown }).id === 'string'
    ) {
      rawById.set((raw as { id: string }).id, raw as Record<string, unknown>);
    }
  }

  const reserve = (
    card: (typeof unboundCards)[number],
    obj: (typeof unboundObjects)[number],
    matchReason: AtlasLocationAutoBindSuggestion['matchReason'],
  ) => {
    matchedCardIds.add(card.id);
    matchedObjectIds.add(obj.objectId);
    suggestions.push({
      locationId: card.id,
      locationName: card.name,
      objectId: obj.objectId,
      objectTitle: obj.title,
      suggestedBindingId: `auto-bind:${obj.objectId}:${card.id}`,
      matchReason,
    });
  };

  // Pass 1: exact ID match (card.id === object.objectId)
  for (const card of unboundCards) {
    if (matchedCardIds.has(card.id)) continue;
    const obj = unboundObjects.find(
      (o) => !matchedObjectIds.has(o.objectId) && o.objectId === card.id,
    );
    if (obj) reserve(card, obj, 'exact-id');
  }

  // Pass 2: unique exact normalized name <-> title match
  for (const card of unboundCards) {
    if (matchedCardIds.has(card.id)) continue;
    const normName = normalizeBindingLabel(card.name);
    if (!normName) continue;
    const candidates = unboundObjects.filter(
      (o) => !matchedObjectIds.has(o.objectId) && normalizeBindingLabel(o.title) === normName,
    );
    if (candidates.length === 1) reserve(card, candidates[0], 'exact-title');
  }

  // Pass 3: unique alias match
  for (const card of unboundCards) {
    if (matchedCardIds.has(card.id)) continue;
    const raw = rawById.get(card.id);
    const basicsAliases =
      raw?.basics && typeof raw.basics === 'object' && !Array.isArray(raw.basics)
        ? (raw.basics as { aliases?: unknown }).aliases
        : undefined;
    const aliasPool = [
      ...(Array.isArray(basicsAliases) ? basicsAliases : []),
      ...(Array.isArray(raw?.aliases) ? raw.aliases : []),
    ]
      .map(normalizeBindingLabel)
      .filter(Boolean);
    if (!aliasPool.length) continue;
    const candidates = unboundObjects.filter(
      (o) =>
        !matchedObjectIds.has(o.objectId) && aliasPool.includes(normalizeBindingLabel(o.title)),
    );
    if (candidates.length === 1) reserve(card, candidates[0], 'alias');
  }

  return {
    suggestions,
    alreadyBoundLocationIds: [...boundLocationIds].sort(),
    unboundLocationCardIds: unboundCards.filter((c) => !matchedCardIds.has(c.id)).map((c) => c.id),
    unboundObjectIds: unboundObjects
      .filter((o) => !matchedObjectIds.has(o.objectId))
      .map((o) => o.objectId),
  };
}
