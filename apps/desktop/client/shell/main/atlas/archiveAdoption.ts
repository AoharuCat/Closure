import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  cloneJson,
  collectionNames,
  idFields,
  importAtlasArchive,
  isId,
  jsonDiagnostics,
  ownValue,
  readAtlasDocument,
  stableStringify,
  GEOGRAPHY_GENERATOR_VERSION,
  type AtlasCommand,
  type AtlasDelta,
  type AtlasWorkspace,
  type AuthorityRef,
  type Condition,
  type CollectionName,
  type Diagnostic,
  type Entity,
  type NamespacedExtension,
  type WorkspaceExtensionChange,
} from '@closure/shared-contracts/atlas';
import type { AtlasArchiveOpenResult } from '@closure/creative-domains/atlas/fileIo';
import { decodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';
import {
  assertAtlasFileCapture,
  qualifyAtlasImage,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';
import type { AtlasNativeDelivery } from './nativeActions';

const id = z.string().refine(isId),
  revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const atlasArchiveRequestSchema = z
  .object({
    operationId: id,
    previewId: id,
    baseRevision: revision,
    namespaces: z
      .array(
        z
          .object({
            namespace: z.string().max(128),
            schemaVersion: z.number().int().positive(),
            choice: z.enum(['source', 'target']),
          })
          .strict(),
      )
      .max(256)
      .optional(),
    mapping: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('same-project'), sourceRevision: revision }).strict(),
      z
        .object({
          kind: z.literal('copy-spatial'),
          sourceRevision: revision,
          locations: z
            .array(z.object({ sourceId: id, targetId: id.nullable() }).strict())
            .max(16_384),
          bindings: z
            .array(
              z.union([
                z
                  .object({ sourceId: id, targetKind: z.enum(['location', 'scene']), targetId: id })
                  .strict(),
                z.object({ sourceId: id, unbound: z.literal(true) }).strict(),
              ]),
            )
            .max(16_384),
          authorities: z
            .array(z.object({ slotId: id, choiceId: z.literal('unbound') }).strict())
            .max(16_384)
            .optional(),
        })
        .strict(),
    ]),
  })
  .strict();
export type AtlasArchiveRequest = z.infer<typeof atlasArchiveRequestSchema>;
export type AtlasArchiveDelivery =
  AtlasNativeDelivery | { status: 'needs-mapping' | 'rejected'; diagnostics: Diagnostic[] };
export interface AtlasArchivePreview {
  previewId: string;
  capture: AtlasFileCapture;
  archive: Extract<AtlasArchiveOpenResult, { decoded: unknown }>;
}
export interface AtlasArchiveTarget {
  kind: 'location' | 'scene';
  id: string;
  ref: AuthorityRef;
}
export interface AtlasArchiveAsset {
  assetId: string;
  bytesBase64: string;
  width: number;
  height: number;
}
export const atlasArchiveDiscoverySchema = z
  .object({
    previewId: id,
    baseRevision: revision,
    section: z.enum(['slots', 'options']),
    cursor: z.string().max(2048).optional(),
  })
  .strict();
export type AtlasArchiveDiscoveryRequest = z.infer<typeof atlasArchiveDiscoverySchema>;
export type AtlasArchiveMappingItem =
  | { kind: 'authority'; slotId: string; slot: string; sourceId: string; choices: ['unbound'] }
  | { kind: 'location'; slotId: string; sourceId: string; choices: ['unbound', 'location'] }
  | { kind: 'binding'; slotId: string; sourceId: string; targetKind: string; choices: string[] }
  | {
      kind: 'namespace';
      slotId: string;
      namespace: string;
      schemaVersion: number;
      collision: boolean;
      choices: ('source' | 'target')[];
    }
  | { kind: 'option'; choiceId: string; targetKind: 'location' | 'scene'; targetId: string };
