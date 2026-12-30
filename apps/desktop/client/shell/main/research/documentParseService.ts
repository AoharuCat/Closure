import {
  createDocumentParseIndexConsumer,
  type DocumentParseIndexRead,
} from '../db/documentParseIndexConsumer';
export type { DocumentParseIndexRead } from '../db/documentParseIndexConsumer';
import { createHash } from 'node:crypto';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMineruNativeQuiescence } from './mineruLeaseProvider';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import type { ParseDocumentResult } from '../ipc/toolHandlers/parseDocumentHandlers';
import {
  foldPathForDenyOrKey,
  type DocumentParseAction,
  type DocumentParseState,
  type DocumentParseTarget,
  type DocumentParseAssetView,
  type PiNativeGlobalMaterialScope,
  type Material,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  sameSourceIdentity,
  sameSourceRevision,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type {
  GlobalMaterialOwnerRuntime,
  CapturedGlobalMaterialAuthorization,
} from '../runtime/piDurable/globalMaterialOwner';
import { getDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { captureCurrentMainFrame } from '../security/guardedIpc';
import { getSenderWatchedProjectDir } from '@closure/shell-core/core/watchedProjectRegistry';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  getMaterialRow,
  materialFromRowSnapshot,
  resolveMaterialLane,
  upsertMaterialRow,
  withMaterialResourceAdmission,
  type MaterialLane,
} from '../db/materialIndexer';
import {
  derivedRelPathFor,
  normalizeMaterialRelPath,
} from '@closure/shell-core/core/materialPaths';
import { sendMaterialChanged } from '@closure/shell-core/core/materialNotify';
// biome-ignore format: keep port dispatch within god-file line budget
const readGlobalMaterialPublication = (...args: unknown[]) => { const fn = getDbRuntimePorts().globalMaterialPublication?.readGlobalMaterialPublication; if (typeof fn !== 'function') throw new Error('core-port-unregistered:dbRuntimePorts.globalMaterialPublication.readGlobalMaterialPublication'); return fn(...args) as ReturnType<typeof import('../runtime/piDurable/globalMaterialPublication').readGlobalMaterialPublication>; };
// biome-ignore format: keep port dispatch within god-file line budget
const ingestMaterial = (...args: unknown[]) => { const fn = getDbRuntimePorts().materialIngest?.ingestMaterial; if (typeof fn !== 'function') throw new Error('core-port-unregistered:dbRuntimePorts.materialIngest.ingestMaterial'); return fn(...args) as ReturnType<typeof import('../ipc/toolHandlers/materialIngest').ingestMaterial>; };
import {
  readEffectiveDocParserV2View,
  captureDocumentParserConfig,
  assertDocumentParserConfigCurrent,
} from '@closure/media-research/research/docParserConfigV2';
import {
  checkAutoOnlineCloudEgress,
  throwIfExplicitOnlineCloudBlocked,
} from '@closure/media-research/research/mineruCloudEgressPolicy';
import { captureDocumentParserRuntime } from '@closure/media-research/research/documentParserRuntime';
import {
  createDocumentParseNativeStore,
  type DocumentParseNativeStore,
} from '@closure/media-research/research/documentParseNativeStore';
import {
  newDocumentParseJob,
  executeDocumentParseJob,
  documentParseJobView,
  documentParseRecipe,
  stopDocumentParseWaiting,
  documentParseExecutionKey,
  prepareNativeDocumentParseJob,
  reconcileDocumentParseUpstream,
  safeDocumentParseReason,
  type DocumentParseJob,
  type DocumentParseExecutionContext,
  type DocumentParseOriginal,
  type DocumentParseJobOriginal,
  type DocumentParseNativeInboxOriginal,
} from '@closure/media-research/research/documentParseJob';
import {
  readDocumentParseArtifact,
  readDocumentParseArtifactMetadata,
  readDocumentParseAsset,
  readDocumentParseImage,
  readDocumentParseDownload,
  retainDocumentParseDownload,
  type DocumentParseArtifact,
  type DocumentParseImageRead,
} from '@closure/media-research/research/documentParseArtifacts';
import { documentParseIndexInput } from '@closure/media-research/research/documentParseIndexInput';
import { captureDocumentParsePublication } from '@closure/media-research/research/documentParsePublication';
import {
  readDocumentParseSource,
  type DocumentParseNativeInboxContext,
} from '@closure/media-research/research/documentParseSource';
export type { DocumentParseNativeInboxContext, DocumentParseImageRead };
type AnyParseJob = DocumentParseJob<DocumentParseJobOriginal>;
const materialJob = (job: AnyParseJob): job is DocumentParseJob =>
  job.original.sourceKind !== 'native-inbox';
const inboxJob = (job: AnyParseJob): job is DocumentParseJob<DocumentParseNativeInboxOriginal> =>
  job.original.sourceKind === 'native-inbox';
interface Owner {
  runtime: ClosurePiDurableRuntime;
  store: DocumentParseNativeStore<DocumentParseJobOriginal>;
  namespace:
    | { kind: 'project'; projectPath: string; workId: string; registryId: string }
    | PiNativeGlobalMaterialScope;
  artifactRoot: string;
  assertCurrent(): void;
  global?: GlobalMaterialOwnerRuntime;
  sealed: boolean;
  waitAbort: AbortController;
  activeActions: Set<Promise<unknown>>;
  waitingJobs: Map<string, number>;
  indexArtifact?: DocumentParseIndexConsumer;
  indexResources?: DocumentParseIndexResources;
}
export interface DocumentParseIndexContext {
  job: DocumentParseJob;
  artifact: DocumentParseArtifact;
  regions: ReturnType<typeof documentParseIndexInput>;
  assertCurrent(): void;
  readImage(assetToken: string): Promise<DocumentParseImageRead>;
}
export type DocumentParseIndexConsumer = (context: DocumentParseIndexContext) => Promise<void>;
export type DocumentParseIndexWrite = ReturnType<
  typeof createDocumentParseIndexConsumer
>['indexArtifact'];
export type DocumentParseIndexReadCurrent = ReturnType<
  typeof createDocumentParseIndexConsumer
>['readCurrent'];
export interface DocumentParseIndexResources {
  readonly documentParseIndexRead: DocumentParseIndexRead;
  readonly documentParseIndexReadCurrent: DocumentParseIndexReadCurrent;
  readonly indexDocumentParseArtifact: DocumentParseIndexWrite;
}
export type DocumentParseNativeOwnerRegistration = (() => void) &
  DocumentParseIndexResources & {
    sealIntake(): void;
    stopWaiting(): void;
    drain(): Promise<void>;
  };
export type DocumentParseRetainedReadState =
  'retained' | 'partial' | 'unknown' | 'stale' | 'mismatched' | 'unextracted' | 'unavailable';
export interface DocumentParseRetainedArtifactFacts {
  jobId: string;
  sourceByteHash: string;
  recipeHash: string;
  archiveHash: string;
  manifestHash: string;
  coverage: DocumentParseArtifact['coverage'];
  parserVersion?: string;
  actualBackend?: DocumentParseArtifact['actualBackend'];
  actualTier?: string;
}
export interface DocumentParseRetainedProvenance {
  namespace: DocumentParseOriginal['namespace'];
  sourceRef: DocumentParseOriginal['sourceRef'];
  sourceId: string;
  sourcePath: string;
  sourceByteHash: string;
  sourceInput: DocumentParseOriginal['sourceInput'];
  requestedRecipe: DocumentParseOriginal['recipe'];
  requestedRecipeHash: string;
  actualRecipeHash?: string;
  status: DocumentParseJob['status'];
  stages: DocumentParseJob['stages'];
  coverage: DocumentParseJob['coverage'];
  parserVersion?: string;
  actualBackend?: DocumentParseArtifact['actualBackend'];
  actualTier?: string;
  reason?: string;
  artifact?: DocumentParseRetainedArtifactFacts;
}
export interface DocumentParseRegisteredMaterialBasis {
  sourceByteHash: string;
  contentHash: string;
}
export type DocumentParseRetainedRead =
  | {
      state: 'retained';
      content: string;
      pages: number;
      assertCurrent: () => void;
      provenance: DocumentParseRetainedProvenance;
      registeredMaterialBasis?: DocumentParseRegisteredMaterialBasis;
    }
  | {
      state: 'partial' | 'unknown' | 'stale' | 'mismatched';
      reason: string;
      provenance?: DocumentParseRetainedProvenance;
      registeredMaterialBasis?: DocumentParseRegisteredMaterialBasis;
    }
  | {
      state: 'unextracted' | 'unavailable';
      reason: string;
      provenance?: DocumentParseRetainedProvenance;
      registeredMaterialBasis?: DocumentParseRegisteredMaterialBasis;
    };
const owners = new Map<string, Owner>();
interface OwnerOpening {
  epoch: number;
  active: boolean;
  fence?: DocumentParseLifecycleFence;
}
function emitDocParseFailure(
  projectPath: string | undefined,
  runId: string,
  reason?: string,
): void {
  const msg = reason || '文档解析执行失败';
  emitRuntimeIncident({
    ...(projectPath ? { projectPath } : {}),
    subsystem: 'document-parse',
    category: 'task_failed',
    tier: 'B',
    recoverable: false,
    runId,
    title: '文档解析任务失败',
    summary: msg,
    errorMessage: msg,
  });
}
const openingScope = new AsyncLocalStorage<OwnerOpening>();
const ownerOpenings = new Set<Promise<unknown>>();
const retiredRuntimes = new WeakSet<ClosurePiDurableRuntime>();
let intakeEpoch = 0;
let intakeFence: DocumentParseLifecycleFence | undefined;
export interface DocumentParseLifecycleFence {
  stopWaiting(): void;
  drain(): Promise<void>;
  resume(): void;
  rebind<T>(open: () => Promise<T>): Promise<T>;
}
function assertOpeningCurrent(scope: OwnerOpening): void {
  if (!scope.active || scope.epoch !== intakeEpoch)
    throw new Error('mineru-native-owner-opening-expired');
}
function enterOwnerOpening<T>(open: () => T, fence?: DocumentParseLifecycleFence): T {
  const scope: OwnerOpening = { epoch: intakeEpoch, active: true, ...(fence ? { fence } : {}) };
  let result: T;
  try {
    result = openingScope.run(scope, open);
  } catch (error) {
    scope.active = false;
    throw error;
  }
  if (result instanceof Promise) {
    ownerOpenings.add(result);
    const settled = () => {
      scope.active = false;
      ownerOpenings.delete(result);
    };
    void result.then(settled, settled);
  } else scope.active = false;
  return result;
}
export function withDocumentParseNativeOwnerOpening<T>(open: () => T): T {
  const parent = openingScope.getStore();
  if (parent) assertOpeningCurrent(parent);
  if (intakeFence && parent?.fence !== intakeFence) throw new Error('mineru-native-intake-sealed');
  return enterOwnerOpening(open, parent?.fence);
}
function assertRegistrationOpen(): void {
  const scope = openingScope.getStore();
  if (scope) assertOpeningCurrent(scope);
  if (intakeFence && scope?.fence !== intakeFence) throw new Error('mineru-native-intake-sealed');
  if (intakeEpoch !== 0 && !scope) throw new Error('mineru-native-owner-opening-required');
}
function stopOwnerWaiting(owner: Owner): void {
  owner.waitAbort.abort();
  for (const key of owner.waitingJobs.keys()) stopDocumentParseWaiting(key);
}
export function sealDocumentParseIntake(): DocumentParseLifecycleFence {
  if (intakeFence) return intakeFence;
  intakeEpoch++;
  const observed = new Set<Promise<unknown>>(),
    failures: unknown[] = [];
  let rebinding = false;
  const current = () => {
    if (intakeFence !== fence) throw new Error('mineru-native-intake-fence-expired');
  };
  const observe = () => {
    for (const flight of [
      ...ownerOpenings,
      ...[...owners.values()].flatMap((owner) => [...owner.activeActions]),
    ]) {
      if (observed.has(flight)) continue;
      observed.add(flight);
      void flight.then(undefined, (error) => {
        failures.push(error);
      });
    }
  };
  const assertSettled = () => {
    if (
      ownerOpenings.size ||
      [...owners.values()].some((owner) => owner.activeActions.size || owner.waitingJobs.size)
    )
      throw new Error('mineru-native-owner-drain-required');
  };
  const reopen = () => {
    current();
    assertSettled();
    for (const owner of owners.values()) {
      owner.assertCurrent();
      if (owner.sealed) throw new Error('mineru-native-owner-intake-sealed');
    }
    for (const owner of owners.values())
      if (owner.waitAbort.signal.aborted) owner.waitAbort = new AbortController();
    intakeFence = undefined;
  };
  const fence: DocumentParseLifecycleFence = {
    stopWaiting() {
      current();
      for (const owner of owners.values()) stopOwnerWaiting(owner);
    },
    async drain() {
      current();
      if (rebinding) throw new Error('mineru-native-owner-rebind-in-progress');
      for (;;) {
        observe();
        await Promise.allSettled([...observed]);
        current();
        observe();
        if (
          ownerOpenings.size === 0 &&
          [...owners.values()].every(
            (owner) => owner.activeActions.size === 0 && owner.waitingJobs.size === 0,
          )
        )
          break;
      }
      if (failures.length) throw new AggregateError(failures, 'mineru-native-owner-drain-failed');
    },
    resume() {
      current();
      if (rebinding) throw new Error('mineru-native-owner-rebind-in-progress');
      reopen();
    },
    async rebind(open) {
      current();
      if (rebinding) throw new Error('mineru-native-owner-rebind-in-progress');
      assertSettled();
      if (owners.size) throw new Error('mineru-native-owner-unregister-required');
      rebinding = true;
      try {
        const value = await enterOwnerOpening(open, fence);
        reopen();
        return value;
      } finally {
        rebinding = false;
      }
    },
  };
  intakeFence = fence;
  observe();
  return fence;
}
const localHandoff = createMineruNativeQuiescence(owners);
export const withDocumentParseLocalQuiescence = localHandoff.withQuiescence;
const foldProjectPath = (p: string) => foldPathForDenyOrKey(path.resolve(p));
const ownerKey = (target: DocumentParseTarget) =>
  target.scope === 'global' ? 'global' : foldProjectPath(target.projectPath);
function sameIndexNamespace(
  a: DocumentParseOriginal['namespace'],
  b: DocumentParseOriginal['namespace'],
): boolean {
  if (a.kind === 'project')
    return (
      b.kind === 'project' &&
      foldProjectPath(a.projectPath) === foldProjectPath(b.projectPath) &&
      a.workId === b.workId &&
      a.registryId === b.registryId
    );
  return (
    b.kind === 'global-materials' &&
    a.storeId === b.storeId &&
    a.libraryId === b.libraryId &&
    a.libraryGeneration === b.libraryGeneration &&
    a.rootBindingRevision === b.rootBindingRevision
  );
}
/** Routes only an already registered pair; never opens or activates a native owner. */
export function getDocumentParseIndexResources(
  namespace: DocumentParseOriginal['namespace'],
): DocumentParseIndexResources {
  const owner = owners.get(
    namespace.kind === 'global-materials' ? 'global' : foldProjectPath(namespace.projectPath),
  );
  if (!owner?.indexResources) throw new Error('mineru-native-owner-unavailable');
  owner.assertCurrent();
  assertIntakeOpen(owner);
  if (owner.waitAbort.signal.aborted) throw new Error('waiting-stopped');
  if (!sameIndexNamespace(namespace, owner.namespace))
    throw new Error('mineru-index-namespace-mismatch');
  return owner.indexResources;
}
/** Called ONLY by the existing native owner once it owns the actual runtime.
 * This creates no storage/authority/queue and never bootstraps a missing journal. */
export function registerDocumentParseNativeOwner(input: {
  runtime: ClosurePiDurableRuntime;
  namespace: Owner['namespace'];
  artifactRoot: string;
  assertCurrent: () => void;
  global?: GlobalMaterialOwnerRuntime;
  indexArtifact?: DocumentParseIndexConsumer;
}): DocumentParseNativeOwnerRegistration {
  assertRegistrationOpen();
  localHandoff.assertOpen();
  input.assertCurrent();
  if (retiredRuntimes.has(input.runtime)) throw new Error('mineru-native-owner-runtime-retired');
  if (
    input.namespace.kind === 'global-materials' &&
    (!input.global ||
      JSON.stringify(input.global.binding.scope) !== JSON.stringify(input.namespace))
  )
    throw new Error('mineru-native-global-owner-mismatch');
  if (input.namespace.kind === 'project') {
    const work = resolveProjectWorkIdentity(input.namespace.projectPath);
    if (
      !work.ok ||
      work.identity.workId !== input.namespace.workId ||
      work.identity.registryId !== input.namespace.registryId
    )
      throw new Error('mineru-native-project-owner-mismatch');
  }
  const key =
    input.namespace.kind === 'global-materials'
      ? 'global'
      : foldProjectPath(input.namespace.projectPath);
  if (owners.has(key)) throw new Error('mineru-native-owner-already-registered');
  const assertRegistered = () => {
    input.assertCurrent();
    if (owners.get(key) !== owner) throw new Error('mineru-native-owner-unavailable');
  };
  const owner: Owner = {
    ...input,
    assertCurrent: assertRegistered,
    store: createDocumentParseNativeStore<DocumentParseJobOriginal>(
      input.runtime,
      JSON.stringify(input.namespace),
      assertRegistered,
    ),
    sealed: false,
    waitAbort: new AbortController(),
    activeActions: new Set(),
    waitingJobs: new Map(),
  };
  const writerScope = new AsyncLocalStorage<() => void>();
  const writerOriginals = new WeakMap<DocumentParseOriginal, () => void>();
  const materialStore: DocumentParseNativeStore = {
    async listAll() {
      return (await owner.store.listAll()).filter(materialJob);
    },
    async read(jobId) {
      const job = await owner.store.read(jobId);
      if (!job || !materialJob(job)) return undefined;
      const guard = writerScope.getStore();
      if (!guard) return job;
      const view = { ...job, original: structuredClone(job.original) };
      writerOriginals.set(view.original, guard);
      return view;
    },
    async list(sourceId, options) {
      return (await owner.store.list(sourceId, options)).filter(materialJob);
    },
    write: (job, version, assertCurrent) => owner.store.write(job, version, assertCurrent),
  };
  const consumer = createDocumentParseIndexConsumer({
    namespace: owner.namespace,
    runtime: input.runtime,
    store: materialStore,
    artifactRoot: owner.artifactRoot,
    assertOwnerCurrent() {
      assertRegistered();
      writerScope.getStore()?.();
    },
    globalOwner: input.global,
    assertSourceCurrent(original) {
      writerOriginals.get(original)?.();
      if (!sameIndexNamespace(original.namespace, owner.namespace))
        throw new Error('mineru-index-namespace-mismatch');
      const target: DocumentParseTarget =
        owner.namespace.kind === 'project'
          ? {
              scope: 'project',
              projectPath: owner.namespace.projectPath,
              materialId: original.sourceRef.sourceId,
            }
          : { scope: 'global', materialId: original.sourceRef.sourceId };
      const resolved = resolve(target);
      if (resolved.owner !== owner) throw new Error('mineru-index-namespace-mismatch');
      assertSource(resolved, original);
    },
  });
  owner.indexArtifact ??= (context) =>
    writerScope.exit(() => consumer.indexArtifact(context.job, context.artifact));
  const documentParseIndexRead: DocumentParseIndexRead = async (locator) => {
    assertIntakeOpen(owner);
    const flight = Promise.resolve().then(() => writerScope.exit(() => consumer.read(locator)));
    owner.activeActions.add(flight);
    const settled = () => {
      owner.activeActions.delete(flight);
    };
    void flight.then(settled, settled);
    return flight;
  };
  const documentParseIndexReadCurrent: DocumentParseIndexReadCurrent = async (sourceId) => {
    assertIntakeOpen(owner);
    assertRegistered();
    const flight = Promise.resolve().then(() =>
      writerScope.exit(async () => {
        const observation = await consumer.readCurrent(sourceId);
        assertRegistered();
        observation?.assertCurrent();
        return observation;
      }),
    );
    owner.activeActions.add(flight);
    const settled = () => {
      owner.activeActions.delete(flight);
    };
    void flight.then(settled, settled);
    return flight;
  };
  const indexDocumentParseArtifact: DocumentParseIndexWrite = async (job, artifact) => {
    const signal = owner.waitAbort.signal;
    const assertCurrent = () => {
      assertRegistered();
      assertIntakeOpen(owner);
      if (signal.aborted) throw new Error('waiting-stopped');
    };
    assertCurrent();
    if (!sameIndexNamespace(job.original.namespace, owner.namespace))
      throw new Error('mineru-index-namespace-mismatch');
    // The actual consumer captures its inputs synchronously before its first await.
    const flight = writerScope.run(assertCurrent, async () => {
      await consumer.indexArtifact(job, artifact);
      assertCurrent();
    });
    owner.activeActions.add(flight);
    const settled = () => {
      owner.activeActions.delete(flight);
    };
    void flight.then(settled, settled);
    return flight;
  };
  owner.indexResources = Object.freeze({
    documentParseIndexRead,
    documentParseIndexReadCurrent,
    indexDocumentParseArtifact,
  });
  owners.set(key, owner);
  const unregister = () => {
    if (owner.activeActions.size !== 0 || owner.waitingJobs.size !== 0)
      throw new Error('mineru-native-owner-drain-required');
    localHandoff.assertOpen();
    if (owners.get(key) === owner) {
      owners.delete(key);
      owner.sealed = true;
      retiredRuntimes.add(input.runtime);
    }
  };
  return Object.assign(unregister, {
    ...owner.indexResources,
    sealIntake() {
      owner.sealed = true;
    },
    stopWaiting() {
      stopOwnerWaiting(owner);
    },
    async drain() {
      for (;;) {
        const pending = [...owner.activeActions];
        if (pending.length === 0) return;
        const settled = await Promise.allSettled(pending);
        const failed = settled.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failed) throw failed.reason;
      }
    },
  });
}
function assertIntakeOpen(owner: Owner): void {
  if (intakeFence) throw new Error('mineru-native-intake-sealed');
  localHandoff.assertOpen();
  if (owner.sealed) throw new Error('mineru-native-owner-intake-sealed');
}
// A reservation lives exactly until the entered read settles. Returned source
// assertions remain guards, not a lease authorizing later reads after sealing.
function enterOwnerRead(owner: Owner, accepted = false): () => void {
  if (!accepted) assertIntakeOpen(owner);
  owner.assertCurrent();
  let finish!: () => void;
  const flight = new Promise<void>((resolve) => {
    finish = resolve;
  });
  owner.activeActions.add(flight);
  return () => {
    owner.activeActions.delete(flight);
    finish();
  };
}
function resolve(target: DocumentParseTarget) {
  const owner = owners.get(ownerKey(target));
  if (!owner) throw new Error('mineru-native-owner-unavailable');
  owner.assertCurrent();
  const material = getMaterialRow(target.materialId);
  const lane: MaterialLane =
    target.scope === 'global'
      ? { scope: 'global' }
      : { scope: 'project', projectDir: target.projectPath };
  const resolved = resolveMaterialLane(lane);
  if (
    !material ||
    !resolved ||
    material.scope !== target.scope ||
    material.projectId !== resolved.projectId ||
    material.status === 'delete-pending' ||
    material.format !== 'pdf'
  )
    throw new Error('mineru-material-unavailable');
  const sourcePath =
    target.scope === 'project'
      ? material.provenance.sourcePath.replace(/^materials\//, '')
      : material.provenance.sourcePath;
  const rel = normalizeMaterialRelPath(sourcePath);
  if (!rel || rel !== sourcePath) throw new Error('mineru-source-path-invalid');
  const full = path.join(resolved.materialsRoot, rel),
    derived = path.join(resolved.materialsRoot, derivedRelPathFor(rel));
  assertWithinProject(resolved.materialsRoot, full);
  assertWithinProject(resolved.materialsRoot, derived);
  return { owner, material, lane, resolved, rel, full, derived, target };
}
type Resolved = ReturnType<typeof resolve>;
function artifactExpected(job: AnyParseJob) {
  return {
    archiveHash: job.archiveHash!,
    sourceByteHash: job.original.sourceByteHash,
    recipeHash: job.actualRecipeHash ?? job.recipeHash,
    manifestHash: job.manifestHash ?? '',
  };
}
function artifactFor(owner: Owner, job: AnyParseJob): DocumentParseArtifact | undefined {
  return job.stages.persist === 'done' && job.archiveHash
    ? readDocumentParseArtifact(owner.artifactRoot, job.jobId, artifactExpected(job))
    : undefined;
}
function artifactMetadataFor(owner: Owner, job: AnyParseJob): DocumentParseArtifact | undefined {
  return job.stages.persist === 'done' && job.archiveHash
    ? readDocumentParseArtifactMetadata(owner.artifactRoot, job.jobId, artifactExpected(job))
    : undefined;
}
function retainedProvenance(
  job: DocumentParseJob,
  artifact?: DocumentParseArtifact,
): DocumentParseRetainedProvenance {
  return {
    namespace: structuredClone(job.original.namespace),
    sourceRef: structuredClone(job.original.sourceRef),
    sourceId: job.sourceId,
    sourcePath: job.original.sourcePath,
    sourceByteHash: job.original.sourceByteHash,
    sourceInput: structuredClone(job.original.sourceInput),
    requestedRecipe: structuredClone(job.original.recipe),
    requestedRecipeHash: job.recipeHash,
    ...(job.actualRecipeHash ? { actualRecipeHash: job.actualRecipeHash } : {}),
    status: job.status,
    stages: { ...job.stages },
    coverage: job.coverage,
    ...((artifact?.parserVersion ?? job.parserVersion)
      ? { parserVersion: artifact?.parserVersion ?? job.parserVersion }
      : {}),
    ...(artifact?.actualBackend ? { actualBackend: artifact.actualBackend } : {}),
    ...((artifact?.actualTier ?? job.actualTier)
      ? { actualTier: artifact?.actualTier ?? job.actualTier }
      : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    ...(artifact
      ? {
          artifact: {
            jobId: artifact.jobId,
            sourceByteHash: artifact.sourceByteHash,
            recipeHash: artifact.recipeHash,
            archiveHash: artifact.archiveHash,
            manifestHash: job.manifestHash ?? '',
            coverage: artifact.coverage,
            ...(artifact.parserVersion ? { parserVersion: artifact.parserVersion } : {}),
            ...(artifact.actualBackend ? { actualBackend: artifact.actualBackend } : {}),
            ...(artifact.actualTier ? { actualTier: artifact.actualTier } : {}),
          },
        }
      : {}),
  };
}
function registeredMaterialBasis(row: Material): DocumentParseRegisteredMaterialBasis | undefined {
  return row.sourceByteHash
    ? { sourceByteHash: row.sourceByteHash, contentHash: row.contentHash }
    : undefined;
}
function completedPublication(job: DocumentParseJob, row: Material | null): boolean {
  return (
    job.stages.import === 'done' &&
    job.publicationIntent !== undefined &&
    row !== null &&
    row.sourceByteHash === job.original.sourceByteHash &&
    row.contentHash === job.publicationIntent.contentHash
  );
}
export function getDocumentParseState(target: DocumentParseTarget): Promise<DocumentParseState> {
  return readDocumentParseState(target);
}
async function readDocumentParseState(
  target: DocumentParseTarget,
  acceptedOwner?: Owner,
): Promise<DocumentParseState> {
  const { revision, mode, readiness } = readEffectiveDocParserV2View();
  const configuration = { revision, mode, readiness };
  let leave: (() => void) | undefined;
  try {
    const r = resolve(target);
    leave = enterOwnerRead(r.owner, acceptedOwner === r.owner);
    const jobs = (
      await r.owner.store.list(target.materialId, { limit: 20, newestFirst: true })
    ).filter(materialJob);
    return {
      configuration,
      jobs: jobs.map((job) => documentParseJobView(job, artifactMetadataFor(r.owner, job))),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!message.startsWith('mineru-')) throw error;
    return { configuration, jobs: [], unavailableReason: message };
  } finally {
    leave?.();
  }
}
function assertSource(
  r: Resolved,
  original: DocumentParseOriginal,
): ReturnType<typeof readDocumentParseSource> {
  r.owner.assertCurrent();
  if (r.target.scope === 'project') {
    assertProjectRestoreAdmissionOpen(r.target.projectPath);
    const identity = resolveProjectWorkIdentity(r.target.projectPath);
    if (
      !identity.ok ||
      JSON.stringify(identity.identity) !== JSON.stringify(original.sourceRef.work)
    )
      throw new Error('mineru-source-identity-changed');
  }
  const row = getMaterialRow(r.material.materialId);
  if (
    !row ||
    row.status === 'delete-pending' ||
    row.scope !== r.material.scope ||
    row.projectId !== r.material.projectId ||
    row.provenance.sourcePath !== r.material.provenance.sourcePath
  )
    throw new Error('mineru-source-changed');
  const read = readDocumentParseSource(r.full, r.resolved.materialsRoot);
  if (
    read.source.sha256 === null ||
    'sha256:' + read.source.sha256 !== original.sourceByteHash ||
    JSON.stringify(read.source) !== JSON.stringify(original.sourceInput)
  )
    throw new Error('mineru-source-input-changed');
  return read;
}
function globalPublicationOriginal(r: Resolved, job: DocumentParseJob, after?: Material) {
  const global = r.owner.global,
    intent = job.publicationIntent;
  if (!global || !intent) return undefined;
  const matches = global.readRetainedParserOriginals(r.rel).filter((original) => {
    const publication = original.publication;
    if (
      intent.globalPublicationRequestId !== undefined &&
      original.locator.requestId !== intent.globalPublicationRequestId
    )
      return false;
    if (
      !publication?.before.registryRowJson ||
      original.sourcePath !== job.original.sourcePath ||
      JSON.stringify(original.locator.scope) !== JSON.stringify(job.original.namespace) ||
      original.rawSourceWitness !== job.original.sourceByteHash ||
      publication.before.derived.source.sha256 !== job.original.derivedBeforeHash ||
      publication.after.material.materialId !== job.sourceId ||
      publication.after.material.sourceByteHash !== job.original.sourceByteHash ||
      publication.after.material.contentHash !== intent.contentHash ||
      (after && JSON.stringify(publication.after.material) !== JSON.stringify(after)) ||
      createHash('sha256').update(publication.after.derivedText, 'utf8').digest('hex') !==
        intent.derivedSha256
    )
      return false;
    const before = materialFromRowSnapshot(publication.before.registryRowJson);
    if (
      !before ||
      before.materialId !== job.sourceId ||
      before.scope !== 'global' ||
      before.contentHash !== job.original.sourceRef.revision ||
      createHash('sha256').update(JSON.stringify(before)).digest('hex') !==
        job.original.registeredMaterialHash
    )
      return false;
    const completion = global.readParserPublicationCompletion(original);
    return (
      completion === undefined ||
      (completion.originalRequestId === original.locator.requestId &&
        (intent.globalPublicationRequestId === undefined ||
          completion.originalRequestId === intent.globalPublicationRequestId))
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}
async function globalPublicationHadNoAdmission(
  r: Resolved,
  job: DocumentParseJob,
): Promise<boolean> {
  const requestId = job.publicationIntent?.globalPublicationRequestId;
  if (!requestId || !r.owner.global || r.owner.namespace.kind !== 'global-materials') return false;
  return r.owner.runtime.adapter.transactionSyncQueued((tx) => {
    assertSource(r, job.original);
    assertDocumentParserConfigCurrent(job.original.config);
    const row = getMaterialRow(job.sourceId),
      derived = readNativeConsumedFile(r.derived, r.resolved.materialsRoot);
    if (
      !row ||
      createHash('sha256').update(JSON.stringify(row)).digest('hex') !==
        job.original.registeredMaterialHash ||
      derived.source.sha256 !== job.original.derivedBeforeHash
    )
      return false;
    return (
      !tx.getSync('SELECT 1 FROM closure_pi_bindings WHERE request_id=? LIMIT 1', requestId) &&
      !tx.getSync('SELECT 1 FROM submissions WHERE request_id=? LIMIT 1', requestId) &&
      !tx.getSync(
        "SELECT 1 FROM entries WHERE json_extract(record,'$.kind')='closure.global-material-parser-source' AND json_extract(record,'$.data.packet.original.locator.requestId')=? LIMIT 1",
        requestId,
      )
    );
  });
}
function context(
  r: Resolved,
  capture?: CapturedGlobalMaterialAuthorization,
): DocumentParseExecutionContext {
  const assertCurrent = (original: DocumentParseOriginal) => assertSource(r, original);
  const parse = (job: DocumentParseJob, artifact: DocumentParseArtifact) => async () => ({
    ok: true as const,
    content: artifact.markdown,
    kind: 'pdf' as const,
    via: 'endpoint-mineru' as const,
    pages: artifact.pages.length,
    sourceByteHash: job.original.sourceByteHash,
    notes: [],
  });
  const importDeps = (
    job: DocumentParseJob,
    artifact: DocumentParseArtifact,
    stageDerivedWrite: (file: string, text: string) => void,
    previousParserExtraction?: { sourceByteHash: string; contentHash: string },
  ) => ({
    parse: parse(job, artifact),
    assertSourceCurrent: () => {
      assertCurrent(job.original);
      assertDocumentParserConfigCurrent(job.original.config);
    },
    stageDerivedWrite,
    generateText: async () => {
      throw new Error('parser-import-has-no-model-budget');
    },
    getRegisteredContentHash: (id: string) => getMaterialRow(id)?.contentHash ?? null,
    ...(previousParserExtraction ? { previousParserExtraction } : {}),
  });
  return {
    store: r.owner.store as DocumentParseNativeStore,
    artifactRoot: r.owner.artifactRoot,
    assertOwnerCurrent: r.owner.assertCurrent,
    waitSignal: r.owner.waitAbort.signal,
    readSource(original) {
      const read = assertSource(r, original);
      if (!read.bytes) throw new Error('mineru-source-unavailable');
      return read.bytes;
    },
    assertSourceCurrent: assertCurrent,
    admit: (work) => {
      localHandoff.assertOpen();
      return withMaterialResourceAdmission(
        r.lane,
        async () => {
          localHandoff.assertOpen();
          return work();
        },
        capture,
      );
    },
    async importArtifact(job, artifact, recordIntent) {
      assertCurrent(job.original);
      assertDocumentParserConfigCurrent(job.original.config);
      const registeredCurrent = () => {
        if (
          createHash('sha256')
            .update(JSON.stringify(getMaterialRow(job.sourceId)))
            .digest('hex') !== job.original.registeredMaterialHash
        )
          throw new Error('mineru-registered-source-changed');
      };
      registeredCurrent();
      const before = readNativeConsumedFile(r.derived, r.resolved.materialsRoot);
      if (before.source.sha256 !== job.original.derivedBeforeHash)
        throw new Error('mineru-manual-edits-preserved');
      let staged: { file: string; text: string } | undefined;
      const result = await ingestMaterial(
        {
          scope: r.material.scope,
          projectId: r.material.projectId,
          materialsRoot: r.resolved.materialsRoot,
        },
        r.rel,
        {
          ...importDeps(
            job,
            artifact,
            (file, text) => {
              staged = { file, text };
            },
            r.material.sourceByteHash
              ? { sourceByteHash: r.material.sourceByteHash, contentHash: r.material.contentHash }
              : undefined,
          ),
        },
      );
      if (!result.ok) throw new Error('mineru-artifact-import-failed');
      if (result.outcome === 'reingest-skipped-manual')
        throw new Error('mineru-manual-edits-preserved');
      const material: Material = result.material;
      const text = staged?.text ?? before.bytes?.toString('utf8');
      if (text === undefined) throw new Error('mineru-derived-content-unavailable');
      const guard = () => {
        assertCurrent(job.original);
        assertDocumentParserConfigCurrent(job.original.config);
        registeredCurrent();
        if (
          JSON.stringify(readNativeConsumedFile(r.derived, r.resolved.materialsRoot).source) !==
          JSON.stringify(before.source)
        )
          throw new Error('mineru-manual-edits-preserved');
      };
      let globalOriginal:
        | ReturnType<GlobalMaterialOwnerRuntime['captureParserOriginal']>
        | undefined;
      if (r.owner.global) {
        if (!capture) throw new Error('mineru-global-author-capture-required');
        globalOriginal = globalPublicationOriginal(r, job, material);
        if (!globalOriginal) {
          if (
            job.publicationIntent?.globalPublicationRequestId &&
            !(await globalPublicationHadNoAdmission(r, job))
          )
            throw new Error('mineru-global-publication-unqualified');
          globalOriginal = captureDocumentParsePublication(r.owner.global, {
            sourcePath: r.rel,
            material,
            sourceByteHash: job.original.sourceByteHash,
            before: readGlobalMaterialPublication(
              material.materialId,
              r.derived,
              r.resolved.materialsRoot,
            ),
            derivedText: text,
          });
        }
      }
      await recordIntent({
        derivedSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
        contentHash: material.contentHash,
        ...(globalOriginal && job.original.namespace.kind === 'global-materials'
          ? { globalPublicationRequestId: globalOriginal.locator.requestId }
          : {}),
      });
      if (globalOriginal) {
        const retained = r.owner
          .global!.readRetainedParserOriginals(r.rel)
          .some((original) => original.locator.requestId === globalOriginal!.locator.requestId);
        if (retained) await r.owner.global!.reconcileParserSource(globalOriginal, guard);
        else await r.owner.global!.parserSourceAdmission(capture!, globalOriginal, guard);
      }
      guard();
      if (staged) {
        mkdirSync(path.dirname(staged.file), { recursive: true });
        assertWithinProject(r.resolved.materialsRoot, staged.file);
        atomicWriteFileSync(staged.file, staged.text, 'utf8');
      }
      assertCurrent(job.original);
      upsertMaterialRow(material);
      if (globalOriginal) {
        const completion = await r.owner.global!.completeParserPublication(
          globalOriginal,
          readGlobalMaterialPublication(material.materialId, r.derived, r.resolved.materialsRoot),
          () => assertCurrent(job.original),
        );
        if (completion.originalRequestId !== globalOriginal.locator.requestId)
          throw new Error('mineru-global-publication-unqualified');
      }
    },
    async indexArtifact(job, artifact) {
      const current = () => {
        assertCurrent(job.original);
        assertDocumentParserConfigCurrent(job.original.config);
      };
      current();
      if (!r.owner.indexArtifact) throw new Error('mineru-structured-index-consumer-unavailable');
      const regions = documentParseIndexInput(job, artifact);
      const imageTokens = new Set(
        regions.flatMap((region) => (region.image ? [region.image.assetToken] : [])),
      );
      const consumerContext: DocumentParseIndexContext = {
        job: structuredClone(job),
        artifact: structuredClone(artifact),
        regions,
        assertCurrent: current,
        async readImage(token) {
          current();
          if (!imageTokens.has(token)) throw new Error('mineru-asset-unavailable');
          const native = await r.owner.store.read(job.jobId);
          current();
          if (
            !native ||
            native.version !== job.version ||
            native.sourceId !== job.sourceId ||
            JSON.stringify(native.original) !== JSON.stringify(job.original) ||
            native.recipeHash !== job.recipeHash ||
            native.actualRecipeHash !== job.actualRecipeHash ||
            native.archiveHash !== artifact.archiveHash ||
            native.manifestHash !== job.manifestHash ||
            native.stages.persist !== 'done'
          )
            throw new Error('mineru-index-source-unqualified');
          const image = readDocumentParseImage(r.owner.artifactRoot, job.jobId, artifact, token);
          current();
          return image;
        },
      };
      await r.owner.indexArtifact(consumerContext);
      current();
    },
    async notify(job) {
      assertCurrent(job.original);
      const delivery = sendMaterialChanged({
        materialId: job.sourceId,
        scope: r.material.scope,
        ...(r.material.scope === 'project' && r.material.projectId
          ? { projectId: r.material.projectId }
          : {}),
        reason: 'reingested',
      });
      if (delivery.failed || delivery.sent === 0) throw new Error('mineru-notify-undelivered');
    },
    async reconcile(stage, job, artifact) {
      assertCurrent(job.original);
      if (stage === 'index') return 'not-done'; // Existing index path is idempotent.
      const material = getMaterialRow(job.sourceId),
        derived = readNativeConsumedFile(r.derived, r.resolved.materialsRoot);
      const intent = job.publicationIntent;
      if (
        intent &&
        derived.source.sha256 === intent.derivedSha256 &&
        material?.contentHash === intent.contentHash &&
        material.sourceByteHash === job.original.sourceByteHash
      ) {
        if (r.owner.global) {
          const original = globalPublicationOriginal(
            r,
            job,
            material.contentHash === intent.contentHash ? material : undefined,
          );
          if (!original) return 'unknown';
          await r.owner.global.reconcileParserSource(original, () => assertCurrent(job.original));
          const completion = await r.owner.global.completeParserPublication(
            original,
            readGlobalMaterialPublication(job.sourceId, r.derived, r.resolved.materialsRoot),
            () => assertCurrent(job.original),
          );
          if (completion.originalRequestId !== original.locator.requestId) return 'unknown';
        }
        return 'done';
      }
      if (
        intent &&
        derived.source.sha256 === intent.derivedSha256 &&
        material &&
        createHash('sha256').update(JSON.stringify(material)).digest('hex') ===
          job.original.registeredMaterialHash
      ) {
        const recoveryGuard = () => {
          assertCurrent(job.original);
          assertDocumentParserConfigCurrent(job.original.config);
          const row = getMaterialRow(job.sourceId);
          if (
            !row ||
            createHash('sha256').update(JSON.stringify(row)).digest('hex') !==
              job.original.registeredMaterialHash
          )
            throw new Error('mineru-registered-source-changed');
          if (
            readNativeConsumedFile(r.derived, r.resolved.materialsRoot).source.sha256 !==
            intent.derivedSha256
          )
            throw new Error('mineru-manual-edits-preserved');
        };
        if (r.owner.global) {
          const original = globalPublicationOriginal(
            r,
            job,
            material.contentHash === intent.contentHash ? material : undefined,
          );
          if (!original) return 'unknown';
          const after = original.publication?.after.material;
          if (
            !after ||
            after.materialId !== job.sourceId ||
            after.sourceByteHash !== job.original.sourceByteHash
          )
            return 'unknown';
          await r.owner.global.reconcileParserSource(original, recoveryGuard);
          recoveryGuard();
          upsertMaterialRow(after);
          const completion = await r.owner.global.completeParserPublication(
            original,
            readGlobalMaterialPublication(job.sourceId, r.derived, r.resolved.materialsRoot),
            () => assertCurrent(job.original),
          );
          if (completion.originalRequestId !== original.locator.requestId) return 'unknown';
          return 'done';
        }
        let staged: { file: string; text: string } | undefined;
        const result = await ingestMaterial(
          {
            scope: r.material.scope,
            projectId: r.material.projectId,
            materialsRoot: r.resolved.materialsRoot,
          },
          r.rel,
          importDeps(job, artifact, (file, text) => {
            staged = { file, text };
          }),
        );
        recoveryGuard();
        if (
          !result.ok ||
          result.outcome === 'reingest-skipped-manual' ||
          result.material.contentHash !== intent.contentHash ||
          result.material.sourceByteHash !== job.original.sourceByteHash ||
          (staged &&
            createHash('sha256').update(staged.text, 'utf8').digest('hex') !== intent.derivedSha256)
        )
          return 'unknown';
        upsertMaterialRow(result.material);
        return 'done';
      }
      // Only an unchanged pre-publication file can safely re-enter the import suffix.
      if (derived.source.sha256 === job.original.derivedBeforeHash) {
        if (r.owner.global && intent?.globalPublicationRequestId) {
          if (globalPublicationOriginal(r, job)) return 'not-done';
          return (await globalPublicationHadNoAdmission(r, job)) ? 'not-done' : 'unknown';
        }
        return 'not-done';
      }
      return 'unknown';
    },
  };
}
async function captureCurrentOriginal(
  r: Resolved,
  config: DocumentParseOriginal['config'],
): Promise<DocumentParseOriginal> {
  assertDocumentParserConfigCurrent(config);
  const runtime =
    config.mode === 'local' ? captureDocumentParserRuntime(config.local.tier) : undefined;
  const workIdentity =
    r.target.scope === 'global'
      ? { namespace: 'global' as const }
      : resolveProjectWorkIdentity(r.target.projectPath);
  const identity =
    r.target.scope === 'global'
      ? (workIdentity as { namespace: 'global' })
      : (workIdentity as ReturnType<typeof resolveProjectWorkIdentity>);
  if ('ok' in identity && !identity.ok) throw new Error('mineru-source-identity-unavailable');
  const observation = observeSourceLive(
    r.target.scope === 'global' ? r.resolved.materialsRoot : r.target.projectPath,
    {
      work: 'ok' in identity ? identity.identity : identity,
      domain: 'material',
      sourceId: r.target.materialId,
    },
  );
  if (!observation.ok || typeof observation.observation.ref.revision !== 'string')
    throw new Error('mineru-source-unqualified');
  const read = readDocumentParseSource(r.full, r.resolved.materialsRoot);
  const recipe = documentParseRecipe(config, runtime);
  const { readPdfPageCount } = await import('@closure/media-research/research/docParsing');
  const metadata = await readPdfPageCount(read.bytes);
  assertDocumentParserConfigCurrent(config);
  runtime?.assertCurrent();
  if (
    runtime &&
    (captureDocumentParserRuntime(config.local.tier) !== runtime ||
      JSON.stringify(documentParseRecipe(config, runtime)) !== JSON.stringify(recipe))
  )
    throw new Error('mineru-runtime-recipe-changed');
  return {
    namespace: r.owner.namespace,
    sourceRef: { ...observation.observation.ref, revision: observation.observation.ref.revision },
    sourcePath: r.rel,
    sourceByteHash: 'sha256:' + read.source.sha256,
    sourceInput: read.source,
    derivedBeforeHash: readNativeConsumedFile(r.derived, r.resolved.materialsRoot).source.sha256,
    registeredMaterialHash: createHash('sha256').update(JSON.stringify(r.material)).digest('hex'),
    config,
    recipe,
    capturedAt: Date.now(),
    ...('pageCount' in metadata ? { expectedPages: metadata.pageCount } : {}),
  };
}
const sameSource = (a: DocumentParseOriginal, b: DocumentParseOriginal) =>
  a.sourceByteHash === b.sourceByteHash &&
  sameIndexNamespace(a.namespace, b.namespace) &&
  JSON.stringify([a.sourceRef.work, a.sourceRef.domain, a.sourceRef.sourceId]) ===
    JSON.stringify([b.sourceRef.work, b.sourceRef.domain, b.sourceRef.sourceId]);
const usableCache = (job: AnyParseJob, artifact: DocumentParseArtifact) =>
  artifact.coverage === 'complete' &&
  !!artifact.parserVersion &&
  (job.original.config.mode !== 'online' ||
    artifact.format !== 'mineru-legacy-middle' ||
    artifact.actualBackend === job.original.config.online.modelVersion) &&
  (job.original.config.mode !== 'local' ||
    (artifact.actualTier === job.original.config.local.tier &&
      artifact.parserVersion === job.original.recipe.parserVersion));
export async function runDocumentParseAction(
  input: DocumentParseAction,
  event: IpcMainInvokeEvent,
): Promise<DocumentParseState> {
  const capturedFrame = captureCurrentMainFrame(event);
  if (input.target.scope === 'project') {
    const watched = getSenderWatchedProjectDir(event.sender.id);
    if (!watched?.trim() || foldProjectPath(watched) !== foldProjectPath(input.target.projectPath))
      throw new Error('mineru-project-frame-mismatch');
  }
  const r = resolve(input.target),
    owner = r.owner;
  assertIntakeOpen(owner);
  const capture = owner.global?.captureAuthorizationForMainFrame(event);
  const action = Promise.resolve().then(async () => {
    assertIntakeOpen(owner);
    let admitted = false;
    const author = (admit = false) => {
      capturedFrame.assertCurrent();
      owner.assertCurrent();
      capture?.assertCurrent();
      if (!admitted) assertIntakeOpen(owner);
      if (admit) admitted = true;
    };
    const admitAction = () => author(true);
    const work = async () => {
      author();
      let job: DocumentParseJob | undefined;
      if (input.action === 'start') {
        const config = captureDocumentParserConfig();
        if (input.expectedConfigRevision !== config.revision)
          throw new Error('mineru-config-stale');
        await throwIfExplicitOnlineCloudBlocked(config, input, r.full, r.material.ratingScope);
        const original = await captureCurrentOriginal(r, config);
        const candidate = newDocumentParseJob(input.target.materialId, original);
        const previous = (await owner.store.list(input.target.materialId)).filter(materialJob);
        job = previous.find(
          (prior) =>
            prior.recipeHash === candidate.recipeHash &&
            prior.original.config.revision === config.revision &&
            sameSource(prior.original, original) &&
            JSON.stringify(prior.original.sourceInput) === JSON.stringify(original.sourceInput) &&
            !['partial', 'stale'].includes(prior.status) &&
            ((prior.stages.persist === 'done' &&
              prior.coverage === 'complete' &&
              JSON.stringify(prior.original.sourceRef) === JSON.stringify(original.sourceRef)) ||
              (prior.stages.execution === 'done' && prior.stages.persist !== 'done') ||
              prior.upstreamTerminal ||
              ['pending', 'running', 'stopped', 'unknown'].includes(prior.status)),
        );
        if (job) {
          if (job.stages.persist === 'done') artifactFor(owner, job);
        } else {
          for (const prior of previous.slice().reverse())
            if (
              prior.recipeHash === candidate.recipeHash &&
              sameSource(prior.original, original) &&
              prior.stages.persist === 'done' &&
              prior.coverage === 'complete'
            ) {
              const cached = artifactFor(owner, prior);
              if (cached && usableCache(candidate, cached)) {
                candidate.cacheFromJobId = prior.jobId;
                candidate.stages.execution = 'done';
                break;
              }
            }
          admitAction();
          job = candidate;
          await owner.store.write(job, undefined, () => {
            author();
            assertSource(r, original);
            assertDocumentParserConfigCurrent(config);
          });
        }
      } else {
        const saved = await owner.store.read(input.jobId!);
        if (!saved || !materialJob(saved) || saved.sourceId !== input.target.materialId)
          throw new Error('mineru-job-unavailable');
        job = saved;
        author();
        if (input.action === 'stop-waiting') {
          admitAction();
          const active = stopDocumentParseWaiting(documentParseExecutionKey(job));
          if (!active && !['completed', 'partial', 'stale'].includes(job.status)) {
            const prior = job.version;
            job = {
              ...job,
              version: prior + 1,
              status: 'stopped',
              reason: 'waiting-stopped',
              updatedAt: Date.now(),
            };
            await owner.store.write(job, prior, author);
          }
          return;
        }
        if (
          job.original.config.mode === 'online' &&
          (job.upstreamTerminal || job.stages.execution !== 'done')
        )
          await throwIfExplicitOnlineCloudBlocked(
            captureDocumentParserConfig(),
            input,
            r.full,
            r.material.ratingScope,
          );
        if (job.upstreamTerminal && !job.effect) {
          const parent = job,
            original = await captureCurrentOriginal(r, parent.original.config);
          const next = newDocumentParseJob(parent.sourceId, original);
          next.retryOfJobId = parent.jobId;
          if (!sameSource(parent.original, original) || next.recipeHash !== parent.recipeHash)
            throw new Error('mineru-terminal-retry-source-or-recipe-changed');
          admitAction();
          await owner.store.write(next, undefined, () => {
            author();
            assertSource(r, original);
            assertDocumentParserConfigCurrent(original.config);
          });
          job = next;
        }
      }
      if (job.cacheFromJobId && job.stages.fetch !== 'done') {
        const parent = await owner.store.read(job.cacheFromJobId),
          artifact = parent ? artifactFor(owner, parent) : undefined;
        if (
          !parent ||
          !materialJob(parent) ||
          !artifact ||
          !sameSource(parent.original, job.original) ||
          parent.recipeHash !== job.recipeHash ||
          !usableCache(job, artifact)
        )
          throw new Error('mineru-cache-source-or-recipe-unqualified');
        admitAction();
        const raw = readDocumentParseDownload(
          owner.artifactRoot,
          parent.jobId,
          artifact.archiveHash,
        );
        const prior = job.version;
        job = {
          ...job,
          archiveHash: retainDocumentParseDownload(owner.artifactRoot, job.jobId, raw),
          version: prior + 1,
          stages: { ...job.stages, fetch: 'done' },
          updatedAt: Date.now(),
        };
        await owner.store.write(job, prior, () => {
          author();
          assertSource(r, job!.original);
          assertDocumentParserConfigCurrent(job!.original.config);
        });
      }
      admitAction();
      const executionKey = documentParseExecutionKey(job);
      owner.waitingJobs.set(executionKey, (owner.waitingJobs.get(executionKey) ?? 0) + 1);
      try {
        const settledJob = await executeDocumentParseJob(job, context(r, capture));
        if (settledJob.status === 'failed') {
          emitDocParseFailure(
            r.target.scope === 'project' ? r.target.projectPath : undefined,
            settledJob.jobId,
            settledJob.reason,
          );
        }
      } finally {
        const count = owner.waitingJobs.get(executionKey) ?? 0;
        if (count <= 1) owner.waitingJobs.delete(executionKey);
        else owner.waitingJobs.set(executionKey, count - 1);
      }
    };
    const respond = async () => {
      await work();
      return readDocumentParseState(input.target, owner);
    };
    return owner.global ? owner.global.runParserIntake(capture, respond) : respond();
  });
  owner.activeActions.add(action);
  const settled = () => {
    owner.activeActions.delete(action);
  };
  void action.then(settled, settled);
  return await action;
}
export async function readRetainedDocumentParse(
  root: string,
  filePath: string,
  bytes: Buffer,
): Promise<DocumentParseRetainedRead> {
  const byteHash = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const { materialIdFor, materialSourcePath } = await import('../ipc/toolHandlers/materialIngest');
  let unavailableReason: string | undefined,
    matchedOwner = false;
  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync.native(root);
  } catch {
    resolvedRoot = path.resolve(root);
  }
  for (const owner of owners.values()) {
    const rawMaterialPath =
      owner.namespace.kind === 'project'
        ? path.join(owner.namespace.projectPath, 'materials')
        : owner.global!.binding.canonicalMaterialsRoot;
    let materialPath: string;
    try {
      materialPath = realpathSync.native(rawMaterialPath);
    } catch {
      materialPath = path.resolve(rawMaterialPath);
    }
    const absolute = path.resolve(resolvedRoot, filePath);
    const rel = path.relative(materialPath, absolute).replace(/\\/g, '/');
    if (rel.startsWith('../') || path.isAbsolute(rel)) continue;
    matchedOwner = true;
    let leave: (() => void) | undefined;
    try {
      leave = enterOwnerRead(owner);
      const scope = owner.namespace.kind === 'project' ? 'project' : 'global';
      const sourcePath = materialSourcePath(scope, rel);
      const materialId = materialIdFor(
        scope,
        sourcePath,
        owner.namespace.kind === 'project' ? owner.namespace.registryId : '',
      );
      const row = getMaterialRow(materialId);
      if (!row) continue;
      if (
        row.scope !== scope ||
        row.projectId !==
          (owner.namespace.kind === 'project' ? owner.namespace.registryId : null) ||
        row.provenance.sourcePath !== sourcePath
      )
        return { state: 'mismatched', reason: 'registered-material-lane-or-path-mismatch' };
      if (row.status === 'delete-pending')
        return {
          state: 'unavailable',
          reason: 'mineru-material-delete-pending',
          registeredMaterialBasis: registeredMaterialBasis(row),
        };
      const basis = registeredMaterialBasis(row),
        config = captureDocumentParserConfig(),
        source = readDocumentParseSource(absolute, materialPath);
      if (byteHash !== 'sha256:' + source.source.sha256)
        return {
          state: 'mismatched',
          reason: 'source-byte-hash-mismatch',
          registeredMaterialBasis: basis,
        };
      const work =
        owner.namespace.kind === 'project'
          ? {
              namespace: 'project' as const,
              workId: owner.namespace.workId,
              registryId: owner.namespace.registryId,
            }
          : { namespace: 'global' as const };
      const observed = observeSourceLive(
        owner.namespace.kind === 'project' ? owner.namespace.projectPath : materialPath,
        { work, domain: 'material', sourceId: materialId },
      );
      if (!observed.ok) {
        unavailableReason = 'mineru-source-unavailable-' + observed.errorKind;
        continue;
      }
      const currentRef = observed.observation.ref,
        jobs = (await owner.store.list(materialId)).filter(materialJob);
      if (jobs.length === 0)
        return {
          state: 'unextracted',
          reason: 'no-retained-parse-job',
          registeredMaterialBasis: basis,
        };
      const exact = jobs
        .slice()
        .reverse()
        .find(
          (job) =>
            job.original.sourceByteHash === byteHash &&
            job.original.config.revision === config.revision &&
            JSON.stringify(job.original.sourceInput) === JSON.stringify(source.source),
        );
      const job =
        exact ??
        jobs
          .slice()
          .reverse()
          .sort((a, b) => b.updatedAt - a.updatedAt)[0]!;
      let artifact: DocumentParseArtifact | undefined, artifactError: string | undefined;
      try {
        artifact = artifactFor(owner, job);
      } catch (error) {
        artifactError = error instanceof Error ? error.message : 'mineru-artifact-unavailable';
      }
      const provenance = retainedProvenance(job, artifact);
      if (
        !sameIndexNamespace(job.original.namespace, owner.namespace) ||
        job.sourceId !== job.original.sourceRef.sourceId ||
        job.original.sourcePath !== rel
      )
        return {
          state: 'mismatched',
          reason: 'native-namespace-source-mismatch',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (!sameSourceIdentity(job.original.sourceRef, currentRef))
        return {
          state: 'mismatched',
          reason: 'source-identity-mismatch',
          provenance,
          registeredMaterialBasis: basis,
        };
      const ownsPublishedRevision =
        completedPublication(job, row) &&
        currentRef.clock === job.original.sourceRef.clock &&
        currentRef.revision === job.publicationIntent!.contentHash;
      if (!sameSourceRevision(job.original.sourceRef, currentRef) && !ownsPublishedRevision)
        return {
          state: 'stale',
          reason: job.reason ?? 'source-revision-changed',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (!exact)
        return {
          state: 'mismatched',
          reason:
            job.original.sourceByteHash !== byteHash
              ? 'source-byte-hash-mismatch'
              : job.original.config.revision !== config.revision
                ? 'parse-config-mismatch'
                : 'source-input-mismatch',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (job.status === 'stale')
        return {
          state: 'stale',
          reason: job.reason ?? 'parse-job-stale',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (job.coverage === 'unknown' || job.status === 'unknown')
        return {
          state: 'unknown',
          reason: job.reason ?? 'document-coverage-unknown',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (job.status === 'partial' || job.coverage === 'partial')
        return {
          state: 'partial',
          reason: job.reason ?? 'document-coverage-partial',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (artifactError)
        return {
          state: 'unavailable',
          reason: artifactError,
          provenance,
          registeredMaterialBasis: basis,
        };
      if (!artifact)
        return {
          state: 'unextracted',
          reason: job.reason ?? 'no-retained-artifact',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (
        artifact.jobId !== job.jobId ||
        artifact.sourceByteHash !== job.original.sourceByteHash ||
        artifact.recipeHash !== (job.actualRecipeHash ?? job.recipeHash) ||
        artifact.archiveHash !== job.archiveHash
      )
        return {
          state: 'mismatched',
          reason: 'artifact-native-relation-mismatch',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (artifact.coverage === 'unknown')
        return {
          state: 'unknown',
          reason: job.reason ?? 'document-coverage-unknown',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (artifact.coverage === 'partial')
        return {
          state: 'partial',
          reason: job.reason ?? 'document-coverage-partial',
          provenance,
          registeredMaterialBasis: basis,
        };
      if (!usableCache(job, artifact))
        return {
          state: 'mismatched',
          reason: 'actual-parser-recipe-unverified',
          provenance,
          registeredMaterialBasis: basis,
        };
      const assertCurrent = () => {
        owner.assertCurrent();
        assertDocumentParserConfigCurrent(config);
        const currentRow = getMaterialRow(materialId);
        if (
          !currentRow ||
          currentRow.status === 'delete-pending' ||
          currentRow.scope !== scope ||
          currentRow.projectId !== row.projectId ||
          currentRow.provenance.sourcePath !== row.provenance.sourcePath ||
          (currentRow.sourceByteHash !== job.original.sourceByteHash &&
            createHash('sha256').update(JSON.stringify(currentRow)).digest('hex') !==
              job.original.registeredMaterialHash)
        )
          throw new Error('mineru-material-changed');
        const ownsCurrentRevision = completedPublication(job, currentRow);
        if (currentRow.contentHash !== job.original.sourceRef.revision && !ownsCurrentRevision)
          throw new Error('mineru-registered-material-changed');
        const currentSource = readDocumentParseSource(absolute, materialPath);
        if (
          currentSource.source.sha256 !== source.source.sha256 ||
          JSON.stringify(currentSource.source) !== JSON.stringify(job.original.sourceInput)
        )
          throw new Error('mineru-source-input-changed');
        const current = observeSourceLive(
          owner.namespace.kind === 'project' ? owner.namespace.projectPath : materialPath,
          { work, domain: 'material', sourceId: materialId },
        );
        const hasCurrentRevision =
          current.ok &&
          sameSourceIdentity(job.original.sourceRef, current.observation.ref) &&
          (sameSourceRevision(job.original.sourceRef, current.observation.ref) ||
            (ownsCurrentRevision &&
              current.observation.ref.clock === job.original.sourceRef.clock &&
              current.observation.ref.revision === job.publicationIntent!.contentHash));
        if (!hasCurrentRevision) throw new Error('mineru-source-identity-or-revision-changed');
      };
      assertCurrent();
      return {
        state: 'retained',
        content: artifact.markdown,
        pages: artifact.pages.length,
        assertCurrent,
        provenance,
        registeredMaterialBasis: basis,
      };
    } catch (error) {
      unavailableReason =
        error instanceof Error ? error.message : 'mineru-retained-read-unavailable';
    } finally {
      leave?.();
    }
  }
  return unavailableReason || !matchedOwner
    ? { state: 'unavailable', reason: unavailableReason ?? 'mineru-native-owner-unavailable' }
    : { state: 'unextracted', reason: 'mineru-current-parse-unavailable' };
}
export async function readRetainedDocumentPdf(
  root: string,
  filePath: string,
  bytes: Buffer,
): Promise<
  | {
      content: string;
      pages: number;
      assertCurrent: () => void;
      parserBasis?: DocumentParseRegisteredMaterialBasis;
    }
  | undefined
> {
  const read = await readRetainedDocumentParse(root, filePath, bytes);
  if (read.state !== 'retained') return undefined;
  return {
    content: read.content,
    pages: read.pages,
    assertCurrent: read.assertCurrent,
    ...(read.registeredMaterialBasis ? { parserBasis: read.registeredMaterialBasis } : {}),
  };
}
export async function getDocumentParseAsset(
  target: DocumentParseTarget,
  jobId: string,
  token: string,
): Promise<DocumentParseAssetView> {
  const r = resolve(target),
    leave = enterOwnerRead(r.owner);
  try {
    const job = await r.owner.store.read(jobId);
    if (!job || !materialJob(job) || job.sourceId !== target.materialId)
      throw new Error('mineru-job-unavailable');
    assertSource(r, job.original);
    const artifact = artifactFor(r.owner, job);
    if (!artifact) throw new Error('mineru-artifact-unavailable');
    return readDocumentParseAsset(r.owner.artifactRoot, job.jobId, artifact, token);
  } finally {
    leave();
  }
}
export interface DocumentParseNativeInboxProvenance {
  jobId: string;
  namespace: DocumentParseNativeInboxOriginal['namespace'];
  work: DocumentParseNativeInboxContext['work'];
  producerOriginal: DocumentParseNativeInboxContext['original'];
  consumerOriginal: DocumentParseNativeInboxContext['original'];
  sourcePath: string;
  sourceByteHash: string;
  sourceInput: DocumentParseOriginal['sourceInput'];
  requestedRecipe: DocumentParseOriginal['recipe'];
  requestedRecipeHash: string;
  actualRecipeHash?: string;
  status: DocumentParseJob['status'];
  stages: DocumentParseJob['stages'];
  coverage: DocumentParseJob['coverage'];
  artifact?: DocumentParseRetainedArtifactFacts;
}
export type DocumentParseNativeInboxRead =
  | {
      state: 'retained';
      content: string;
      pages: number;
      sourceByteHash: string;
      assertCurrent: () => void;
      provenance: DocumentParseNativeInboxProvenance;
    }
  | {
      state: Exclude<DocumentParseRetainedReadState, 'retained'>;
      reason: string;
      provenance?: DocumentParseNativeInboxProvenance;
    };
const nativeHash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
function qualifyNativeInbox(
  root: string,
  filePath: string,
  bytes: Buffer,
  native: DocumentParseNativeInboxContext | undefined,
) {
  if (!native) throw new Error('native-context-unavailable');
  native.assertCurrent();
  const project = path.resolve(root),
    full = path.resolve(root, filePath),
    rel = path.relative(project, full).replace(/\\/g, '/');
  if (
    native.kind !== 'native-inbox' ||
    foldProjectPath(native.projectPath) !== foldProjectPath(project) ||
    foldProjectPath(native.original.projectPath) !== foldProjectPath(project) ||
    !rel.toLowerCase().endsWith('.pdf')
  )
    throw new Error('native-source-mismatch');
  assertWithinProject(project, full);
  const owner = owners.get(foldProjectPath(project));
  if (!owner || owner.namespace.kind !== 'project') throw new Error('native-owner-unavailable');
  if (
    owner.namespace.workId !== native.work.workId ||
    owner.namespace.registryId !== native.work.registryId ||
    native.work.namespace !== 'project'
  )
    throw new Error('native-owner-mismatch');
  const ownerCurrent = () => {
    owner.assertCurrent();
    native.assertCurrent();
    assertProjectRestoreAdmissionOpen(project);
    const work = resolveProjectWorkIdentity(project);
    if (
      !work.ok ||
      work.identity.workId !== native.work.workId ||
      work.identity.registryId !== native.work.registryId
    )
      throw new Error('mineru-native-work-changed');
  };
  ownerCurrent();
  const input = readDocumentParseSource(full, project);
  ownerCurrent();
  if (!input.bytes.equals(bytes)) throw new Error('native-source-mismatch');
  const sourceByteHash = 'sha256:' + input.source.sha256;
  const matchesOriginal = (original: DocumentParseNativeInboxOriginal) =>
    sameIndexNamespace(original.namespace, owner.namespace) &&
    original.sourcePath === rel &&
    JSON.stringify(original.work) === JSON.stringify(native.work) &&
    foldProjectPath(original.nativeOriginal.projectPath) === foldProjectPath(project);
  const assertInput = (original?: DocumentParseNativeInboxOriginal) => {
    ownerCurrent();
    if (original && !matchesOriginal(original)) throw new Error('native-original-mismatch');
    const current = readDocumentParseSource(full, project);
    ownerCurrent();
    if (
      JSON.stringify(current.source) !== JSON.stringify(input.source) ||
      (original &&
        (JSON.stringify(original.sourceInput) !== JSON.stringify(input.source) ||
          original.sourceByteHash !== sourceByteHash))
    )
      throw new Error('mineru-source-input-changed');
  };
  // A parser-local source index in the already registered namespace. This is a
  // locator, never a SourceRef, native author or material registration.
  return {
    owner,
    namespace: owner.namespace,
    native,
    project,
    full,
    rel,
    input,
    sourceByteHash,
    assertInput,
    matchesOriginal,
    sourceId: 'native-inbox:' + nativeHash([native.work.workId, native.work.registryId, rel]),
  };
}
function nativeReadFailure(error: unknown): DocumentParseNativeInboxRead {
  const code = error instanceof Error ? error.message : '';
  return {
    state: code === 'mineru-existing-upstream-reconciliation-required' ? 'unknown' : 'unavailable',
    reason: safeDocumentParseReason(
      error,
      [
        'native-context-unavailable',
        'native-source-mismatch',
        'native-owner-unavailable',
        'native-owner-mismatch',
        'native-original-mismatch',
        'mineru-native-work-changed',
      ].includes(code)
        ? code
        : 'native-source-unavailable',
    ),
  };
}
function nativeUnsettled(job: DocumentParseJob<DocumentParseNativeInboxOriginal>): boolean {
  return (
    !!job.effect ||
    (!job.upstreamTerminal &&
      ((job.stages.execution !== 'done' &&
        (!!job.remote ||
          !!job.upload ||
          ['pending', 'running', 'stopped', 'unknown'].includes(job.status))) ||
        (!!job.remote &&
          !['partial', 'completed', 'stale'].includes(job.status) &&
          (job.stages.fetch !== 'done' || job.stages.persist !== 'done'))))
  );
}
function currentNativeRecipe(config: DocumentParseOriginal['config']) {
  const runtime =
    config.mode === 'local' ? captureDocumentParserRuntime(config.local.tier) : undefined;
  runtime?.assertCurrent();
  return documentParseRecipe(config, runtime);
}
export function readNativeInboxDocumentParse(
  root: string,
  filePath: string,
  bytes: Buffer,
  native: DocumentParseNativeInboxContext | undefined,
): Promise<DocumentParseNativeInboxRead> {
  return readNativeInboxParse(root, filePath, bytes, native);
}
async function readNativeInboxParse(
  root: string,
  filePath: string,
  bytes: Buffer,
  native: DocumentParseNativeInboxContext | undefined,
  acceptedOwner?: Owner,
): Promise<DocumentParseNativeInboxRead> {
  let leave: (() => void) | undefined;
  try {
    const q = qualifyNativeInbox(root, filePath, bytes, native);
    leave = enterOwnerRead(q.owner, acceptedOwner === q.owner);
    const config = captureDocumentParserConfig();
    const jobs = (await q.owner.store.list(q.sourceId)).filter(inboxJob);
    q.assertInput();
    const pending = jobs.slice().reverse().find(nativeUnsettled);
    const recipeHash = nativeHash(currentNativeRecipe(config));
    const exact = jobs
      .slice()
      .reverse()
      .find(
        (candidate) =>
          candidate.original.sourceByteHash === q.sourceByteHash &&
          candidate.original.config.revision === config.revision &&
          candidate.recipeHash === recipeHash &&
          JSON.stringify(candidate.original.sourceInput) === JSON.stringify(q.input.source),
      );
    const job = pending ?? exact ?? jobs.at(-1);
    if (!job) return { state: 'unextracted', reason: 'native-retained-parse-unavailable' };
    if (!q.matchesOriginal(job.original))
      return { state: 'mismatched', reason: 'native-original-mismatch' };
    const artifact = artifactFor(q.owner, job);
    const provenance: DocumentParseNativeInboxProvenance = {
      jobId: job.jobId,
      namespace: structuredClone(job.original.namespace),
      work: structuredClone(job.original.work),
      producerOriginal: structuredClone(job.original.nativeOriginal),
      consumerOriginal: structuredClone(q.native.original),
      sourcePath: job.original.sourcePath,
      sourceByteHash: job.original.sourceByteHash,
      sourceInput: structuredClone(job.original.sourceInput),
      requestedRecipe: structuredClone(job.original.recipe),
      requestedRecipeHash: job.recipeHash,
      ...(job.actualRecipeHash ? { actualRecipeHash: job.actualRecipeHash } : {}),
      status: job.status,
      stages: { ...job.stages },
      coverage: job.coverage,
      ...(artifact
        ? {
            artifact: {
              jobId: artifact.jobId,
              sourceByteHash: artifact.sourceByteHash,
              recipeHash: artifact.recipeHash,
              archiveHash: artifact.archiveHash,
              manifestHash: job.manifestHash ?? '',
              coverage: artifact.coverage,
              ...(artifact.parserVersion ? { parserVersion: artifact.parserVersion } : {}),
              ...(artifact.actualTier ? { actualTier: artifact.actualTier } : {}),
              ...(artifact.actualBackend ? { actualBackend: artifact.actualBackend } : {}),
            },
          }
        : {}),
    };
    if (nativeUnsettled(job) && (!exact || job.effect || job.status === 'unknown'))
      return {
        state: 'unknown',
        reason: job.reason ?? 'upstream-reconciliation-required',
        provenance,
      };
    if (!exact)
      return {
        state: 'mismatched',
        reason:
          job.recipeHash !== recipeHash
            ? 'parse-recipe-mismatch'
            : job.original.config.revision !== config.revision
              ? 'parse-config-mismatch'
              : 'source-input-mismatch',
        provenance,
      };
    if (job.effect || job.status === 'unknown')
      return { state: 'unknown', reason: job.reason ?? 'upstream-effect-unknown', provenance };
    if (job.status === 'stale')
      return { state: 'stale', reason: job.reason ?? 'source-or-config-changed', provenance };
    if (job.status === 'partial' || job.coverage === 'partial' || artifact?.coverage === 'partial')
      return { state: 'partial', reason: job.reason ?? 'document-coverage-partial', provenance };
    if (!artifact)
      return {
        state: 'unextracted',
        reason: job.reason ?? 'native-retained-parse-unavailable',
        provenance,
      };
    if (job.coverage === 'unknown' || artifact.coverage === 'unknown')
      return { state: 'unknown', reason: job.reason ?? 'document-coverage-unknown', provenance };
    if (!usableCache(job, artifact))
      return { state: 'mismatched', reason: 'actual-parser-recipe-unverified', provenance };
    const assertCurrent = () => {
      q.assertInput(job.original);
      assertDocumentParserConfigCurrent(config);
      if (
        nativeHash(currentNativeRecipe(config)) !== recipeHash ||
        nativeHash(job.original.recipe) !== job.recipeHash
      )
        throw new Error('mineru-native-recipe-changed');
      readDocumentParseArtifact(q.owner.artifactRoot, job.jobId, artifactExpected(job));
    };
    q.assertInput(job.original);
    assertDocumentParserConfigCurrent(config);
    if (nativeHash(job.original.recipe) !== job.recipeHash)
      throw new Error('mineru-native-recipe-changed');
    return {
      state: 'retained',
      content: artifact.markdown,
      pages: artifact.pages.length,
      sourceByteHash: job.original.sourceByteHash,
      assertCurrent,
      provenance,
    };
  } catch (error) {
    return nativeReadFailure(error);
  } finally {
    leave?.();
  }
}
export async function parseNativeInboxDocumentPdf(
  root: string,
  filePath: string,
  bytes: Buffer,
  native: DocumentParseNativeInboxContext | undefined,
  abort?: AbortSignal,
): Promise<ParseDocumentResult> {
  let consumed: string | undefined;
  const failure = (reason: string): ParseDocumentResult => ({
    ok: false,
    reason: 'parse-failed',
    kind: 'pdf',
    error: reason,
    ...(consumed ? { sourceByteHash: consumed } : {}),
  });
  try {
    const q = qualifyNativeInbox(root, filePath, bytes, native);
    consumed = q.sourceByteHash;
    assertIntakeOpen(q.owner);
    const action = Promise.resolve().then(async (): Promise<ParseDocumentResult> => {
      assertIntakeOpen(q.owner);
      if (abort?.aborted) return failure('waiting-stopped');
      const config = captureDocumentParserConfig();
      const blocked = await checkAutoOnlineCloudEgress(config, q.project, q.full);
      if (blocked) return failure(blocked);
      let admitted = false;
      const current = () => {
        q.assertInput();
        assertDocumentParserConfigCurrent(config);
        if (!admitted) assertIntakeOpen(q.owner);
      };
      const runtime =
        config.mode === 'local' ? captureDocumentParserRuntime(config.local.tier) : undefined;
      runtime?.assertCurrent();
      const recipe = documentParseRecipe(config, runtime),
        recipeHash = nativeHash(recipe);
      const runtimeCurrent = () => {
        runtime?.assertCurrent();
        if (
          runtime &&
          (captureDocumentParserRuntime(config.local.tier) !== runtime ||
            nativeHash(documentParseRecipe(config, runtime)) !== recipeHash)
        )
          throw new Error('mineru-runtime-recipe-changed');
      };
      const track = (flight: Promise<unknown>) => {
        const settlement = flight.catch((error) => {
          if (!(error instanceof Error && error.message === 'mineru-wait-stopped')) throw error;
        });
        q.owner.activeActions.add(settlement);
        const settled = () => {
          q.owner.activeActions.delete(settlement);
        };
        void settlement.then(settled, settled);
      };
      const requested: DocumentParseNativeInboxOriginal = {
        sourceKind: 'native-inbox',
        namespace: structuredClone(q.namespace),
        work: structuredClone(q.native.work),
        nativeOriginal: structuredClone(q.native.original),
        sourcePath: q.rel,
        sourceByteHash: q.sourceByteHash,
        sourceInput: q.input.source,
        config,
        recipe,
        capturedAt: Date.now(),
      };
      let job = await prepareNativeDocumentParseJob(
        requested,
        q.sourceId,
        {
          assertOwnerCurrent: q.owner.assertCurrent,
          assertSourceCurrent: () => {
            runtimeCurrent();
            q.assertInput();
            assertDocumentParserConfigCurrent(config);
          },
          readSource: () => {
            current();
            return bytes;
          },
          callerSignal: abort,
          waitSignal: q.owner.waitAbort.signal,
          trackExecution: track,
        },
        async (preparationCurrent, commit) => {
          const preparing = () => {
            runtimeCurrent();
            if (!admitted) assertIntakeOpen(q.owner);
            return preparationCurrent();
          };
          let selected: DocumentParseJob<DocumentParseNativeInboxOriginal> | undefined;
          try {
            let previous = (await q.owner.store.list(q.sourceId)).filter(inboxJob);
            preparing();
            const matchesRequest = (
              candidate: DocumentParseJob<DocumentParseNativeInboxOriginal>,
            ) =>
              candidate.original.config.revision === config.revision &&
              candidate.recipeHash === recipeHash &&
              candidate.original.sourceByteHash === q.sourceByteHash &&
              q.matchesOriginal(candidate.original) &&
              JSON.stringify(candidate.original.sourceInput) === JSON.stringify(q.input.source);
            let pending = previous.slice().reverse().find(nativeUnsettled);
            if (pending && !matchesRequest(pending)) {
              const observer: DocumentParseExecutionContext<DocumentParseNativeInboxOriginal> = {
                store: q.owner.store as DocumentParseNativeStore<DocumentParseNativeInboxOriginal>,
                artifactRoot: q.owner.artifactRoot,
                assertOwnerCurrent: q.owner.assertCurrent,
                assertSourceCurrent: () => {
                  preparing();
                },
                readSource: () => {
                  throw new Error('mineru-existing-upstream-reconciliation-required');
                },
                admit: (work) => {
                  localHandoff.assertOpen();
                  return withMaterialResourceAdmission(
                    { scope: 'project', projectDir: q.project },
                    async () => {
                      localHandoff.assertOpen();
                      return work();
                    },
                  );
                },
                importArtifact: async () => {
                  throw new Error('native-inbox-publication-owned-by-caller');
                },
                indexArtifact: async () => {
                  throw new Error('native-inbox-publication-owned-by-caller');
                },
                notify: async () => {
                  throw new Error('native-inbox-publication-owned-by-caller');
                },
                reconcile: async () => 'unknown',
                waitSignal: q.owner.waitAbort.signal,
                trackExecution: track,
              };
              const observed = await reconcileDocumentParseUpstream(pending, observer);
              preparing();
              if (nativeUnsettled(observed))
                throw new Error('mineru-existing-upstream-reconciliation-required');
              previous = (await q.owner.store.list(q.sourceId)).filter(inboxJob);
              preparing();
              pending = undefined;
            }
            selected = pending ?? previous.slice().reverse().find(matchesRequest);
            if (selected && !q.matchesOriginal(selected.original))
              throw new Error('native-original-mismatch');
            const request = preparing();
            const freshOccurrence =
              selected &&
              JSON.stringify(selected.original.nativeOriginal) !==
                JSON.stringify(request.nativeOriginal);
            const retryParent =
              selected &&
              !selected.effect &&
              freshOccurrence &&
              (selected.upstreamTerminal ||
                (selected.status === 'partial' && selected.stages.execution === 'done'))
                ? selected
                : undefined;
            if (!selected || retryParent) {
              if (
                previous.some(
                  (candidate) =>
                    !candidate.effect &&
                    (candidate.upstreamPartial ||
                      (candidate.status === 'partial' && candidate.stages.execution === 'done')) &&
                    JSON.stringify(candidate.original.nativeOriginal) ===
                      JSON.stringify(request.nativeOriginal),
                )
              )
                throw new Error('mineru-terminal-retry-unqualified');
              const cached = previous
                .slice()
                .reverse()
                .find(
                  (candidate) =>
                    candidate.original.config.revision === config.revision &&
                    candidate.recipeHash === recipeHash &&
                    candidate.original.sourceByteHash === q.sourceByteHash &&
                    q.matchesOriginal(candidate.original) &&
                    candidate.stages.persist === 'done' &&
                    candidate.coverage === 'complete',
                );
              const cachedArtifact = cached ? artifactFor(q.owner, cached) : undefined;
              const reusable =
                cached && cachedArtifact && usableCache(cached, cachedArtifact)
                  ? cached
                  : undefined;
              const { readPdfPageCount } = await import(
                '@closure/media-research/research/docParsing'
              );
              const metadata = await readPdfPageCount(bytes);
              const original = {
                ...structuredClone(preparing()),
                ...('pageCount' in metadata ? { expectedPages: metadata.pageCount } : {}),
              };
              const next = newDocumentParseJob(q.sourceId, original);
              if (retryParent && retryParent.recipeHash === next.recipeHash)
                next.retryOfJobId = retryParent.jobId;
              if (reusable) {
                next.cacheFromJobId = reusable.jobId;
                next.stages.execution = 'done';
              }
              preparing();
              admitted = true;
              await commit((guard) => q.owner.store.write(next, undefined, guard), original);
              selected = next;
            }
            if (selected.cacheFromJobId && selected.stages.fetch !== 'done') {
              const parent = await q.owner.store.read(selected.cacheFromJobId);
              preparing();
              if (
                !parent ||
                !inboxJob(parent) ||
                !q.matchesOriginal(parent.original) ||
                parent.recipeHash !== selected.recipeHash ||
                parent.original.sourceByteHash !== selected.original.sourceByteHash
              )
                throw new Error('mineru-cache-source-or-recipe-unqualified');
              const artifact = artifactFor(q.owner, parent);
              if (!artifact || !usableCache(parent, artifact))
                throw new Error('mineru-cache-source-or-recipe-unqualified');
              const raw = readDocumentParseDownload(
                q.owner.artifactRoot,
                parent.jobId,
                artifact.archiveHash,
              );
              preparing();
              admitted = true;
              const prior = selected.version;
              selected = {
                ...selected,
                version: prior + 1,
                archiveHash: retainDocumentParseDownload(q.owner.artifactRoot, selected.jobId, raw),
                stages: { ...selected.stages, fetch: 'done' },
                updatedAt: Date.now(),
              };
              const cacheJob = selected;
              await commit((guard) => q.owner.store.write(cacheJob, prior, guard));
            }
            preparing();
            return selected;
          } catch (error) {
            if (!(error instanceof Error && error.message === 'mineru-wait-stopped') || !selected)
              throw error;
            const prior = selected.version;
            selected = {
              ...selected,
              version: prior + 1,
              status: 'stopped',
              reason: 'waiting-stopped',
              updatedAt: Date.now(),
            };
            if (selected.stages.execution !== 'done')
              selected.stages = { ...selected.stages, execution: 'failed' };
            await q.owner.store.write(selected, prior, q.owner.assertCurrent);
            return selected;
          }
        },
      );
      if (q.owner.waitAbort.signal.aborted) return failure('waiting-stopped');
      current();
      runtimeCurrent();
      admitted = true;
      const context: DocumentParseExecutionContext<DocumentParseNativeInboxOriginal> = {
        store: q.owner.store as DocumentParseNativeStore<DocumentParseNativeInboxOriginal>,
        artifactRoot: q.owner.artifactRoot,
        assertOwnerCurrent: q.owner.assertCurrent,
        assertSourceCurrent: (original) => {
          runtimeCurrent();
          q.assertInput(original);
          q.native.assertCurrent();
        },
        readSource: (original) => {
          q.assertInput(original);
          return readDocumentParseSource(q.full, q.project).bytes;
        },
        admit: (work) => {
          localHandoff.assertOpen();
          return withMaterialResourceAdmission(
            { scope: 'project', projectDir: q.project },
            async () => {
              localHandoff.assertOpen();
              return work();
            },
          );
        },
        importArtifact: async () => {
          throw new Error('native-inbox-publication-owned-by-caller');
        },
        indexArtifact: async () => {
          throw new Error('native-inbox-publication-owned-by-caller');
        },
        notify: async () => {
          throw new Error('native-inbox-publication-owned-by-caller');
        },
        reconcile: async () => 'unknown',
        localRuntime: runtime,
        waitSignal: q.owner.waitAbort.signal,
        callerSignal: abort,
        trackExecution: (flight) => {
          q.owner.activeActions.add(flight);
          const settled = () => {
            q.owner.activeActions.delete(flight);
          };
          void flight.then(settled, settled);
        },
      };
      const key = documentParseExecutionKey(job);
      q.owner.waitingJobs.set(key, (q.owner.waitingJobs.get(key) ?? 0) + 1);
      try {
        if (job.status !== 'completed' || job.stages.persist !== 'done')
          job = await executeDocumentParseJob(job, context, 'persist');
      } finally {
        const count = q.owner.waitingJobs.get(key) ?? 0;
        if (count <= 1) q.owner.waitingJobs.delete(key);
        else q.owner.waitingJobs.set(key, count - 1);
      }
      if (job.status !== 'completed' || job.stages.persist !== 'done') {
        if (job.status === 'failed' && !abort?.aborted && !q.owner.waitAbort.signal.aborted) {
          emitDocParseFailure(
            q.project,
            job.jobId,
            job.reason ?? 'native-retained-parse-unavailable',
          );
        }
        return failure(job.reason ?? 'native-retained-parse-unavailable');
      }
      const read = await readNativeInboxParse(root, filePath, bytes, q.native, q.owner);
      if (abort?.aborted) return failure('waiting-stopped');
      if (read.state !== 'retained') return failure(read.reason);
      return {
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        content: read.content,
        pages: read.pages,
        sourceByteHash: read.sourceByteHash,
        assertCurrent: read.assertCurrent,
        notes: [],
      };
    });
    q.owner.activeActions.add(action);
    const settled = () => {
      q.owner.activeActions.delete(action);
    };
    void action.then(settled, settled);
    return await action;
  } catch (error) {
    if (error instanceof Error && error.message === 'mineru-wait-stopped')
      return failure('waiting-stopped');
    const read = nativeReadFailure(error);
    return failure(read.state === 'retained' ? 'native-source-unavailable' : read.reason);
  }
}
