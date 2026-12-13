import type Database from 'better-sqlite3';
import {
  globalLaneSourceManifestSchema,
  workSourceManifestSchema,
  type GlobalLaneSourceManifest,
  type SourceRef,
  type SourceQualificationStatus,
  type SourceWorkIdentity,
  type WorkSourceManifest,
} from '@closure/shared-contracts';
import {
  probeVectorSpaceEquivalence,
  readCachedSpaceEquivalence,
  type VectorSpaceProbeSample,
} from './vectorSpaceProbe';
import {
  canReuseVector,
  validateVector,
  vectorBindingSchema,
  vectorDigest,
  vectorPayloadKey,
  vectorPayloadSchema,
  vectorScopeKey,
  type VectorBinding,
  type VectorPayload,
  type VectorRecord,
  type VectorStore,
} from './vectorStore';

type Capture<T> =
  | { status: 'captured'; manifest: T }
  | { status: 'unavailable'; error: string; message: string };
/** Structural consumer of captureRegisteredSourceInputHandoff; it never enumerates its own registry. */
export type RegisteredVectorInputs = {
  status: 'captured' | 'partial';
  works: Array<{ registryId: string; projectPath: string | null } & Capture<WorkSourceManifest>>;
  global: Capture<GlobalLaneSourceManifest>;
};
export type VectorMigrationUnit = {
  key: string;
  work: SourceWorkIdentity;
  writer:
    | 'asset-cards'
    | 'chapters'
    | 'summaries'
    | 'materials'
    | 'settings'
    | 'assets'
    | 'craft-documents'
    | 'craft-cards';
  input:
    | WorkSourceManifest['creativeFields'][number]
    | NonNullable<WorkSourceManifest['originalVectorInputs']>[number]
    | NonNullable<GlobalLaneSourceManifest['originalVectorInputs']>[number];
};

/** Inventory is observational. Pending/rejected originals remain units for their ORIGINAL writer to adjudicate. */
export function inspectVectorMigrationInputs(handoff: RegisteredVectorInputs): {
  units: VectorMigrationUnit[];
  gaps: Array<{ scope: string; reason: string }>;
  derivedCraftReconciliation: Array<{ source: SourceRef; status: 'unresolved' }>;
  originalSourcesComplete: boolean;
  complete: boolean;
} {
  const units: VectorMigrationUnit[] = [],
    gaps: Array<{ scope: string; reason: string }> = [];
  const derivedCraftReconciliation: Array<{ source: SourceRef; status: 'unresolved' }> = [];
  const checkRefs = (
    refs: readonly SourceRef[],
    work: SourceWorkIdentity,
    domain: SourceRef['domain'],
  ) => {
    for (const ref of refs) {
      if (vectorDigest(ref.work) !== vectorDigest(work))
        throw new Error('vector-migration/source-work-mismatch');
      if (ref.domain !== domain) throw new Error('vector-migration/source-domain-mismatch');
    }
  };
  const add = (
    work: SourceWorkIdentity,
    writer: VectorMigrationUnit['writer'],
    input: VectorMigrationUnit['input'],
  ) => {
    const unit = { work, writer, input };
    units.push({ key: vectorDigest(unit), ...unit });
  };
  const registries = new Set<string>(),
    workIds = new Set<string>();
  for (const captured of handoff.works) {
    if (registries.has(captured.registryId))
      throw new Error('vector-migration/duplicate-registration');
    registries.add(captured.registryId);
    if (captured.status === 'unavailable') {
      gaps.push({ scope: captured.registryId, reason: captured.error });
      continue;
    }
    const manifest = workSourceManifestSchema.parse(captured.manifest);
    if (
      manifest.work.namespace !== 'project' ||
      manifest.work.registryId !== captured.registryId ||
      manifest.projectPath !== captured.projectPath ||
      workIds.has(manifest.work.workId)
    ) {
      throw new Error('vector-migration/work-identity-mismatch');
    }
    workIds.add(manifest.work.workId);
    checkRefs([manifest.projectDocument], manifest.work, 'project-document');
    checkRefs(manifest.chapters, manifest.work, 'chapter-file');
    checkRefs(manifest.creativeFields, manifest.work, 'creative-field');
    checkRefs(manifest.materials, manifest.work, 'material');
    checkRefs(manifest.worldGenerations, manifest.work, 'world-generation');
    checkRefs(manifest.chapterSummaries ?? [], manifest.work, 'chapter-summary');
    for (const source of manifest.chapters) add(manifest.work, 'chapters', source);
    for (const source of manifest.creativeFields)
      if (source.sourceId === 'asset_cards') add(manifest.work, 'asset-cards', source);
    for (const source of manifest.materials) add(manifest.work, 'materials', source);
    if (manifest.chapterSummaries === undefined)
      gaps.push({ scope: captured.registryId, reason: 'summaries-not-enumerated' });
    else for (const source of manifest.chapterSummaries) add(manifest.work, 'summaries', source);
    if (manifest.originalVectorInputs === undefined)
      gaps.push({ scope: captured.registryId, reason: 'originals-not-enumerated' });
    else
      for (const input of manifest.originalVectorInputs) {
        add(manifest.work, input.kind === 'setting-markdown' ? 'settings' : 'assets', input);
      }
  }
  if (handoff.global.status === 'unavailable')
    gaps.push({ scope: 'global', reason: handoff.global.error });
  else {
    const manifest = globalLaneSourceManifestSchema.parse(handoff.global.manifest);
    const global = { namespace: 'global' } as const;
    checkRefs(manifest.materials, global, 'material');
    checkRefs(manifest.crafts, global, 'craft');
    for (const source of manifest.materials) add(global, 'materials', source);
    // crafts are derived inventory/dependencies. Original documents/cards determine the rebuild set;
    // orphan derived rows must not manufacture originals. They are reconciled by the existing writer.
    for (const source of manifest.crafts)
      derivedCraftReconciliation.push({ source, status: 'unresolved' });
    if (manifest.originalVectorInputs === undefined)
      gaps.push({ scope: 'global', reason: 'originals-not-enumerated' });
    else
      for (const input of manifest.originalVectorInputs) {
        add(global, input.kind === 'craft-document' ? 'craft-documents' : 'craft-cards', input);
      }
  }
  if (handoff.status === 'partial' && gaps.length === 0)
    gaps.push({ scope: 'capture', reason: 'partial-capture' });
  if (new Set(units.map((unit) => unit.key)).size !== units.length)
    throw new Error('vector-migration/duplicate-input');
  return {
    units,
    gaps,
    derivedCraftReconciliation,
    originalSourcesComplete: gaps.length === 0,
    complete: gaps.length === 0 && derivedCraftReconciliation.length === 0,
  };
}

