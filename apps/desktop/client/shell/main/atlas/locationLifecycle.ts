import { z } from 'zod';
import {
  assetCardSchema,
  assetCardsSchema,
  assetCardActionSchema,
  applyAssetCardActions,
} from '@closure/shared-contracts';
import {
  extractAtlasBindingTargetId,
  makeAtlasCommand,
  isId,
  ownValue,
  readAtlasDocument,
  stableStringify,
  type AtlasCommand,
  type AtlasDelta,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import type { AtlasBindingChoice } from '@closure/shared-contracts/contracts/atlas-workspace';
import { bootstrapAtlasWorkspace, type BootstrapAtlasWorkspaceResult } from './agentActions';
import {
  parseAtlasBindingTarget,
  readAtlasBindingCatalog,
  suggestAtlasLocationBindings,
  type AtlasBindingRead,
  type AtlasLocationAutoBindSuggestion,
} from './bindingTargets';
import {
  nativeConsumedFileStateSchema,
  readNativeConsumedFile,
} from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../runtime/nativeChapterSourceReceipt';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import path from 'node:path';

const id = z.string().refine(isId, 'A supported Atlas identity is required.');
const basis = {
  operationId: id,
  baseRevision: z.number().int().nonnegative(),
  source: nativeConsumedFileStateSchema,
};
const locationCard = assetCardSchema.refine(
  (card) => card.type === 'location' && card.status !== 'deprecated' && isId(card.id),
  'An available canonical Atlas location is required.',
);
const editableLocationCard = assetCardSchema.refine(
  (card) => card.type === 'location' && isId(card.id),
  'A canonical location card is required.',
);
/** Main HUMAN AUTHOR input only; no model approval or generic field-write port. */
export const atlasLocationLifecycleRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...basis,
      kind: z.literal('create-bind'),
      card: locationCard,
      objectId: id,
      bindingId: id,
      relationKind: z.string().min(1).max(256),
    })
    .strict(),
  z.object({ ...basis, kind: z.literal('merge'), oldId: id, survivorId: id }).strict(),
  z.object({ ...basis, kind: z.literal('delete'), locationId: id }).strict(),
  z
    .object({
      ...basis,
      kind: z.literal('restore'),
      deleteOperationId: id,
      deleteReceiptId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      ...basis,
      kind: z.literal('resume'),
      previousOperationId: id,
      cardReceiptId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      ...basis,
      kind: z.literal('replace-card'),
      locationId: id,
      card: editableLocationCard,
    })
    .strict(),
  z.object({ ...basis, kind: z.literal('create-card'), card: editableLocationCard }).strict(),
  z
    .object({ ...basis, kind: z.literal('copy-card'), sourceLocationId: id, newLocationId: id })
    .strict(),
]);
export type AtlasLocationLifecycleRequest = z.infer<typeof atlasLocationLifecycleRequestSchema>;
/** Input-only HUMAN card intent. Main/renderer supplies the opaque authored
 * revision, never a file fingerprint, receipt authority or approval flag. */
export const atlasLocationCardAuthorRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      operationId: id,
      baseRevision: basis.baseRevision,
      sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
      kind: z.literal('replace-card'),
      locationId: id,
      card: editableLocationCard,
    })
    .strict(),
  z
    .object({
      operationId: id,
      baseRevision: basis.baseRevision,
      sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
      kind: z.literal('create-card'),
      card: editableLocationCard,
    })
    .strict(),
  z
    .object({
      operationId: id,
      baseRevision: basis.baseRevision,
      sourceRevision: z.string().regex(/^[a-f0-9]{64}$/),
      kind: z.literal('copy-card'),
      sourceLocationId: id,
      newLocationId: id,
    })
    .strict(),
]);
export type AtlasLocationCardAuthorRequest = z.infer<typeof atlasLocationCardAuthorRequestSchema>;
export const atlasLocationCardPlanSchema = z
  .object({
    before: assetCardsSchema,
    after: assetCardsSchema,
    actions: z.array(assetCardActionSchema).max(2),
    cardIds: z.array(id).min(1).max(2),
    replacement: z
      .object({ locationId: id, before: editableLocationCard, after: editableLocationCard })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const replacement = plan.replacement;
    if (!replacement) {
      if (!plan.actions.length)
        ctx.addIssue({ code: 'custom', message: 'A bounded card action is required.' });
      return;
    }
    if (
      plan.actions.length ||
      plan.cardIds.length !== 1 ||
      plan.cardIds[0] !== replacement.locationId ||
      replacement.before.id !== replacement.locationId ||
      replacement.after.id !== replacement.locationId ||
      stableStringify(plan.before.find((card) => card.id === replacement.locationId)) !==
        stableStringify(replacement.before) ||
      stableStringify(plan.after.find((card) => card.id === replacement.locationId)) !==
        stableStringify(replacement.after)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'An exact same-ID full-card replacement is required.',
      });
    }
  });
