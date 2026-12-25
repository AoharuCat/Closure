import { AsyncLocalStorage } from 'node:async_hooks';
import type Database from 'better-sqlite3';
import { IMAGE_ASSET_PREPROCESSING } from '@closure/pi-runtime-host/model/localEmbedding/types';
import { ASSET_CARD_TEXT_RECIPE } from '@closure/storage-engine/db/assetCardRepresentation';
import {
  vectorBindingSchema,
  vectorPayloadKey,
  vectorPayloadSchema,
} from '@closure/storage-engine/db/vectorStore';

export type NonBlockingVectorBackfillMode = 'defer-cold-start' | 'skip-vector-embed';

const nonBlockingVectorBackfill = new AsyncLocalStorage<NonBlockingVectorBackfillMode>();

export function runWithoutVectorColdStartWait<T>(
  work: () => Promise<T>,
  options?: { skipVectorEmbed?: boolean },
): Promise<T> {
  return nonBlockingVectorBackfill.run(
    options?.skipVectorEmbed ? 'skip-vector-embed' : 'defer-cold-start',
    work,
  );
}

export function getNonBlockingVectorBackfillMode(): NonBlockingVectorBackfillMode | undefined {
  return nonBlockingVectorBackfill.getStore();
}

export function isSkipVectorEmbedMode(): boolean {
  return nonBlockingVectorBackfill.getStore() === 'skip-vector-embed';
}

export async function maybeRunVectorColdStartHook(options: {
  shouldRun: boolean;
  hook?: (signal?: AbortSignal) => Promise<boolean>;
  signal?: AbortSignal;
  rethrowOnAbort?: boolean;
}): Promise<boolean> {
  if (!options.shouldRun || !options.hook || nonBlockingVectorBackfill.getStore()) return false;
  if (options.rethrowOnAbort) options.signal?.throwIfAborted();
  try {
    await options.hook(options.signal);
  } catch (error) {
    if (options.rethrowOnAbort && options.signal?.aborted) throw error;
  }
  if (options.rethrowOnAbort) options.signal?.throwIfAborted();
  return true;
}

export const VECTOR_POLICIES = Object.freeze({
  assets: 'project-assets:materializeBody(name,summary):body:v1',
  images: `project-assets:original-image:${IMAGE_ASSET_PREPROCESSING}`,
  cards: ASSET_CARD_TEXT_RECIPE,
  chapters: 'chunkChapter+buildChunkIndexText(synopsis):normalized-lf:occurrence-index:v1',
  summaries: 'buildChapterSummaryBodyText:six-fields+episode-index:v1',
  settings: 'parseSettingMd:body+buildIdentityText(name,type,summary):v1',
  craft: 'parseCraftMd:user-over-bundled:body+buildIdentityText(name,type,summary):v1',
  materials: 'MATERIAL_CHUNK_STRATEGIES+markers+buildChunkIndexText:no-synopsis:global-spans:v1',
  documentParse:
    'mineru:retained-native-publication:full-inventory:text-block:no-material-spans:v1',
  claims: 'craft-card:claim.condensed:single-document:all-status:v1',
});

export type VectorPolicy = (typeof VECTOR_POLICIES)[keyof typeof VECTOR_POLICIES];

export function expectedVectorKinds(policy: VectorPolicy): readonly string[] {
  if (policy === VECTOR_POLICIES.settings || policy === VECTOR_POLICIES.craft)
    return ['body', 'identity'];
  if (policy === VECTOR_POLICIES.claims) return ['claim'];
  return policy === VECTOR_POLICIES.chapters || policy === VECTOR_POLICIES.materials
    ? ['chunk']
    : ['body'];
}

export function hasStoredVectorProjectionMetadata(
  db: Database.Database,
  lane: 'entry' | 'craft',
  entryId: string,
  policy: VectorPolicy,
): boolean {
  const ownerKind = policy === VECTOR_POLICIES.claims ? 'claim' : lane,
    expectedKinds = expectedVectorKinds(policy);
  let ownerHashExpected: string | null | undefined;
  let requireOwnerHash = false;
  if (ownerKind === 'claim') {
    if (
      !entryId.startsWith('card:') ||
      !db.prepare('SELECT 1 FROM closure_craft_card WHERE card_id=?').get(entryId.slice(5))
    )
      return false;
  } else {
    const ownerRow = db
      .prepare(
        `SELECT source_kind,content_hash FROM ${ownerKind === 'entry' ? 'closure_entry' : 'closure_craft_entry'} WHERE ${ownerKind === 'entry' ? 'entry_id' : 'craft_id'}=?`,
      )
      .get(entryId) as { source_kind: string; content_hash: string | null } | undefined;
    if (!ownerRow) return false;
    requireOwnerHash =
      policy !== VECTOR_POLICIES.documentParse && ownerRow.source_kind !== 'document_parse';
    if (requireOwnerHash && ownerRow.content_hash === null) return false;
    ownerHashExpected = ownerRow.content_hash;
  }
  const rows = db
    .prepare(
      `SELECT payload_key,binding_json,payload_json,owner_hash,effect_error FROM closure_vector_payload WHERE lane=? AND entry_id=? AND owner_kind=? AND owner_hash IS NOT NULL AND retired=0 AND policy=?`,
    )
    .all(lane, entryId, ownerKind, policy) as Array<{
    payload_key: string;
    binding_json: string;
    payload_json: string;
    owner_hash: string;
    effect_error: string | null;
  }>;
  if (rows.length !== expectedKinds.length) return false;
  const kinds = new Set<string>();
  for (const row of rows) {
    if (row.effect_error || (requireOwnerHash && row.owner_hash !== ownerHashExpected))
      return false;
    try {
      const b = vectorBindingSchema.safeParse(JSON.parse(row.binding_json)),
        p = vectorPayloadSchema.safeParse(JSON.parse(row.payload_json));
      if (
        !b.success ||
        !p.success ||
        vectorPayloadKey(b.data, p.data) !== row.payload_key ||
        kinds.has(p.data.vectorKind) ||
        !expectedKinds.includes(p.data.vectorKind)
      )
        return false;
      kinds.add(p.data.vectorKind);
    } catch {
      return false;
    }
  }
  return kinds.size === expectedKinds.length;
}