export type VectorBatchInput = { payload: VectorPayload; vector?: number[]; previousKey?: string };
export type VectorBatchOutcome = {
  key: string;
  status:
    | 'stored-current-at-check'
    | 'pending-vector'
    | Exclude<SourceQualificationStatus, 'current'>
    | 'failed'
    | 'cancelled';
  reused: boolean;
  inserted: number | null;
  reason?: string;
};
export type VectorBatchResult = {
  outcomes: VectorBatchOutcome[];
  stored: number;
  unknownWrites: number;
  reused: number;
  pending: number;
  failed: number;
  cancelled: number;
};

function summarize(outcomes: VectorBatchOutcome[]): VectorBatchResult {
  return {
    outcomes,
    stored: outcomes.reduce((sum, item) => sum + (item.inserted ?? 0), 0),
    unknownWrites: outcomes.filter((item) => item.inserted === null).length,
    reused: outcomes.filter((item) => item.reused && item.status === 'stored-current-at-check')
      .length,
    pending: outcomes.filter((item) => item.status === 'pending-vector').length,
    failed: outcomes.filter(
      (item) =>
        item.status !== 'stored-current-at-check' &&
        item.status !== 'pending-vector' &&
        item.status !== 'cancelled',
    ).length,
    cancelled: outcomes.filter((item) => item.status === 'cancelled').length,
  };
}

/** Rejection preserves effects for reconciliation; it never acknowledges readiness. */
export class VectorBatchCancelledError extends Error {
  constructor(
    readonly accounting: VectorBatchResult,
    reason: unknown,
  ) {
    super('vector-migration/cancelled', { cause: reason });
    this.name = 'VectorBatchCancelledError';
  }
}

/**
 * Prepare derived rows only. The existing writer retains revision/owner fencing, work-item acknowledgement,
 * active-generation publication and rollback. Nothing here marks SQLite ready or changes an active pointer.
 */