export type AtlasLocationCardPlan = z.infer<typeof atlasLocationCardPlanSchema>;

/** Uses the existing bounded projector. Missing/duplicate identities are errors,
 * rather than its deliberately idempotent add/remove backstops. */
export function projectAtlasLocationCards(
  cards: z.infer<typeof assetCardsSchema>,
  request: Exclude<AtlasLocationLifecycleRequest, { kind: 'resume' }>,
  restored?: z.infer<typeof assetCardSchema>,
): AtlasLocationCardPlan {
  if (cards.length > 30_000) throw new Error('atlas:location-member-budget');
  if (new Set(cards.map((card) => card.id)).size !== cards.length)
    throw new Error('atlas:duplicate-card-identity');
  const available = (id: string) => {
    const card = cards.find((card) => card.id === id);
    if (!card || card.type !== 'location' || card.status === 'deprecated')
      throw new Error('atlas:location-unavailable');
    return card;
  };
  const editable = (id: string) => {
    const card = cards.find((card) => card.id === id);
    if (!card || card.type !== 'location') throw new Error('atlas:location-unavailable');
    return card;
  };
  if (request.kind === 'replace-card') {
    const before = editable(request.locationId);
    if (request.card.id !== before.id || request.card.type !== before.type)
      throw new Error('atlas:location-replacement-identity-mismatch');
    // A full replacement deliberately removes omitted optional fields. A shallow
    // update_card patch would keep them. Every other actual array member stays.
    return atlasLocationCardPlanSchema.parse({
      before: cards,
      after: cards.map((card) => (card.id === before.id ? request.card : card)),
      actions: [],
      cardIds: [before.id],
      replacement: { locationId: before.id, before, after: request.card },
    });
  }
  let actions: z.infer<typeof assetCardActionSchema>[], cardIds: string[];
  if (request.kind === 'copy-card') {
    const source = editable(request.sourceLocationId);
    if (cards.some((card) => card.id === request.newLocationId))
      throw new Error('atlas:location-id-in-use');
    actions = [{ op: 'add_card', card: { ...source, id: request.newLocationId } }];
    cardIds = [source.id, request.newLocationId];
  } else if (
    request.kind === 'create-bind' ||
    request.kind === 'create-card' ||
    request.kind === 'restore'
  ) {
    const card = request.kind === 'restore' ? restored : request.card;
    if (!card || card.type !== 'location' || cards.some((value) => value.id === card.id))
      throw new Error('atlas:location-id-in-use');
    actions = [{ op: 'add_card', card }];
    cardIds = [card.id];
  } else if (request.kind === 'merge') {
    if (request.oldId === request.survivorId) throw new Error('atlas:same-location');
    available(request.oldId);
    available(request.survivorId);
    actions = [{ op: 'remove_card', cardId: request.oldId }];
    cardIds = [request.oldId, request.survivorId];
  } else {
    available(request.locationId);
    actions = [{ op: 'remove_card', cardId: request.locationId }];
    cardIds = [request.locationId];
  }
  const after = applyAssetCardActions(cards, actions);
  if (after.length > 30_000) throw new Error('atlas:location-member-budget');
  return atlasLocationCardPlanSchema.parse({ before: cards, after, actions, cardIds });
}