export interface AtlasArchiveMappingPage {
  status: 'ready';
  previewId: string;
  zipSha256: string;
  sourceProjectId: string;
  sourceRevision: number;
  baseRevision: number;
  mappingRevision: string;
  items: AtlasArchiveMappingItem[];
  completeness: 'complete' | 'incomplete';
  nextCursor?: string;
  diagnostics: Diagnostic[];
}
export interface AtlasArchivePayload {
  request: AtlasArchiveRequest;
  zipSha256: string;
  zipBase64: string;
  sourceProjectId: string;
  sourceRevision: number;
  source: AtlasWorkspace;
  targets: AtlasArchiveTarget[];
  assets: AtlasArchiveAsset[];
  diagnostics: Diagnostic[];
}
// This is an internal original payload, not an IPC workspace or proof operand.
// Its full bounded JSON is checked by the existing original's nativeSourceJson.
export const atlasArchivePayloadSchema = z.custom<AtlasArchivePayload>((v) => {
  if (!v || typeof v !== 'object') return false;
  const p = v as AtlasArchivePayload;
  return (
    atlasArchiveRequestSchema.safeParse(p.request).success &&
    /^[a-f0-9]{64}$/.test(p.zipSha256) &&
    p.sourceProjectId === p.source?.projectId &&
    p.sourceRevision === p.source?.revision &&
    readAtlasDocument(stableStringify(p.source), p.sourceProjectId).status === 'ok' &&
    Array.isArray(p.targets) &&
    Array.isArray(p.assets) &&
    Array.isArray(p.diagnostics)
  );
});
const hash = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const issue = (code: string, path: string, message: string): Diagnostic => ({
  code,
  path,
  message,
});
const record = (w: AtlasWorkspace, c: CollectionName) => w[c] as Record<string, Entity>;
const equal = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);
const body = (e: Entity) => {
  const { version: _version, ...rest } = e;
  return rest;
};

/** An imported history is input evidence for a preimage comparison only. It is
 * never inserted into local history, used as a receipt, or granted authority. */
function matchesSourceBase(
  source: AtlasWorkspace,
  collection: CollectionName,
  entityId: string,
  current: Entity,
): boolean {
  const deltas = source.history.flatMap((h) =>
    h.deltas.filter((d) => d.collection === collection && d.id === entityId),
  );
  const start = deltas.findIndex((d) => d.before !== null && equal(d.before, current));
  if (start < 0) return false;
  let value: Entity | null = current;
  for (const d of deltas.slice(start)) {
    if (!equal(d.before, value)) return false;
    value = d.after;
  }
  return equal(value, ownValue(record(source, collection), entityId) ?? null);
}

/** Only declared reference fields participate. Extension payloads from unknown
 * namespaces and arbitrary property strings remain exact source JSON. */