export async function prepareVectorBatch(
  target: VectorStore,
  inputs: readonly VectorBatchInput[],
  deps: {
    qualify: (payload: VectorPayload) => Promise<SourceQualificationStatus>;
    previous?: VectorStore;
    signal?: AbortSignal;
    aliasDb?: Database.Database;
    spaceProbe?: {
      db?: Database.Database;
      projectId?: string;
      projectDir?: string;
      samples?: readonly VectorSpaceProbeSample[];
      loadSamples?: () =>
        | Promise<readonly VectorSpaceProbeSample[]>
        | readonly VectorSpaceProbeSample[];
      embedTexts: (
        texts: readonly string[],
        signal?: AbortSignal,
      ) => Promise<readonly (readonly number[] | Float32Array)[]>;
    };
  },
): Promise<VectorBatchResult> {
  const outcomes: VectorBatchOutcome[] = [];
  const captured = inputs.map((input) => ({
    ...input,
    payload: vectorPayloadSchema.parse(input.payload),
    vector: input.vector?.slice(),
  }));
  const keys = captured.map((input) => vectorPayloadKey(target.binding, input.payload));
  if (new Set(keys).size !== keys.length) throw new Error('vector-migration/duplicate-input');

  let spacesCompatible = false;
  const previousStore = deps.previous;
  if (
    previousStore !== undefined &&
    previousStore.binding.dimension === target.binding.dimension &&
    vectorScopeKey(previousStore.binding) === vectorScopeKey(target.binding)
  ) {
    if (previousStore.binding.spaceId === target.binding.spaceId) {
      spacesCompatible = true;
    } else if (deps.spaceProbe) {
      const probe = await probeVectorSpaceEquivalence({
        db: deps.spaceProbe.db ?? deps.aliasDb,
        projectId: deps.spaceProbe.projectId,
        projectDir: deps.spaceProbe.projectDir,
        oldSpaceKey: previousStore.binding.spaceId,
        newSpaceKey: target.binding.spaceId,
        oldDims: previousStore.binding.dimension,
        newDims: target.binding.dimension,
        samples: deps.spaceProbe.samples,
        loadSamples: deps.spaceProbe.loadSamples,
        embedTexts: deps.spaceProbe.embedTexts,
        signal: deps.signal,
      });
      spacesCompatible = probe.verdict === 'equivalent';
    } else if (deps.aliasDb) {
      spacesCompatible =
        readCachedSpaceEquivalence(
          deps.aliasDb,
          previousStore.binding.spaceId,
          target.binding.spaceId,
          target.binding.dimension,
        )?.verdict === 'equivalent';
    }
  }

  for (const input of captured) {
    const key = vectorPayloadKey(target.binding, input.payload);
    let reused = false,
      inserted: number | null = 0,
      writeStarted = false;
    // Each qualification receives an independent deep-parsed view, never the local storage snapshot.
    const qualify = () => deps.qualify(vectorPayloadSchema.parse(input.payload));
    try {
      deps.signal?.throwIfAborted();
      const before = await qualify();
      deps.signal?.throwIfAborted();
      if (before !== 'current') {
        outcomes.push({ key, status: before, reused, inserted });
        continue;
      }
      let vector = input.vector;
      if (
        vector === undefined &&
        previousStore !== undefined &&
        input.previousKey !== undefined &&
        spacesCompatible
      ) {
        const record = (await previousStore.get([input.previousKey])).get(input.previousKey);
        if (record !== undefined && canReuseVector(record, input.payload)) {
          vector = record.vector;
          reused = true;
        }
      }
      deps.signal?.throwIfAborted();
      if (vector === undefined) {
        outcomes.push({
          key,
          status: 'pending-vector',
          reused,
          inserted,
          reason: 'no-exact-space-occurrence-payload',
        });
        continue;
      }
      const record: VectorRecord = {
        payload: input.payload,
        vector: validateVector(vector, target.binding.dimension),
      };
      // Re-read after any storage/reuse await and before effects. Post-write revalidation is separately required.
      const atWrite = await qualify();
      deps.signal?.throwIfAborted();
      if (atWrite !== 'current') {
        outcomes.push({ key, status: atWrite, reused, inserted });
        continue;
      }
      writeStarted = true;
      inserted = (await target.put([record])).inserted;
      writeStarted = false;
      deps.signal?.throwIfAborted();
      const after = await qualify();
      deps.signal?.throwIfAborted();
      outcomes.push({
        key,
        status: after === 'current' ? 'stored-current-at-check' : after,
        reused,
        inserted,
      });
    } catch (error) {
      if (deps.signal?.aborted) {
        outcomes.push({
          key,
          status: 'cancelled',
          reused,
          inserted: writeStarted ? null : inserted,
          reason: String(error),
        });
        throw new VectorBatchCancelledError(summarize(outcomes), deps.signal.reason);
      }
      outcomes.push({
        key,
        status: 'failed',
        reused,
        inserted: writeStarted ? null : inserted,
        reason: String(error),
      });
    }
  }
  return summarize(outcomes);
}