export type AtlasLocationMapRequest =
  | { kind: 'bind'; objectId: string; locationId: string; bindingId: string; relationKind: string }
  | { kind: 'merge'; oldId: string; survivorId: string }
  | { kind: 'requalify'; locationId: string };
export interface AtlasLocationMapIdentity {
  operationId: string;
  actorId: string;
  baseRevision: number;
}
export interface AtlasLocationReferences {
  locationId: string;
  objectIds: string[];
  bindingIds: string[];
  status: 'available' | 'unavailable';
  target?: AtlasBindingChoice;
}
export interface AtlasLocationInspection {
  projectId: string;
  workId: string;
  sourceRevision: string;
  mapRevision: number;
  references: AtlasLocationReferences[];
  unqualifiedBindingIds: string[];
}
export type AtlasLocationMapPreparation =
  | {
      status: 'ready';
      projectId: string;
      workId: string;
      sourceRevision: string;
      mapRevision: number;
      command: AtlasCommand;
    }
  | {
      status: 'conflict';
      mapRevision: number;
      reason:
        | 'map-revision-changed'
        | 'location-unavailable'
        | 'object-missing'
        | 'location-already-bound'
        | 'binding-id-in-use'
        | 'same-location';
    };

function localLocationTarget(
  read: Pick<AtlasBindingRead, 'workspace' | 'workId'>,
  ref: Parameters<typeof parseAtlasBindingTarget>[0],
) {
  const target = parseAtlasBindingTarget(ref);
  if (!target || target.kind !== 'location') return undefined;
  const targetId = extractAtlasBindingTargetId(ref, 'location');
  return targetId === target.id &&
    target.source.work.namespace === 'project' &&
    target.source.work.registryId === read.workspace.projectId &&
    target.source.work.workId === read.workId
    ? target
    : undefined;
}

/** Derived current catalog/reference state. Missing/deprecated cards never erase
 * durable map identities, and foreign/unrecognized references are not repaired. */
export async function inspectAtlasLocationReferences(
  read: AtlasBindingRead,
  signal: AbortSignal,
): Promise<AtlasLocationInspection> {
  const catalog = await readAtlasBindingCatalog(read, signal);
  const locations = new Map(
    catalog.items.filter((item) => item.kind === 'location').map((item) => [item.id, item]),
  );
  const references = new Map<string, AtlasLocationReferences>();
  const entry = (id: string) => {
    let value = references.get(id);
    if (!value) {
      const target = locations.get(id);
      value = {
        locationId: id,
        objectIds: [],
        bindingIds: [],
        status: target ? 'available' : 'unavailable',
        ...(target ? { target } : {}),
      };
      references.set(id, value);
    }
    return value;
  };
  for (const object of Object.values(read.workspace.objects)) {
    signal.throwIfAborted();
    if (object.locationId) entry(object.locationId).objectIds.push(object.objectId);
  }
  const unqualifiedBindingIds: string[] = [];
  for (const binding of Object.values(read.workspace.bindings)) {
    signal.throwIfAborted();
    if (binding.targetKind !== 'location') continue;
    const target = localLocationTarget(read, binding.target);
    if (target) entry(target.id).bindingIds.push(binding.bindingId);
    else unqualifiedBindingIds.push(binding.bindingId);
  }
  await read.assertCurrent();
  signal.throwIfAborted();
  return {
    projectId: read.workspace.projectId,
    workId: read.workId,
    sourceRevision: catalog.sourceRevision,
    mapRevision: catalog.mapRevision,
    references: [...references.values()].sort((a, b) => a.locationId.localeCompare(b.locationId)),
    unqualifiedBindingIds,
  };
}

/** Read-only preparation. The native lifecycle retains the original map base
 * and qualifies its receipt/source again in queued and final effect guards. */
export async function prepareAtlasLocationMapChange(
  read: AtlasBindingRead,
  identity: AtlasLocationMapIdentity,
  request: AtlasLocationMapRequest,
  signal: AbortSignal,
): Promise<AtlasLocationMapPreparation> {
  const catalog = await readAtlasBindingCatalog(read, signal);
  const result = projectAtlasLocationMap(
    read.workspace,
    read.workId,
    identity,
    request,
    catalog.items,
  );
  await read.assertCurrent();
  signal.throwIfAborted();
  return result.status === 'ready' ? { ...result, sourceRevision: catalog.sourceRevision } : result;
}

