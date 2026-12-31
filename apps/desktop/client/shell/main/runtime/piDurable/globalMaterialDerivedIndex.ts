import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Material, SourceRef } from '@closure/shared-contracts';
import { sameSourceRevision } from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  currentGlobalMaterialOwnerBinding,
  materialFromRowSnapshot,
  derivedRelPathForMaterial,
  relInMaterialsOfSourcePath,
} from '../../db/materialIndexer';
import type { TargetVectorGeneration, VectorIntegrationOwner } from '../../db/vectorIntegration';
import type { DocumentParseIndexLocator } from '../../db/documentParseIndexConsumer';
import type { DocumentParseJob } from '@closure/media-research/research/documentParseJob';
import { DOCUMENT_PARSE_KEY_SEPARATOR } from '@closure/media-research/research/documentParseNativeStore';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import { readDocumentParseArtifact } from '@closure/media-research/research/documentParseArtifacts';
import { assertDocumentParserConfigCurrent } from '@closure/media-research/research/docParserConfigV2';
import type { GlobalEmbeddingRequestContext } from '@closure/pi-runtime-host/model/localEmbedding/types';
import { observeSourceLive } from '../../fs/sourceObserver';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import type {
  GlobalMaterialOwnerRuntime,
  CapturedGlobalMaterialAuthorization,
} from './globalMaterialOwner';
import type { RunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  globalDocumentParserPending,
  type GlobalParserDocumentRow,
} from './globalDocumentParserPending';
import type { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

export interface GlobalMaterialDerivedIndexSource {
  readonly source: SourceRef;
  readonly documentParse?: DocumentParseIndexLocator;
}
export interface GlobalMaterialDerivedIndexInput {
  readonly capture: CapturedGlobalMaterialAuthorization;
  readonly sources: readonly GlobalMaterialDerivedIndexSource[];
  /** Actual Core candidate/live owner; its guard includes selection/config epoch. This is not author permission. */
  readonly modelOwner: Pick<
    VectorIntegrationOwner,
    'provider' | 'selectionRevision' | 'assertCurrent' | 'resources'
  >;
  /** Existing trusted Main policy resolver, exactly as used by ordinary native operation capture. No default plan is invented. */
  readonly plans: RunBudgetPlanStore;
  readonly runPlan: { readonly planId: string };
  readonly signal?: AbortSignal;
}
export type GlobalMaterialDerivedIndexRequest = Omit<
  GlobalEmbeddingRequestContext,
  'namespace' | 'assertCurrent'
>;
export interface GlobalMaterialDerivedIndexAction {
  readonly requestId: string;
  readonly conversationId: string;
  assertCurrent(): void;
  /** Enter the actual writer/build/readback scope without predicting its private request IDs. */
  execute<T>(work: () => Promise<T>): Promise<T>;
  /** The producer supplies its actual private request/generation immediately before dispatch. */
  run<T>(
    source: SourceRef,
    request: GlobalMaterialDerivedIndexRequest,
    execute: (context: GlobalEmbeddingRequestContext) => Promise<T>,
  ): Promise<T>;
  /** Joins the actual target lifetime. Caller closes this action after final readback/cleanup. */
  bindTarget(target: TargetVectorGeneration): TargetVectorGeneration;
  /** Ordinary writer callers close only after publication/readback/finally disposal. Joins entered work. */
  close(): Promise<void>;
}
/** Failed admission still owns native revocation. Reconciliation only cancels
 * that same conversation and releases its existing accepted lifetime. */
export class GlobalMaterialDerivedIndexAdmissionError extends AggregateError {
  constructor(
    readonly conversationId: string,
    admissionError: unknown,
    revokeError: unknown,
    private readonly retryRevocation: () => Promise<void>,
  ) {
    super(
      [admissionError, revokeError],
      'global-material-derived-index-admission-revocation-failed',
      { cause: admissionError },
    );
    this.name = 'GlobalMaterialDerivedIndexAdmissionError';
  }
  reconcile(): Promise<void> {
    return this.retryRevocation();
  }
}
interface GlobalMaterialIndexInventoryFrame {
  readonly materials: readonly { readonly material: Material; readonly source?: SourceRef }[];
  readonly retainedJobs: readonly DocumentParseJob[];
  /** Includes complete registered membership, even when zero refs are eligible. */
  assertCurrent(): void;
}
export interface GlobalMaterialIndexInventory extends GlobalMaterialIndexInventoryFrame {
  /** Qualified current native source-index members, never a model permission. */
  readonly currentDocumentParseLocators: readonly DocumentParseIndexLocator[];
}
const fail = (reason: string): never => {
  throw new Error('global-material-derived-index-' + reason);
};

/** Committed existing repositories only. Never registers a parser or opens a runtime/store. */
export async function readGlobalMaterialIndexInventoryFrame(
  owner: GlobalMaterialOwnerRuntime,
  adapter: BetterSqliteAdapter,
  current: () => void,
  readDocuments: () => GlobalParserDocumentRow[],
  readSourceIndexes: () => GlobalParserDocumentRow[],
): Promise<
  GlobalMaterialIndexInventoryFrame & { readonly documentParseSourceIds: readonly string[] }
> {
  const readRows = () => {
    current();
    const dbPath = path.resolve(getDb().name),
      expectedPath = path.join(owner.resourceRoots.registryStateRoot, 'projects.db');
    const canonicalPath = (value: string) => {
      try {
        return path.normalize(realpathSync.native(value));
      } catch {
        return path.normalize(value);
      }
    };
    if (
      nativeSourceHash(currentGlobalMaterialOwnerBinding()) !== nativeSourceHash(owner.binding) ||
      (dbPath !== expectedPath && canonicalPath(dbPath) !== canonicalPath(expectedPath))
    )
      fail('registry-owner-mismatch');
    return getDb()
      .prepare("SELECT * FROM closure_material WHERE scope='global' ORDER BY material_id")
      .all();
  };
  const prefix = JSON.stringify(owner.binding.scope) + DOCUMENT_PARSE_KEY_SEPARATOR;
  const readJobs = () => {
    current();
    const rows = readDocuments();
    globalDocumentParserPending(rows, owner.binding.scope);
    return rows.filter((row) => row.key_value.startsWith(prefix));
  };
  const readIndexes = () => {
    current();
    return readSourceIndexes().filter((row) => {
      const key: unknown = row.key_value;
      if (typeof key !== 'string') return fail('parser-source-index-invalid');
      return key.startsWith(prefix);
    });
  };
  // Respect the same native writer queue before observing committed docs.
  await adapter.transactionSyncQueued(() => {
    current();
  });
  const rows = readRows(),
    docs = readJobs(),
    indexes = readIndexes();
  const materials = rows.map((row) => {
    const material = materialFromRowSnapshot(JSON.stringify(row));
    if (!material || material.scope !== 'global' || material.projectId !== null)
      return fail('registry-row-unavailable');
    const observed = observeSourceLive(owner.resourceRoots.materialsRoot, {
      work: { namespace: 'global' },
      domain: 'material',
      sourceId: material.materialId,
    });
    return { material, ...(observed.ok ? { source: observed.observation.ref } : {}) };
  });
  const retainedJobs: DocumentParseJob[] = docs.map((row) => JSON.parse(row.content!));
  // Index-owned chapter/span/quality/status bookkeeping may change during COW
  // activation. Registered source membership and author-owned facts may not.
  const membership = (values: readonly unknown[]) =>
    values.map((value) => {
      const material = materialFromRowSnapshot(JSON.stringify(value));
      if (!material) return fail('registry-row-unavailable');
      return {
        materialId: material.materialId,
        scope: material.scope,
        projectId: material.projectId,
        name: material.name,
        format: material.format,
        provenance: material.provenance,
        contentHash: material.contentHash,
        sourceByteHash: material.sourceByteHash ?? null,
        deletePending: material.status === 'delete-pending',
      };
    });
  const rowHash = nativeSourceHash(membership(rows)),
    docHash = nativeSourceHash(docs),
    indexHash = nativeSourceHash(indexes);
  const assertCurrent = () => {
    current();
    if (
      nativeSourceHash(membership(readRows())) !== rowHash ||
      nativeSourceHash(readJobs()) !== docHash ||
      nativeSourceHash(readIndexes()) !== indexHash
    )
      fail('inventory-changed');
    for (const { material, source } of materials)
      if (source) {
        const live = observeSourceLive(owner.resourceRoots.materialsRoot, source);
        if (!live.ok || !sameSourceRevision(source, live.observation.ref))
          fail('source-changed:' + material.materialId);
      }
  };
  // Presence only: the registered factory alone chooses a current job. Keep
  // orphan job history and empty indexes without interpreting their order here.
  const documentParseSourceIds = [
    ...new Set([
      ...indexes.map((row) => row.key_value.slice(prefix.length)),
      ...retainedJobs.map((job) => job.sourceId),
    ]),
  ];
  assertCurrent();
  return {
    materials: structuredClone(materials),
    retainedJobs: structuredClone(retainedJobs),
    documentParseSourceIds,
    assertCurrent,
  };
}

export async function captureGlobalMaterialDerivedIndexSources(
  owner: GlobalMaterialOwnerRuntime,
  sources: readonly GlobalMaterialDerivedIndexSource[],
  inventory: GlobalMaterialIndexInventoryFrame,
  artifactRoot: string,
) {
  if (
    !sources.length ||
    new Set(sources.map((item) => item.source.sourceId)).size !== sources.length
  )
    fail('sources-required');
  const guards: Array<() => void> = [];
  const fileGuards: Array<() => void> = [];
  const originals = [];
  for (const selected of sources) {
    const ref = structuredClone(selected.source);
    const entry = inventory.materials.find((item) => item.material.materialId === ref.sourceId);
    if (
      ref.work.namespace !== 'global' ||
      ref.domain !== 'material' ||
      !ref.globalMaterialOwner ||
      nativeSourceHash(ref.globalMaterialOwner) !== nativeSourceHash(owner.binding) ||
      !entry?.source ||
      !sameSourceRevision(ref, entry.source) ||
      !ref.contentHash ||
      entry.material.status === 'delete-pending'
    )
      return fail('source-unqualified');
    const material = entry.material,
      rel = relInMaterialsOfSourcePath(material),
      derived = derivedRelPathForMaterial(material);
    if (!rel || !derived) return fail('source-path-unavailable');
    const raw = readDocumentParseSource(
      path.join(owner.resourceRoots.materialsRoot, rel),
      owner.resourceRoots.materialsRoot,
    );
    const text = readNativeConsumedFile(
      path.join(owner.resourceRoots.materialsRoot, derived),
      owner.resourceRoots.materialsRoot,
    );
    if (
      !text.bytes ||
      (material.sourceByteHash !== undefined &&
        material.sourceByteHash !== `sha256:${raw.source.sha256}`)
    )
      fail('source-unavailable');
    const assertSource = () => {
      const observed = observeSourceLive(owner.resourceRoots.materialsRoot, ref);
      const row = getDb()
        .prepare("SELECT status FROM closure_material WHERE material_id=? AND scope='global'")
        .get(material.materialId) as { status: string } | undefined;
      if (
        !row ||
        row.status === 'delete-pending' ||
        !observed.ok ||
        !sameSourceRevision(ref, observed.observation.ref) ||
        nativeSourceHash(
          readDocumentParseSource(
            path.join(owner.resourceRoots.materialsRoot, rel),
            owner.resourceRoots.materialsRoot,
          ).source,
        ) !== nativeSourceHash(raw.source) ||
        nativeSourceHash(
          readNativeConsumedFile(
            path.join(owner.resourceRoots.materialsRoot, derived),
            owner.resourceRoots.materialsRoot,
          ).source,
        ) !== nativeSourceHash(text.source)
      )
        fail('source-changed');
    };
    let parsed;
    if (selected.documentParse) {
      if (
        selected.documentParse.sourceId !== ref.sourceId ||
        nativeSourceHash(selected.documentParse.namespace) !== nativeSourceHash(owner.binding.scope)
      )
        fail('parsed-membership-mismatch');
      const observed = await owner.documentParseIndexRead(selected.documentParse);
      observed.assertCurrent();
      guards.push(observed.assertCurrent);
      const manifestHash = observed.job.manifestHash;
      if (!manifestHash) return fail('parsed-artifact-unqualified');
      // These existing file/config readers are safe inside the native writer
      // transaction; the full observation also opens native transactions.
      fileGuards.push(() => {
        assertDocumentParserConfigCurrent(observed.job.original.config);
        readDocumentParseArtifact(artifactRoot, observed.job.jobId, {
          sourceByteHash: observed.job.original.sourceByteHash,
          recipeHash: observed.artifact.recipeHash,
          archiveHash: observed.artifact.archiveHash,
          manifestHash,
        });
      });
      // The actual reader selects the unique qualified native publication,
      // including legacy jobs without a persisted request link. Do not reselect here.
      const requestId = observed.globalPublicationRequestId;
      if (requestId === undefined) return fail('parsed-publication-unqualified');
      const original = owner
        .readRetainedParserOriginals(observed.job.original.sourcePath)
        .find((item) => item.locator.requestId === requestId);
      const completion = original && owner.readParserPublicationCompletion(original);
      if (!original || !completion || completion.originalRequestId !== requestId)
        return fail('parsed-publication-unqualified');
      observed.assertCurrent();
      parsed = {
        locator: structuredClone(selected.documentParse),
        original,
        completion,
        nativeJob: structuredClone(observed.job),
        artifactHash: observed.job.manifestHash,
      };
    }
    fileGuards.push(assertSource);
    guards.push(assertSource);
    assertSource();
    originals.push({
      source: ref,
      material: structuredClone(material),
      raw: raw.source,
      derived: text.source,
      ...(parsed ? { parsed } : {}),
    });
  }
  return {
    originals,
    assertCurrent() {
      for (const guard of guards) guard();
    },
    assertSourceFilesCurrent() {
      for (const guard of fileGuards) guard();
    },
  };
}