/**
 * Probe whether a prior `closure_vector_payload` binding space is equivalent to `targetBinding`
 * using up to 3 general-scoped text samples from the active batch. Positive and negative verdicts
 * are memoized in `memo` and persisted to `vector_space_aliases`.
 */
export async function probeProjectionSpaceEquivalence(input: {
  db: Database.Database;
  ownerKind: string;
  projectId: string;
  projectDir?: string;
  oldBinding: VectorBinding;
  targetBinding: VectorBinding;
  items: ReadonlyArray<{
    entryId: string;
    text: string;
    image?: unknown;
    provenance?: Record<string, unknown>;
  }>;
  payloads: readonly VectorPayload[];
  memo: Map<string, boolean>;
  allowProbe: boolean;
  openStore: (binding: VectorBinding) => Promise<VectorStore>;
  embedTexts: (texts: readonly string[], signal?: AbortSignal) => Promise<readonly number[][]>;
  signal?: AbortSignal;
}): Promise<boolean> {
  const { db, oldBinding, targetBinding, memo } = input;
  if (oldBinding.spaceId === targetBinding.spaceId) return true;
  if (oldBinding.dimension !== targetBinding.dimension) return false;
  const hit = memo.get(oldBinding.spaceId);
  if (hit !== undefined) return hit;
  const cached = readCachedSpaceEquivalence(
    db,
    oldBinding.spaceId,
    targetBinding.spaceId,
    targetBinding.dimension,
  );
  if (cached) {
    const ok = cached.verdict === 'equivalent';
    memo.set(oldBinding.spaceId, ok);
    return ok;
  }
  if (!input.allowProbe || input.projectId === '00000') {
    memo.set(oldBinding.spaceId, false);
    return false;
  }
  const prevStore = await input.openStore(oldBinding);
  const samples: VectorSpaceProbeSample[] = [];
  for (let j = 0; j < input.items.length && samples.length < 12; j++) {
    const it = input.items[j]!;
    if (it.image || it.provenance?.ratingScope === 'adult_only') continue;
    const rows = db
      .prepare(
        'SELECT payload_key,binding_json,payload_json FROM closure_vector_payload WHERE owner_kind=? AND entry_id=? AND retired=0 AND owner_hash IS NOT NULL',
      )
      .all(input.ownerKind, it.entryId) as Array<{
      payload_key: string;
      binding_json: string;
      payload_json: string;
    }>;
    const match = rows.find((r) => {
      const b = vectorBindingSchema.safeParse(JSON.parse(r.binding_json));
      const p = vectorPayloadSchema.safeParse(JSON.parse(r.payload_json));
      return (
        b.success &&
        p.success &&
        b.data.spaceId === oldBinding.spaceId &&
        p.data.embeddingInputHash === input.payloads[j]!.embeddingInputHash
      );
    });
    if (!match) continue;
    const oldVec = (await prevStore.get([match.payload_key])).get(match.payload_key)?.vector;
    if (oldVec) samples.push({ text: it.text, oldVector: oldVec, ratingScope: 'general' });
  }
  const probe = await probeVectorSpaceEquivalence({
    db,
    projectId: input.projectId,
    projectDir: input.projectDir,
    oldSpaceKey: oldBinding.spaceId,
    newSpaceKey: targetBinding.spaceId,
    oldDims: oldBinding.dimension,
    newDims: targetBinding.dimension,
    samples,
    embedTexts: input.embedTexts,
    signal: input.signal,
  });
  const ok = probe.verdict === 'equivalent';
  memo.set(oldBinding.spaceId, ok);
  return ok;
}