/** The native stage reuses this exact projection against its retained Atlas base
 * and genuine post-card catalog reference; it does not choose a newer map. */
export function projectAtlasLocationMap(
  workspace: AtlasWorkspace,
  workId: string,
  identity: AtlasLocationMapIdentity,
  request: AtlasLocationMapRequest,
  choices: AtlasBindingChoice[],
): AtlasLocationMapPreparation {
  if (Object.keys(workspace.objects).length + Object.keys(workspace.bindings).length > 30_000)
    throw new Error('atlas:location-member-budget');
  const read = { workspace, workId };
  const conflict = (
    reason: Extract<AtlasLocationMapPreparation, { status: 'conflict' }>['reason'],
  ): AtlasLocationMapPreparation => ({
    status: 'conflict',
    mapRevision: workspace.revision,
    reason,
  });
  if (identity.baseRevision !== workspace.revision) return conflict('map-revision-changed');
  if (request.kind === 'merge' && request.oldId === request.survivorId)
    return conflict('same-location');
  const locationId = request.kind === 'merge' ? request.survivorId : request.locationId;
  const choice = choices.find((item) => item.kind === 'location' && item.id === locationId);
  if (!choice) return conflict('location-unavailable');
  const deltas: AtlasDelta[] = [];
  if (request.kind === 'bind') {
    const object = ownValue(workspace.objects, request.objectId);
    if (!object) return conflict('object-missing');
    if (object.locationId && object.locationId !== locationId)
      return conflict('location-already-bound');
    if (ownValue(workspace.bindings, request.bindingId)) return conflict('binding-id-in-use');
    deltas.push(
      { op: 'put', collection: 'objects', id: object.objectId, value: { ...object, locationId } },
      {
        op: 'put',
        collection: 'bindings',
        id: request.bindingId,
        value: {
          bindingId: request.bindingId,
          version: 0,
          objectId: object.objectId,
          targetKind: 'location',
          target: choice.ref,
          relationKind: request.relationKind,
        },
      },
    );
  } else {
    if (request.kind === 'merge')
      for (const object of Object.values(workspace.objects)) {
        if (object.locationId === request.oldId)
          deltas.push({
            op: 'put',
            collection: 'objects',
            id: object.objectId,
            value: { ...object, locationId: request.survivorId },
          });
      }
    const fromId = request.kind === 'merge' ? request.oldId : request.locationId;
    for (const binding of Object.values(workspace.bindings)) {
      if (
        binding.targetKind !== 'location' ||
        localLocationTarget(read, binding.target)?.id !== fromId
      )
        continue;
      if (stableStringify(binding.target) !== stableStringify(choice.ref))
        deltas.push({
          op: 'put',
          collection: 'bindings',
          id: binding.bindingId,
          value: { ...binding, target: choice.ref },
        });
    }
  }
  const command = makeAtlasCommand(
    workspace,
    {
      operationId: identity.operationId,
      projectId: workspace.projectId,
      actor: { id: identity.actorId, kind: 'author' },
    },
    deltas,
    'design_revision',
  );
  return {
    status: 'ready',
    projectId: workspace.projectId,
    workId: read.workId,
    sourceRevision: '',
    mapRevision: workspace.revision,
    command,
  };
}

/**
 * Gracefully handles missing `maps/atlas.json` during location lifecycle checks or initialization:
 * returns existing workspace if present, bootstraps a valid revision-1 workspace when
 * `bootstrapIfMissing` is true, or reports `{ status: 'missing' }` cleanly instead of crashing.
 */
export async function readOrBootstrapLocationAtlasWorkspace(input: {
  projectPath: string;
  projectId: string;
  actorId: string;
  actorKind?: 'ai' | 'author';
  bootstrapIfMissing?: boolean;
  title?: string;
  operationId?: string;
  domainId?: string;
  frameId?: string;
  mapId?: string;
  layerId?: string;
}): Promise<
  | { status: 'present'; workspace: AtlasWorkspace }
  | { status: 'missing'; workspace: null }
  | Extract<BootstrapAtlasWorkspaceResult, { status: 'bootstrapped' | 'already-exists' }>
