import { z } from 'zod';
import {
  sameSourceIdentity,
  sameSourceRevision,
  type SdkNwmChunk,
  type SdkNwmOperationResult,
  type SdkNwmViewBinding,
} from '@closure/shared-contracts';
import type { NarrativeEntryProof } from '../db/narrativeReadQualification';
import type { SdkNwmViewLease } from './generation';
import type {
  SdkNwmNeighborTuple,
  SdkNwmOperationAuthority,
  SdkNwmRetrieveSourceItem,
} from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';

const retrieveSourcesSchema = z.object({
  context: z.string().optional(),
  sources: z.array(
    z.object({
      id: z.string().min(1),
      content: z.string(),
      score: z.number().gt(0).lte(1),
      metadata: z.record(z.string(), z.unknown()),
    }),
  ),
  metadata: z
    .object({
      provenance: z
        .object({
          chunks: z.array(z.object({ id: z.string().min(1), text: z.string() })).optional(),
          entities: z.array(z.object({ id: z.string().min(1) })).optional(),
        })
        .optional(),
    })
    .optional(),
});

const legacyProvenanceSchema = z.object({
  metadata: z.object({
    provenance: z.object({
      chunks: z.array(z.object({ id: z.string().min(1), text: z.string() })),
      entities: z.array(z.object({ id: z.string().min(1) })),
    }),
  }),
});

const chunkRowsSchema = z.object({
  rows: z.array(z.tuple([z.record(z.string(), z.unknown())])),
});

const embeddedNeighborTupleSchema = z.tuple([
  z.array(z.string()),
  z.record(z.string(), z.unknown()),
  z.string().min(1),
  z.record(z.string(), z.unknown()),
  z.array(z.string()),
  z.record(z.string(), z.unknown()),
]);

const legacyNeighborTupleSchema = z.tuple([
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.string(),
  z.array(z.string()),
]);

const neighborsSchema = z.object({
  rows: z.array(z.union([embeddedNeighborTupleSchema, legacyNeighborTupleSchema])),
});

/** One channel contributes one rank per source entry. Answer/description
 * strings never become evidence; all returned text comes from mapped chunks. */
export interface SdkNwmRetrievalSelection {
  binding: Readonly<SdkNwmViewBinding>;
  channels: ReadonlyArray<{ kind: 'multipath' | 'neighbors'; chunks: readonly SdkNwmChunk[] }>;
  /** A source/generation witness that remains usable after the read lease is
   * released. The caller keeps the lease through ranking and assembly. */
  assertCurrent(): void;
}

export function parseRetrieveData(data: unknown): {
  context: string;
  sources: SdkNwmRetrieveSourceItem[];
  entityIds: string[];
} {
  const modern = retrieveSourcesSchema.safeParse(data);
  if (modern.success) {
    const entityIds = (modern.data.metadata?.provenance?.entities ?? []).map((e) => e.id);
    return {
      context: modern.data.context ?? '',
      sources: modern.data.sources,
      entityIds: [...new Set(entityIds)],
    };
  }
  const legacy = legacyProvenanceSchema.safeParse(data);
  if (legacy.success) {
    const prov = legacy.data.metadata.provenance;
    return {
      context: '',
      sources: prov.chunks.map((c, idx) => ({
        id: c.id,
        content: c.text,
        score: Math.max(1e-6, 1 / (idx + 1)),
        metadata: {},
      })),
      entityIds: [...new Set(prov.entities.map((e) => e.id))],
    };
  }
  throw new Error('sdk-nwm/structured-provenance-unavailable');
}

export function parseChunkRows(data: unknown): Array<Record<string, unknown>> {
  const parsed = chunkRowsSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error('sdk-nwm/chunk-rows-unavailable');
  }
  return parsed.data.rows.map((row) => row[0]);
}