function visitArchiveRefs(
  workspace: AtlasWorkspace,
  visit: (ref: AuthorityRef, slot: string) => AuthorityRef,
) {
  const extensions = (values: NamespacedExtension[] | undefined, path: string) => {
    for (const [i, e] of (values ?? []).entries()) {
      if (e.schemaVersion !== 1) continue;
      const p = e.payload as unknown as Record<string, AuthorityRef | undefined>;
      const keys =
        e.namespace === 'closure:star'
          ? ['trajectoryRef', 'dockingRef', 'communicationRuleRef']
          : e.namespace === 'closure:backroom'
            ? ['entryRuleRef', 'stateRuleRef']
            : [];
      for (const key of keys) if (p[key]) p[key] = visit(p[key]!, `${path}/${i}/payload/${key}`);
      if (e.namespace === 'closure:backroom') {
        const transition = (
          e.payload as unknown as { transition?: { destinationRuleRef?: AuthorityRef } }
        ).transition;
        if (transition?.destinationRuleRef)
          transition.destinationRuleRef = visit(
            transition.destinationRuleRef,
            `${path}/${i}/payload/transition/destinationRuleRef`,
          );
      }
    }
  };
  const condition = (c: Condition, slot: string): void => {
    if (c.kind === 'all' || c.kind === 'any')
      c.conditions.forEach((child, i) => condition(child, `${slot}/conditions/${i}`));
    else if (c.kind === 'not') condition(c.condition, slot + '/condition');
    else if (c.kind === 'authority' || (c.kind === 'unsupported' && c.ref))
      c.ref = visit(c.ref!, slot + '/ref');
  };
  for (const collection of collectionNames)
    for (const [sourceId, entity] of Object.entries(record(workspace, collection))) {
      const slot = '/' + collection + '/' + sourceId.replace(/~/g, '~0').replace(/\//g, '~1'),
        e = entity as Entity & Record<string, unknown>;
      const arrays =
        collection === 'domains'
          ? ['ruleRefs']
          : collection === 'objects' || collection === 'connections'
            ? ['sourceRefs']
            : [];
      for (const field of arrays)
        if (Array.isArray(e[field]))
          e[field] = (e[field] as AuthorityRef[]).map((ref, i) =>
            visit(ref, `${slot}/${field}/${i}`),
          );
      const optional =
        collection === 'frames'
          ? ['timeRef', 'trajectoryRef']
          : collection === 'objects'
            ? ['validityRef', 'eventRef']
            : collection === 'connections'
              ? ['validityRef']
              : [];
      for (const field of optional)
        if (e[field]) e[field] = visit(e[field] as AuthorityRef, slot + '/' + field);
      if (collection === 'objects') {
        const p = workspace.objects[sourceId].placement;
        if (p?.timeRef) p.timeRef = visit(p.timeRef, slot + '/placement/timeRef');
      }
      if (collection === 'connections') {
        const c = workspace.connections[sourceId];
        if (c.destination.kind === 'rule')
          c.destination.ref = visit(c.destination.ref, slot + '/destination/ref');
        if (c.condition) condition(c.condition, slot + '/condition');
      }
      // Binding targets have their own closed real-target/unbound choices.
      extensions(entity.extensions, slot + '/extensions');
    }
  extensions(workspace.extensions, '/extensions');
}
const slotId = (slot: string) => 'archive-slot-' + hash(slot).slice(0, 48);
export function atlasArchiveAuthoritySlots(
  source: AtlasWorkspace,
): { slotId: string; slot: string; sourceId: string }[] {
  const slots: { slotId: string; slot: string; sourceId: string }[] = [];
  visitArchiveRefs(cloneJson(source), (ref, slot) => {
    slots.push({ slotId: slotId(slot), slot, sourceId: ref.id });
    return ref;
  });
  return slots;
}
function unbound(
  payload: AtlasArchivePayload,
  workId: string,
  slot: string,
  original: AuthorityRef,
): AuthorityRef {
  return {
    authority: 'closure:atlas-archive-unbound',
    id:
      'archive-unbound-' +
      hash(stableStringify([workId, payload.request.operationId, payload.zipSha256, slot])),
    payload: {
      schemaVersion: 1,
      targetWorkId: workId,
      operationId: payload.request.operationId,
      zipSha256: payload.zipSha256,
      sourceProjectId: payload.sourceProjectId,
      slot,
      original: cloneJson(
        original,
      ) as unknown as import('@closure/shared-contracts/atlas').JsonValue,
    },
  };
}
function opaqueDiagnostics(source: AtlasWorkspace): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const inspect = (values: NamespacedExtension[] | undefined, path: string) => {
    for (const [i, e] of (values ?? []).entries())
      if (
        !(
          e.schemaVersion === 1 &&
          ['closure:star', 'closure:backroom', 'closure:terrain-derived'].includes(e.namespace)
        )
      )
        if (diagnostics.length < 255)
          diagnostics.push(
            issue(
              'archive-extension-unresolved',
              `${path}.${i}`,
              'Opaque namespace payload is retained exactly; its reference semantics remain unresolved.',
            ),
          );
        else if (diagnostics.length === 255)
          diagnostics.push(
            issue(
              'archive-extension-diagnostics-bounded',
              'extensions',
              'Additional opaque namespaces also retain unresolved semantics; complete original data remains in the native archive original.',
            ),
          );
  };
  inspect(source.extensions, 'extensions');
  for (const collection of collectionNames)
    for (const [id, entity] of Object.entries(record(source, collection)))
      inspect(entity.extensions, collection + '.' + id + '.extensions');
  return diagnostics;
}
function copySpatial(
  source: AtlasWorkspace,
  workId: string,
  payload: AtlasArchivePayload,
  diagnostics: Diagnostic[],
): AtlasWorkspace | undefined {
  const choice = payload.request.mapping;
  if (choice.kind !== 'copy-spatial') return undefined;
  const copied = cloneJson(source);
  const identities = Object.fromEntries(
    collectionNames.map((collection) => [
      collection,
      new Map<string, string>(
        Object.keys(record(source, collection)).map((value) => [
          value,
          (collection === 'assets' ? 'fileasset-' : 'archive-') +
            hash(stableStringify([workId, payload.zipSha256, collection, value])).slice(0, 48),
        ]),
      ),
    ]),
  ) as Record<CollectionName, Map<string, string>>;
  // Preserve precisely the relationship read by the existing legacy stale
  // guard. This carries no derived proof and does not infer unrelated IDs.
  for (const [sourceId, connection] of Object.entries(source.connections)) {
    if (
      connection.authored ||
      connection.extensions?.some((e) => e.namespace === 'closure:terrain-derived') ||
      !sourceId.endsWith(':passage')
    )
      continue;
    const roadId = sourceId.slice(0, -':passage'.length),
      road = ownValue(source.objects, roadId);
    if (road?.properties?.generatorFamily !== undefined)
      identities.connections.set(sourceId, identities.objects.get(roadId)! + ':passage');
  }
  for (const collection of collectionNames)
    if (new Set(identities[collection].values()).size !== identities[collection].size)
      diagnostics.push(
        issue(
          'archive-identity-collision',
          collection,
          'Distinct source identities cannot share an imported collection identity.',
        ),
      );
  if (diagnostics.length) return undefined;
  const remap = (collection: CollectionName, value: string) => identities[collection].get(value)!;
  const neededLocations = new Set(
    Object.values(source.objects).flatMap((o) => (o.locationId ? [o.locationId] : [])),
  );
  const slots = atlasArchiveAuthoritySlots(source),
    authorities = choice.authorities ?? [];
  if (
    choice.locations.length !== neededLocations.size ||
    new Set(choice.locations.map((c) => c.sourceId)).size !== choice.locations.length ||
    choice.locations.some((c) => !neededLocations.has(c.sourceId)) ||
    choice.bindings.length !== Object.keys(source.bindings).length ||
    new Set(choice.bindings.map((c) => c.sourceId)).size !== choice.bindings.length ||
    choice.bindings.some((c) => !ownValue(source.bindings, c.sourceId)) ||
    authorities.length !== slots.length ||
    new Set(authorities.map((c) => c.slotId)).size !== authorities.length ||
    authorities.some((c) => !slots.some((s) => s.slotId === c.slotId))
  ) {
    diagnostics.push(
      issue(
        'archive-mapping-incomplete',
        'mapping',
        'Every source location, binding and required authority slot needs exactly one explicit choice.',
      ),
    );
    return undefined;
  }
  visitArchiveRefs(copied, (ref, slot) => unbound(payload, workId, slot, ref));
  const targetRef = (kind: 'location' | 'scene', targetId: string) =>
    payload.targets.find((t) => t.kind === kind && t.id === targetId)?.ref;
  const typedFields: Record<CollectionName, [string, CollectionName][]> = {
    domains: [],
    frames: [
      ['domainId', 'domains'],
      ['parentFrameId', 'frames'],
    ],
    floors: [
      ['domainId', 'domains'],
      ['frameId', 'frames'],
      ['buildingObjectId', 'objects'],
    ],
    objects: [
      ['domainId', 'domains'],
      ['frameId', 'frames'],
      ['floorId', 'floors'],
      ['parentObjectId', 'objects'],
    ],
    connections: [],
    maps: [
      ['domainId', 'domains'],
      ['frameId', 'frames'],
      ['floorId', 'floors'],
      ['baseImageRef', 'assets'],
    ],
    layers: [['mapId', 'maps']],
    features: [
      ['mapId', 'maps'],
      ['layerId', 'layers'],
      ['objectId', 'objects'],
      ['floorId', 'floors'],
    ],
    bindings: [['objectId', 'objects']],
    assets: [],
  };
  const extensions = (values: NamespacedExtension[] | undefined, path: string) => {
    for (const e of values ?? []) {
      if (e.namespace === 'closure:star' && e.schemaVersion === 1) {
        const p = e.payload as unknown as { localFrameId?: string };
        if (p.localFrameId) {
          if (!ownValue(source.frames, p.localFrameId))
            diagnostics.push(
              issue(
                'archive-reference-mapping-required',
                path,
                'Reserved local frame is not present in this source archive.',
              ),
            );
          else p.localFrameId = remap('frames', p.localFrameId);
        }
      } else if (e.namespace === 'closure:terrain-derived' && e.schemaVersion === 1) {
        const p = e.payload as unknown as { terrainObjectId: string };
        if (!ownValue(source.objects, p.terrainObjectId))
          diagnostics.push(
            issue(
              'archive-reference-mapping-required',
              path,
              'Derived terrain object is not present in this source archive.',
            ),
          );
        else p.terrainObjectId = remap('objects', p.terrainObjectId);
      }
    }
  };
  extensions(copied.extensions, 'extensions');
  for (const collection of collectionNames) {
    const next: Record<string, Entity> = {};
    for (const [sourceId, entity] of Object.entries(record(copied, collection))) {
      const e = entity as Entity & Record<string, unknown>,
        path = collection + '.' + sourceId;
      e[idFields[collection]] = remap(collection, sourceId);
      for (const [field, kind] of typedFields[collection])
        if (typeof e[field] === 'string') e[field] = remap(kind, e[field]);
      extensions(e.extensions, path + '.extensions');
      if (collection === 'objects') {
        const o = copied.objects[sourceId];
        // These two slots have actual generator/service/route consumers. Other
        // property strings and unknown namespace internals remain opaque.
        const properties = o.properties;
        if (typeof properties?.terrainObjectId === 'string') {
          if (!ownValue(source.objects, properties.terrainObjectId))
            diagnostics.push(
              issue(
                'archive-reference-mapping-required',
                path + '.properties.terrainObjectId',
                'The actual derived-terrain reference is not present in this source archive.',
              ),
            );
          else properties.terrainObjectId = remap('objects', properties.terrainObjectId);
        }
        if (
          properties?.generatorVersion === GEOGRAPHY_GENERATOR_VERSION &&
          typeof properties.generatorFamily === 'string' &&
          typeof properties.generatorMapId === 'string'
        ) {
          if (!ownValue(source.maps, properties.generatorMapId))
            diagnostics.push(
              issue(
                'archive-reference-mapping-required',
                path + '.properties.generatorMapId',
                'The actual generator map reference is not present in this source archive.',
              ),
            );
          else properties.generatorMapId = remap('maps', properties.generatorMapId);
        }
        if (o.locationId) {
          const mapping = choice.locations.find((c) => c.sourceId === o.locationId)!;
          if (mapping.targetId === null) delete o.locationId;
          else if (!targetRef('location', mapping.targetId))
            diagnostics.push(
              issue(
                'archive-target-missing',
                path + '.locationId',
                'Chosen location is not a current real target-work location.',
              ),
            );
          else o.locationId = mapping.targetId;
        }
        if (o.placement) {
          o.placement.domainId = remap('domains', o.placement.domainId);
          o.placement.frameId = remap('frames', o.placement.frameId);
        }
      }
      if (collection === 'connections') {
        const c = copied.connections[sourceId];
        c.from.objectId = remap('objects', c.from.objectId);
        if (c.destination.kind === 'object')
          c.destination.objectId = remap('objects', c.destination.objectId);
      }
      if (collection === 'maps') {
        const m = copied.maps[sourceId];
        m.submapLinks.forEach((l) => {
          l.mapId = remap('maps', l.mapId);
          l.objectId = remap('objects', l.objectId);
        });
        if (m.baseImagePlacement) {
          m.baseImagePlacement.frameId = remap('frames', m.baseImagePlacement.frameId);
          if (m.baseImagePlacement.floorId)
            m.baseImagePlacement.floorId = remap('floors', m.baseImagePlacement.floorId);
        }
      }
      if (collection === 'bindings') {
        const b = copied.bindings[sourceId],
          mapping = choice.bindings.find((c) => c.sourceId === sourceId)!;
        if ('unbound' in mapping)
          b.target = unbound(
            payload,
            workId,
            '/bindings/' + sourceId.replace(/~/g, '~0').replace(/\//g, '~1') + '/target',
            b.target,
          );
        else {
          const ref = targetRef(mapping.targetKind, mapping.targetId);
          if (b.targetKind !== mapping.targetKind || !ref)
            diagnostics.push(
              issue(
                'archive-target-missing',
                path,
                'Binding choice must match its kind and a current genuine location or scene.',
              ),
            );
          else b.target = cloneJson(ref);
        }
      }
      if (collection === 'assets') {
        const a = copied.assets[sourceId];
        a.relativePath = `assets/${a.assetId}.${a.mediaType === 'image/png' ? 'png' : 'jpg'}`;
      }
      next[e[idFields[collection]] as string] = entity;
    }
    Object.assign(copied, { [collection]: next });
  }
  return diagnostics.length ? undefined : copied;
}
function namespaceChanges(
  workspace: AtlasWorkspace,
  source: AtlasWorkspace,
  request: AtlasArchiveRequest,
  diagnostics: Diagnostic[],
) {
  const changes: WorkspaceExtensionChange[] = [],
    choices = request.namespaces ?? [],
    seen = new Set<string>();
  const key = (e: { namespace: string; schemaVersion: number }) =>
    stableStringify([e.namespace, e.schemaVersion]);
  const sourceKeys = new Set((source.extensions ?? []).map(key));
  for (const c of choices) {
    if (seen.has(key(c)) || !sourceKeys.has(key(c)))
      diagnostics.push(
        issue(
          'archive-namespace-choice-invalid',
          'namespaces',
          'Namespace choices must be unique and name an actual source namespace.',
        ),
      );
    seen.add(key(c));
  }
  for (const e of source.extensions ?? []) {
    const before = (workspace.extensions ?? []).filter((t) => key(t) === key(e));
    if (
      (source.extensions ?? []).filter((t) => key(t) === key(e)).length !== 1 ||
      before.length > 1
    ) {
      diagnostics.push(
        issue(
          'archive-namespace-ambiguous',
          'extensions',
          'Duplicate namespace/version records need a source correction before lossless adoption.',
        ),
      );
      continue;
    }
    if (equal(before[0] ?? null, e)) continue;
    const selected = choices.find((c) => key(c) === key(e));
    if (before.length && !selected) {
      diagnostics.push(
        issue(
          'archive-namespace-choice-required',
          'extensions',
          'Choose source or target for this colliding namespace/version.',
        ),
      );
      continue;
    }
    if (!before.length && selected?.choice === 'target') {
      diagnostics.push(
        issue(
          'archive-namespace-choice-invalid',
          'extensions',
          'An absent target namespace cannot silently discard a new source namespace.',
        ),
      );
      continue;
    }
    if (selected?.choice === 'target') continue;
    changes.push({
      namespace: e.namespace,
      schemaVersion: e.schemaVersion,
      before: cloneJson(before[0] ?? null),
      after: cloneJson(e),
    });
  }
  return changes;
}
/** Main-only bounded discovery. No raw workspace, authority payload or path is
 * returned; catalog locators are resolved again from actual native sources. */
export async function discoverAtlasArchive(
  workspace: AtlasWorkspace,
  preview: AtlasArchivePreview,
  targets: AtlasArchiveTarget[],
  request: AtlasArchiveDiscoveryRequest,
  check: () => void,
  signal: AbortSignal,
): Promise<AtlasArchiveMappingPage> {
  check();
  if (request.baseRevision !== workspace.revision)
    throw new Error('atlas:archive-discovery-base-changed');
  const zip = Uint8Array.from(preview.archive.originalZip),
    zipSha256 = hash(zip);
  const decoded = await decodeAtlasZip(zip, workspace.projectId, signal);
  check();
  if (decoded.status !== 'ok' && decoded.status !== 'mapping-required')
    throw new Error('atlas:archive-discovery-invalid');
  const entry = decoded.original.entries.find((e) => e.path === 'atlas.json')!;
  const document = readAtlasDocument(new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes));
  if (document.status !== 'ok') throw new Error('atlas:archive-discovery-invalid');
  const source = document.workspace;
  const mappingRevision = hash(
    stableStringify([request.previewId, zipSha256, source.revision, workspace.revision, targets]),
  );
  const items: AtlasArchiveMappingItem[] = [];
  if (request.section === 'options')
    for (const t of targets)
      items.push({
        kind: 'option',
        choiceId: t.kind + ':' + t.id,
        targetKind: t.kind,
        targetId: t.id,
      });
  else {
    if (source.projectId !== workspace.projectId) {
      for (const slot of atlasArchiveAuthoritySlots(source))
        items.push({ kind: 'authority', ...slot, choices: ['unbound'] });
      for (const sourceId of [
        ...new Set(
          Object.values(source.objects).flatMap((o) => (o.locationId ? [o.locationId] : [])),
        ),
      ].sort())
        items.push({
          kind: 'location',
          slotId: slotId('location:' + sourceId),
          sourceId,
          choices: ['unbound', 'location'],
        });
      for (const [sourceId, b] of Object.entries(source.bindings))
        items.push({
          kind: 'binding',
          slotId: slotId(
            '/bindings/' + sourceId.replace(/~/g, '~0').replace(/\//g, '~1') + '/target',
          ),
          sourceId,
          targetKind: b.targetKind,
          choices: [
            'unbound',
            ...(['location', 'scene'].includes(b.targetKind) ? [b.targetKind] : []),
          ],
        });
    }
    for (const e of source.extensions ?? [])
      items.push({
        kind: 'namespace',
        slotId: slotId(stableStringify([e.namespace, e.schemaVersion])),
        namespace: e.namespace,
        schemaVersion: e.schemaVersion,
        collision: (workspace.extensions ?? []).some(
          (t) => t.namespace === e.namespace && t.schemaVersion === e.schemaVersion && !equal(e, t),
        ),
        choices: (workspace.extensions ?? []).some(
          (t) => t.namespace === e.namespace && t.schemaVersion === e.schemaVersion,
        )
          ? ['source', 'target']
          : ['source'],
      });
  }
  if (items.length > 30_000) throw new Error('atlas:archive-discovery-budget');
  let offset = 0;
  if (request.cursor) {
    const cursor = z
      .object({
        mappingRevision: z.string(),
        section: z.enum(['slots', 'options']),
        offset: z.number().int().nonnegative().max(30_000),
      })
      .strict()
      .parse(JSON.parse(request.cursor));
    if (
      cursor.mappingRevision !== mappingRevision ||
      cursor.section !== request.section ||
      cursor.offset >= items.length
    )
      throw new Error('atlas:archive-discovery-cursor-stale');
    offset = cursor.offset;
  }
  const page = items.slice(offset, offset + 256),
    more = offset + page.length < items.length;
  check();
  return {
    status: 'ready',
    previewId: request.previewId,
    zipSha256,
    sourceProjectId: source.projectId,
    sourceRevision: source.revision,
    baseRevision: workspace.revision,
    mappingRevision,
    items: page,
    completeness: more ? 'incomplete' : 'complete',
    ...(more
      ? {
          nextCursor: JSON.stringify({
            mappingRevision,
            section: request.section,
            offset: offset + page.length,
          }),
        }
      : {}),
    diagnostics: opaqueDiagnostics(source).slice(0, 256),
  };
}
export function atlasArchiveCommand(
  workspace: AtlasWorkspace,
  actor: string,
  workId: string,
  payload: AtlasArchivePayload,
):
  | { status: 'ready'; command: AtlasCommand }
  | { status: 'needs-mapping'; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [],
    { request, source } = payload;
  if (request.baseRevision !== workspace.revision)
    throw new Error('atlas:archive-base-revision-changed');
  if (request.mapping.sourceRevision !== source.revision)
    throw new Error('atlas:archive-source-revision-mismatch');
  const sameProject = request.mapping.kind === 'same-project';
  if (sameProject !== (source.projectId === workspace.projectId))
    return {
      status: 'needs-mapping',
      diagnostics: [
        issue(
          'archive-project-choice-mismatch',
          'mapping',
          'Choose same-project merge or explicit cross-work copy for the actual source work.',
        ),
      ],
    };
  const incoming = sameProject ? source : copySpatial(source, workId, payload, diagnostics);
  if (!incoming) return { status: 'needs-mapping', diagnostics };
  const extensionChanges = namespaceChanges(workspace, incoming, request, diagnostics);
  const deltas: AtlasDelta[] = [],
    preconditions: AtlasCommand['preconditions'] = [];
  for (const collection of collectionNames)
    for (const [entityId, value] of Object.entries(record(incoming, collection))) {
      const current = ownValue(record(workspace, collection), entityId);
      if (current && equal(body(current), body(value))) continue;
      if (current && (!sameProject || !matchesSourceBase(source, collection, entityId, current)))
        throw new Error('atlas:archive-hand-edit-conflict:' + collection + '.' + entityId);
      if (
        !current &&
        sameProject &&
        workspace.history.some((h) =>
          h.deltas.some((d) => d.collection === collection && d.id === entityId),
        )
      )
        throw new Error('atlas:archive-removed-identity-conflict:' + collection + '.' + entityId);
      if (collection === 'assets' && current)
        throw new Error('atlas:archive-immutable-asset-conflict');
      deltas.push({ op: 'put', collection, id: entityId, value: cloneJson(value) } as AtlasDelta);
      preconditions.push({ collection, id: entityId, version: current?.version ?? null });
    }
  if (diagnostics.length) return { status: 'needs-mapping', diagnostics };
  return {
    status: 'ready',
    command: {
      operationId: request.operationId,
      projectId: workspace.projectId,
      baseRevision: request.baseRevision,
      actor: { id: actor, kind: 'import' },
      intent: 'design_revision',
      deltas,
      preconditions,
      archiveAdoption: {
        schemaVersion: 1,
        operationId: request.operationId,
        zipSha256: payload.zipSha256,
        sourceProjectId: payload.sourceProjectId,
        sourceRevision: payload.sourceRevision,
        deltaDigest: hash(stableStringify(deltas)),
        metadataDigest: hash(stableStringify(extensionChanges)),
      },
      ...(extensionChanges.length ? { extensionChanges } : {}),
    },
  };
}
export async function prepareAtlasArchive(
  workspace: AtlasWorkspace,
  actor: string,
  workId: string,
  request: AtlasArchiveRequest,
  preview: AtlasArchivePreview,
  targets: AtlasArchiveTarget[],
  check: () => void,
  decode: AtlasImageDecoder,
  signal: AbortSignal,
): Promise<
  | { status: 'ready'; payload: AtlasArchivePayload; command: AtlasCommand }
  | { status: 'needs-mapping' | 'rejected'; diagnostics: Diagnostic[] }
> {
  check();
  assertAtlasFileCapture(preview.capture, signal);
  if (preview.previewId !== request.previewId) throw new Error('atlas:archive-preview-id-mismatch');
  if (preview.capture.projectId !== workspace.projectId || preview.capture.workId !== workId)
    throw new Error('atlas:archive-preview-work-mismatch');
  const zip = Uint8Array.from(preview.archive.originalZip);
  let decoded: Awaited<ReturnType<typeof decodeAtlasZip>>;
  try {
    decoded = await decodeAtlasZip(zip, workspace.projectId, signal);
  } catch (error) {
    check();
    return {
      status: 'rejected',
      diagnostics: [
        issue(
          'archive-decode-rejected',
          'archive',
          error instanceof Error ? error.message : String(error),
        ),
      ],
    };
  }
  check();
  if (decoded.status !== 'ok' && decoded.status !== 'mapping-required')
    return { status: 'rejected', diagnostics: decoded.diagnostics };
  // Cross-work import revalidates the real original against its own work. No
  // projectId text replacement or renderer-supplied workspace is used.
  const entry = decoded.original.entries.find((e) => e.path === 'atlas.json')!;
  const document = readAtlasDocument(new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes));
  if (document.status !== 'ok') return { status: 'rejected', diagnostics: document.diagnostics };
  const imported = await importAtlasArchive(decoded.original, document.workspace.projectId, {
    async digest(bytes) {
      check();
      return hash(bytes);
    },
  });
  check();
  if (imported.status !== 'ok') return { status: 'rejected', diagnostics: imported.diagnostics };
  const assets: AtlasArchiveAsset[] = [];
  for (const [assetId, bytes] of Object.entries(imported.assets)) {
    const image = await qualifyAtlasImage(bytes, decode, check);
    check();
    const asset = imported.workspace.assets[assetId];
    if (
      image.contentDigest !== asset.contentDigest ||
      image.byteSize !== asset.byteSize ||
      image.mediaType !== asset.mediaType
    )
      throw new Error('atlas:archive-image-mismatch');
    assets.push({
      assetId,
      bytesBase64: Buffer.from(bytes).toString('base64'),
      width: image.width,
      height: image.height,
    });
  }
  const payload: AtlasArchivePayload = {
    request,
    zipSha256: hash(zip),
    zipBase64: Buffer.from(zip).toString('base64'),
    sourceProjectId: imported.workspace.projectId,
    sourceRevision: imported.workspace.revision,
    source: imported.workspace,
    targets: cloneJson(targets),
    assets,
    diagnostics: opaqueDiagnostics(imported.workspace),
  };
  if (request.mapping.kind === 'copy-spatial')
    for (const mapping of request.mapping.locations) {
      if (mapping.targetId === null)
        payload.diagnostics.push(
          issue(
            'archive-location-unbound',
            'mapping.locations.' + mapping.sourceId,
            'Author deliberately left this foreign location unbound; the original source identity is retained in the native import original.',
          ),
        );
    }
  if (request.mapping.kind === 'copy-spatial') {
    for (const slot of atlasArchiveAuthoritySlots(imported.workspace))
      payload.diagnostics.push(
        issue(
          'archive-authority-unbound',
          slot.slot,
          'Author selected unresolved archive data; the exact foreign reference is retained as provenance and never qualifies as native authority.',
        ),
      );
    for (const mapping of request.mapping.bindings)
      if ('unbound' in mapping)
        payload.diagnostics.push(
          issue(
            'archive-authority-unbound',
            'bindings.' + mapping.sourceId + '.target',
            'Author left the binding unresolved; original authority provenance is retained without granting target-work authority.',
          ),
        );
    for (const [objectId, object] of Object.entries(imported.workspace.objects)) {
      if (object.properties?.generatorFamily !== undefined)
        payload.diagnostics.push(
          issue(
            'archive-generator-provenance-retained',
            'objects.' + objectId + '.properties',
            'Known map/terrain identity slots are remapped; other generator provenance remains exact data and grants no current native generation authority.',
          ),
        );
    }
    for (const collection of ['objects', 'connections'] as const)
      for (const [entityId, entity] of Object.entries(imported.workspace[collection]))
        if (entity.locks?.length)
          payload.diagnostics.push(
            issue(
              'archive-lock-owner-retained',
              collection + '.' + entityId + '.locks',
              'Original lock owners are retained without assigning their authority to this author.',
            ),
          );
  }
  if (jsonDiagnostics(payload).length)
    return {
      status: 'rejected',
      diagnostics: [
        issue(
          'archive-native-original-budget',
          'archive',
          'The complete original exceeds the existing bounded native JSON contract. No original or file effect was created.',
        ),
      ],
    };
  const result = atlasArchiveCommand(workspace, actor, workId, payload);
  return result.status === 'ready' ? { ...result, payload } : result;
}