> {
  const atlasPath = path.join(input.projectPath, 'maps', 'atlas.json');
  const current = readNativeConsumedFile(atlasPath, input.projectPath);
  if (current.bytes !== null) {
    const parsed = readAtlasDocument(current.bytes.toString('utf-8'), input.projectId);
    if (parsed.status !== 'ok') {
      throw new Error(`atlas-location:corrupt-workspace:${parsed.status}`);
    }
    return { status: 'present', workspace: parsed.workspace };
  }
  if (!input.bootstrapIfMissing) {
    return { status: 'missing', workspace: null };
  }
  return bootstrapAtlasWorkspace({
    projectPath: input.projectPath,
    projectId: input.projectId,
    actorId: input.actorId,
    actorKind: input.actorKind,
    operationId: input.operationId,
    title: input.title,
    domainId: input.domainId,
    frameId: input.frameId,
    mapId: input.mapId,
    layerId: input.layerId,
  });
}

export interface LocationAtlasAutoSyncPlan {
  status: 'ready' | 'no-suggestions' | 'conflict';
  reason?: 'map-revision-changed';
  projectId: string;
  workId: string;
  sourceRevision?: string;
  mapRevision: number;
  suggestions: AtlasLocationAutoBindSuggestion[];
  command?: AtlasCommand;
}

/**
 * Computes unambiguous Location Card <-> Atlas object binding commands using
 * `suggestAtlasLocationBindings` + strict `readAtlasBindingCatalog` target refs.
 * Preserves existing bound objects and never weakens strict native `create-bind`.
 */