export function parseNeighborRows(data: unknown): {
  tuples: SdkNwmNeighborTuple[];
  sourceChunkIds: string[];
} {
  const parsed = neighborsSchema.safeParse(data);
  if (!parsed.success) {
    throw new Error('sdk-nwm/neighbor-provenance-unavailable');
  }
  const tuples: SdkNwmNeighborTuple[] = [];
  const chunkIds: string[] = [];
  for (const row of parsed.data.rows) {
    if (Array.isArray(row[0])) {
      const tuple = row as SdkNwmNeighborTuple;
      tuples.push(tuple);
      const [srcLabels, srcProps, relType, relProps] = tuple;
      if (Array.isArray(relProps.source_chunk_ids)) {
        for (const id of relProps.source_chunk_ids) {
          if (typeof id === 'string' && id.length > 0) chunkIds.push(id);
        }
      } else if (
        relType === 'MENTIONS' &&
        srcLabels.includes('Chunk') &&
        typeof srcProps.id === 'string'
      ) {
        chunkIds.push(srcProps.id);
      }
    } else {
      const legacyRow = row as [string, string, string, string, string, string[]];
      for (const id of legacyRow[5]) {
        if (typeof id === 'string' && id.length > 0) chunkIds.push(id);
      }
    }
  }
  return { tuples, sourceChunkIds: chunkIds };
}

export function qualifyRetrievedSource(
  indexed: ReadonlyMap<string, SdkNwmChunk>,
  item: { id: string; content?: string },
  proofs: ReadonlyMap<string, NarrativeEntryProof>,
): SdkNwmChunk {
  const chunk = indexed.get(item.id);
  if (!chunk) {
    if (item.content !== undefined) {
      throw new Error('sdk-nwm/provenance-text-mismatch');
    }
    throw new Error('sdk-nwm/provenance-chunk-missing');
  }
  if (item.content !== undefined && chunk.text !== item.content) {
    throw new Error('sdk-nwm/provenance-text-mismatch');
  }
  const proof = proofs.get(chunk.id);
  if (
    proof?.byteStatus !== 'verified-current' ||
    !proof.sourceRef ||
    !sameSourceIdentity(proof.sourceRef, chunk.source) ||
    !sameSourceRevision(proof.sourceRef, chunk.source) ||
    proof.charStart !== chunk.span.start ||
    proof.charEnd !== chunk.span.end ||
    chunk.text.length !== chunk.span.end - chunk.span.start
  ) {
    throw new Error('sdk-nwm/provenance-outside-current-scope');
  }
  return chunk;
}

function qualifiedChunks(
  result: SdkNwmOperationResult,
  ids: readonly string[],
  proofs: ReadonlyMap<string, NarrativeEntryProof>,
  pruneOutsideScope = false,
): SdkNwmChunk[] {
  const indexed = new Map(result.chunks.map((item) => [item.sdkId, item.chunk]));
  const selected = new Map<string, SdkNwmChunk>();
  for (const id of ids) {
    if (pruneOutsideScope) {
      try {
        const chunk = qualifyRetrievedSource(indexed, { id }, proofs);
        selected.set(chunk.id, chunk);
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message === 'sdk-nwm/provenance-outside-current-scope' ||
            err.message === 'sdk-nwm/provenance-chunk-missing')
        ) {
          continue;
        }
        throw err;
      }
    } else {
      const chunk = qualifyRetrievedSource(indexed, { id }, proofs);
      selected.set(chunk.id, chunk);
    }
  }
  return [...selected.values()];
}