export async function planLocationAtlasAutoSync(
  read: AtlasBindingRead,
  identity: AtlasLocationMapIdentity,
  options: {
    relationKind?: string;
    objectIds?: readonly string[];
    locationIds?: readonly string[];
  } = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<LocationAtlasAutoSyncPlan> {
  if (identity.baseRevision !== read.workspace.revision) {
    return {
      status: 'conflict',
      reason: 'map-revision-changed',
      projectId: read.workspace.projectId,
      workId: read.workId,
      mapRevision: read.workspace.revision,
      suggestions: [],
    };
  }
  const catalog = await readAtlasBindingCatalog(read, signal);
  const rawDoc = readNativeChapterProjectDocumentWithShaReadonly(read.projectPath);
  const rawCards = Array.isArray(rawDoc.doc.asset_cards) ? rawDoc.doc.asset_cards : [];
  const report = suggestAtlasLocationBindings(read.workspace, rawCards, read.workId);
  const relationKind = options.relationKind ?? 'located-at';
  const objFilter = options.objectIds ? new Set(options.objectIds) : null;
  const locFilter = options.locationIds ? new Set(options.locationIds) : null;

  const chosen = report.suggestions.filter(
    (s) => (!objFilter || objFilter.has(s.objectId)) && (!locFilter || locFilter.has(s.locationId)),
  );

  const deltas: AtlasDelta[] = [];
  const appliedSuggestions: AtlasLocationAutoBindSuggestion[] = [];
  const choiceByLocation = new Map(
    catalog.items.filter((item) => item.kind === 'location').map((item) => [item.id, item]),
  );

  for (const s of chosen) {
    const obj = ownValue(read.workspace.objects, s.objectId);
    const choice = choiceByLocation.get(s.locationId);
    if (
      !obj ||
      obj.locationId ||
      !choice ||
      ownValue(read.workspace.bindings, s.suggestedBindingId)
    )
      continue;
    deltas.push(
      {
        op: 'put',
        collection: 'objects',
        id: obj.objectId,
        value: { ...obj, locationId: s.locationId },
      },
      {
        op: 'put',
        collection: 'bindings',
        id: s.suggestedBindingId,
        value: {
          bindingId: s.suggestedBindingId,
          version: 0,
          objectId: obj.objectId,
          targetKind: 'location',
          target: choice.ref,
          relationKind,
        },
      },
    );
    appliedSuggestions.push(s);
  }

  await read.assertCurrent();
  signal.throwIfAborted();
  if (!deltas.length) {
    return {
      status: 'no-suggestions',
      projectId: read.workspace.projectId,
      workId: read.workId,
      sourceRevision: catalog.sourceRevision,
      mapRevision: read.workspace.revision,
      suggestions: [],
    };
  }
  const command = makeAtlasCommand(
    read.workspace,
    {
      operationId: identity.operationId,
      projectId: read.workspace.projectId,
      actor: { id: identity.actorId, kind: 'author' },
    },
    deltas,
    'design_revision',
  );
  return {
    status: 'ready',
    projectId: read.workspace.projectId,
    workId: read.workId,
    sourceRevision: catalog.sourceRevision,
    mapRevision: read.workspace.revision,
    suggestions: appliedSuggestions,
    command,
  };
}

export interface LocationCardChangeAtlasSuggestionResult {
  hasAtlas: boolean;
  mapRevision: number;
  suggestions: AtlasLocationAutoBindSuggestion[];
  alreadyBoundLocationIds: string[];
  unboundLocationCardIds: string[];
  unboundObjectIds: string[];
  /** Creator-friendly non-blocking prompt when bindable or unmapped locations are detected. */
  promptMessage?: string;
}

/**
 * Post-change read-only inspection after `asset_cards(location)` updates:
 * checks `<project>/maps/atlas.json` safely and produces unambiguous auto-bind suggestions
 * plus unmapped location card IDs for UI hints/one-click binding.
 * Never throws or blocks when a project has no Atlas yet.
 */
export function inspectLocationCardChangesForAtlas(
  projectPath: string,
  rawCards: readonly unknown[],
  options?: { projectId?: string; workId?: string },
): LocationCardChangeAtlasSuggestionResult {
  const root = path.resolve(projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);

  const parsedCards = assetCardsSchema.safeParse(rawCards);
  const activeLocationIds = parsedCards.success
    ? parsedCards.data
        .filter((c) => c.type === 'location' && c.status !== 'deprecated')
        .map((c) => c.id)
    : [];

  const current = readNativeConsumedFile(atlasPath, root);
  if (current.bytes === null) {
    return {
      hasAtlas: false,
      mapRevision: 0,
      suggestions: [],
      alreadyBoundLocationIds: [],
      unboundLocationCardIds: activeLocationIds,
      unboundObjectIds: [],
    };
  }

  const parsed = readAtlasDocument(current.bytes.toString('utf-8'), options?.projectId);
  if (parsed.status !== 'ok') {
    return {
      hasAtlas: false,
      mapRevision: 0,
      suggestions: [],
      alreadyBoundLocationIds: [],
      unboundLocationCardIds: activeLocationIds,
      unboundObjectIds: [],
    };
  }

  const report = suggestAtlasLocationBindings(parsed.workspace, rawCards, options?.workId);
  let promptMessage: string | undefined;
  if (report.suggestions.length > 0 && report.unboundLocationCardIds.length > 0) {
    promptMessage = `发现 ${report.suggestions.length} 处地点卡可一键自动绑定现有地图节点，另有 ${report.unboundLocationCardIds.length} 处地点尚未落图。`;
  } else if (report.suggestions.length > 0) {
    promptMessage = `发现 ${report.suggestions.length} 处地点卡与地图节点匹配（如「${report.suggestions[0]!.locationName}」），可一键自动绑定。`;
  } else if (report.unboundLocationCardIds.length > 0) {
    promptMessage = `当前有 ${report.unboundLocationCardIds.length} 处地点设定卡尚未摆上世界图册，可随时一键落图。`;
  }

  return {
    hasAtlas: true,
    mapRevision: parsed.workspace.revision,
    suggestions: report.suggestions,
    alreadyBoundLocationIds: report.alreadyBoundLocationIds,
    unboundLocationCardIds: report.unboundLocationCardIds,
    unboundObjectIds: report.unboundObjectIds,
    ...(promptMessage ? { promptMessage } : {}),
  };
}