export function sdkNwmProvenanceCandidates(
  result: SdkNwmOperationResult,
  proofs: ReadonlyMap<string, NarrativeEntryProof>,
  options?: { pruneOutsideScope?: boolean },
): { chunks: SdkNwmChunk[]; entityIds: string[] } {
  const parsed = parseRetrieveData(result.data);
  const indexed = new Map(result.chunks.map((item) => [item.sdkId, item.chunk]));
  const selected = new Map<string, SdkNwmChunk>();
  const prune = options?.pruneOutsideScope === true;
  for (const source of parsed.sources) {
    if (prune) {
      try {
        const chunk = qualifyRetrievedSource(indexed, source, proofs);
        selected.set(chunk.id, chunk);
      } catch (err) {
        if (
          err instanceof Error &&
          (err.message === 'sdk-nwm/provenance-outside-current-scope' ||
            err.message === 'sdk-nwm/provenance-chunk-missing')
        ) {
          continue;
        }
        throw err;
      }
    } else {
      const chunk = qualifyRetrievedSource(indexed, source, proofs);
      selected.set(chunk.id, chunk);
    }
  }
  return {
    chunks: [...selected.values()],
    entityIds: prune && selected.size === 0 ? [] : parsed.entityIds,
  };
}

export async function retrieveSdkNwmEvidence(input: {
  lease: SdkNwmViewLease;
  authority: SdkNwmOperationAuthority;
  query: string;
  topK: number;
  proofs: ReadonlyMap<string, NarrativeEntryProof>;
  pruneOutsideScope?: boolean;
  assertCurrent(): void;
}): Promise<SdkNwmRetrievalSelection> {
  input.assertCurrent();
  const result = await input.lease.execute(
    { method: 'retrieve', query: input.query, topK: input.topK },
    input.authority,
  );
  const pruneOutsideScope = input.pruneOutsideScope === true;
  const ranked = sdkNwmProvenanceCandidates(result, input.proofs, { pruneOutsideScope });
  const channels: SdkNwmRetrievalSelection['channels'][number][] = [
    { kind: 'multipath', chunks: ranked.chunks },
  ];
  // NWM's local expansion is one bounded hop from actually retrieved entities.
  // Relationship prose is a lead only; its own source chunks supply evidence.
  if (ranked.entityIds.length) {
    const related = await input.lease.execute(
      {
        method: 'read',
        template: 'neighbors',
        ids: ranked.entityIds.slice(0, input.topK),
        limit: Math.min(100, input.topK * 2),
      },
      input.authority,
    );
    const parsedNeighbors = parseNeighborRows(related.data);
    channels.push({
      kind: 'neighbors',
      chunks: qualifiedChunks(
        related,
        parsedNeighbors.sourceChunkIds,
        input.proofs,
        pruneOutsideScope,
      ).slice(0, input.topK),
    });
  }
  input.lease.assertCurrent();
  input.assertCurrent();
  return { binding: input.lease.binding, channels, assertCurrent: input.assertCurrent };
}

/** Called on the already-qualified local entry inventory before ranking. This
 * also checks the materialized current text, not just a plausible source ID. */
export function sdkNwmRanks(
  selection: SdkNwmRetrievalSelection | undefined,
  currentBodies: ReadonlyMap<string, string>,
): Map<string, number[]> {
  const ranks = new Map<string, number[]>();
  selection?.assertCurrent();
  for (const channel of selection?.channels ?? []) {
    const seen = new Set<string>();
    let rank = 0;
    for (const chunk of channel.chunks) {
      if (seen.has(chunk.id)) continue;
      seen.add(chunk.id);
      // Entry type/status filters may legitimately exclude a qualified source.
      if (!currentBodies.has(chunk.id)) continue;
      if (currentBodies.get(chunk.id) !== chunk.text) {
        throw new Error('sdk-nwm/current-entry-text-mismatch');
      }
      const entryRanks = ranks.get(chunk.id) ?? [];
      entryRanks.push(++rank);
      ranks.set(chunk.id, entryRanks);
    }
  }
  return ranks;
}

export function sdkNwmSelectionBasis(selection: SdkNwmRetrievalSelection): unknown {
  return {
    recipe: 'sdk-nwm-provenance:v1',
    binding: selection.binding,
    channels: selection.channels.map((channel) => ({
      kind: channel.kind,
      sources: channel.chunks.map((chunk) => ({
        entryId: chunk.id,
        source: chunk.source,
        span: chunk.span,
      })),
    })),
  };
}
