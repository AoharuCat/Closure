import { createHash, randomUUID } from 'node:crypto';
import type {
  DocumentParseJobView,
  DocumentParseStage,
  DocumentParseStageState,
} from '@closure/shared-contracts';
import type { SourceRef } from '@closure/shared-contracts/contracts/source-lifecycle';
import type { DocumentParseNativeStore } from './documentParseNativeStore';
import type { DocumentParserConfigSnapshot } from './docParserConfigV2';
import {
  documentParserSnapshotKey,
  documentParserSnapshotSelfHostedToken,
  assertDocumentParserConfigCurrent,
} from './docParserConfigV2';
import {
  captureDocumentParserRuntime,
  type MineruPrivateRuntimeOwner,
  type MineruBeforeIndex,
} from './documentParserRuntime';
import {
  submitMineruLocal,
  resumeMineruLocal,
  uploadMineruLocal,
  submitMineruSelfHosted,
  resumeMineruSelfHosted,
  uploadMineruSelfHosted,
  fetchMineruSelfHostedArtifact,
  prepareMineruHosted,
  uploadMineruHosted,
  resumeMineruHosted,
  fetchMineruLocalArtifact,
  fetchMineruHostedArtifact,
  type MineruRemoteIdentity,
  type MineruProtocolOptions,
  type MineruProtocolResult,
  type MineruLocalUpload,
  type MineruHostedUpload,
} from './mineruProtocol';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  readDocumentParseArtifact,
  DOCUMENT_PARSE_OUTPUT_SCHEMA,
  documentParseManifestHash,
  type DocumentParseArtifact,
} from './documentParseArtifacts';
import {
  recoverDocumentParseDownload,
  retainDocumentParseDownload,
  readDocumentParseDownload,
} from './documentParseArtifacts';
import type { DocumentParseNativeInboxContext } from './documentParseSource';
import { PiAdmissionAuthorityError } from '../runtime/piDurable/authority';
import { getLogger } from '../logger';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface DocumentParseOriginal {
  sourceKind?: 'material';
  namespace:
    | { kind: 'project'; projectPath: string; workId: string; registryId: string }
    | import('@closure/shared-contracts').PiNativeGlobalMaterialScope;
  sourceRef: SourceRef & { revision: string };
  sourcePath: string;
  sourceByteHash: string;
  config: DocumentParserConfigSnapshot;
  recipe: {
    mode: 'local' | 'online' | 'self_hosted';
    parser: 'mineru';
    parserVersion: string | null;
    modelRevision: string;
    options: unknown;
    schema: string;
    pageScope: 'all';
  };
  /** Native owner captures current author/source qualification; never a renderer approval flag. */
  capturedAt: number;
  sourceInput: import('@closure/shared-contracts').PiNativeConsumedFileState;
  derivedBeforeHash: string | null;
  registeredMaterialHash: string;
  expectedPages?: number;
}
export interface DocumentParseNativeInboxOriginal {
  sourceKind: 'native-inbox';
  namespace: Extract<DocumentParseOriginal['namespace'], { kind: 'project' }>;
  work: DocumentParseNativeInboxContext['work'];
  nativeOriginal: DocumentParseNativeInboxContext['original'];
  sourcePath: string;
  sourceByteHash: string;
  sourceInput: DocumentParseOriginal['sourceInput'];
  config: DocumentParseOriginal['config'];
  recipe: DocumentParseOriginal['recipe'];
  capturedAt: number;
  expectedPages?: number;
}
export type DocumentParseJobOriginal = DocumentParseOriginal | DocumentParseNativeInboxOriginal;
export interface DocumentParseJob<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
> {
  version: number;
  jobId: string;
  sourceId: string;
  original: Original;
  status: DocumentParseJobView['status'];
  stages: Record<DocumentParseStage, DocumentParseStageState>;
  remote?: MineruRemoteIdentity;
  upload?: MineruLocalUpload | MineruHostedUpload;
  uploadAttempted?: boolean;
  effect?: 'create-dispatching' | 'create-unknown' | 'upload-dispatching' | 'upload-unknown';
  upstreamTerminal?: 'failed' | 'canceled';
  retryOfJobId?: string;
  cacheFromJobId?: string;
  upstreamPartial?: boolean;
  zipUrl?: string;
  archiveHash?: string;
  manifestHash?: string;
  recipeHash: string;
  actualRecipeHash?: string;
  publicationIntent?: {
    derivedSha256: string;
    contentHash: string;
    globalPublicationRequestId?: string;
  };
  coverage: DocumentParseJobView['coverage'];
  parserVersion?: string;
  actualTier?: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}
export interface DocumentParseExecutionContext<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
> {
  store: DocumentParseNativeStore<Original>;
  artifactRoot: string;
  /** Read the exact admitted bytes, rejecting source/root/version replacement. */
  readSource(original: Original): Uint8Array;
  assertSourceCurrent(original: Original): void;
  assertOwnerCurrent(): void;
  /** Actual material import/reindex/notification boundaries, with their own idempotent checks. */
  importArtifact(
    job: DocumentParseJob<Original>,
    artifact: DocumentParseArtifact,
    recordIntent: (intent: NonNullable<DocumentParseJob['publicationIntent']>) => Promise<void>,
  ): Promise<void>;
  indexArtifact(job: DocumentParseJob<Original>, artifact: DocumentParseArtifact): Promise<void>;
  notify(job: DocumentParseJob<Original>): Promise<void>;
  reconcile(
    stage: 'import' | 'index',
    job: DocumentParseJob<Original>,
    artifact: DocumentParseArtifact,
  ): Promise<'done' | 'not-done' | 'unknown'>;
  /** Existing material lane admission, not a new queue. */
  admit<T>(work: () => Promise<T>): Promise<T>;
  protocol?: MineruProtocolOptions;
  localRuntime?: MineruPrivateRuntimeOwner;
  localEndpoint?: string;
  beforeLocalIndex?: MineruBeforeIndex;
  wait?: () => Promise<void>;
  maxPolls?: number;
  /** Native owner shutdown stops local observation without canceling remote work. */
  waitSignal?: AbortSignal;
  /** Per-consumer observation only; the owner signal governs accepted execution. */
  callerSignal?: AbortSignal;
  trackExecution?: (flight: Promise<DocumentParseJob<Original>>) => void;
}
export function documentParseRecipe(
  config: DocumentParserConfigSnapshot,
  runtime?: MineruPrivateRuntimeOwner,
): DocumentParseOriginal['recipe'] {
  if (config.mode === 'self_hosted') {
    return {
      mode: 'self_hosted',
      parser: 'mineru',
      parserVersion: null,
      modelRevision: config.selfHosted?.baseUrl ?? 'unconfigured',
      options: config.local,
      schema: DOCUMENT_PARSE_OUTPUT_SCHEMA,
      pageScope: 'all',
    };
  }
  return {
    mode: config.mode,
    parser: 'mineru',
    parserVersion:
      config.mode === 'local' ? (runtime?.manifest.parserVersion ?? 'unavailable') : null,
    modelRevision:
      config.mode === 'local'
        ? (runtime?.manifest.modelRevision ?? 'unavailable')
        : config.online.modelVersion,
    options: config.mode === 'local' ? config.local : config.online,
    schema: DOCUMENT_PARSE_OUTPUT_SCHEMA,
    pageScope: 'all',
  };
}
export function newDocumentParseJob<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
>(sourceId: string, original: Original): DocumentParseJob<Original> {
  const now = Date.now();
  return {
    version: 1,
    jobId: randomUUID(),
    sourceId,
    original: structuredClone(original),
    recipeHash: hash(original.recipe),
    status: 'pending',
    stages: {
      execution: 'pending',
      fetch: 'pending',
      persist: 'pending',
      import: 'pending',
      index: 'pending',
      notify: 'pending',
    },
    coverage: 'unknown',
    createdAt: now,
    updatedAt: now,
  };
}
export function documentParseJobView(
  job: DocumentParseJob,
  artifact?: DocumentParseArtifact,
): DocumentParseJobView {
  let remaining = 2000;
  const pages = (artifact?.pages ?? []).slice(0, 200).map((page) => {
    const blocks = page.blocks.slice(0, Math.max(0, remaining));
    remaining -= blocks.length;
    return {
      ...page,
      blocks: blocks.map((b) => ({
        ...b,
        ...(b.text && b.text.length > 8000 ? { text: b.text.slice(0, 8000) } : {}),
      })),
    };
  });
  const truncated =
    (artifact?.pages.length ?? 0) > pages.length ||
    pages.some((p, i) => p.blocks.length !== (artifact?.pages[i]?.blocks.length ?? 0)) ||
    pages.some((p, i) => p.blocks.some((b, j) => b.text !== artifact?.pages[i]?.blocks[j]?.text));
  return {
    jobId: job.jobId,
    materialId: job.sourceId,
    sourceRevision: job.original.sourceRef.revision,
    sourceByteHash: job.original.sourceByteHash,
    mode: job.original.config.mode,
    configRevision: job.original.config.revision,
    recipeHash: job.actualRecipeHash ?? job.recipeHash,
    ...(job.parserVersion ? { parserVersion: job.parserVersion } : {}),
    status: job.status,
    stages: { ...job.stages },
    coverage: job.coverage,
    pages,
    detailsTruncated: truncated,
    ...(job.reason ? { reason: job.reason } : {}),
    canRetry:
      !['completed', 'stale', 'partial'].includes(job.status) &&
      !(job.effect === 'create-unknown' && !job.remote),
    canStopWaiting: ['pending', 'running'].includes(job.status),
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}
type ExecutionParticipant = {
  original: DocumentParseJobOriginal;
  assertSourceCurrent(): void;
  readSource(): Uint8Array;
};
function authorizedParticipant(participants: Set<ExecutionParticipant>): ExecutionParticipant {
  let expired: unknown;
  for (const participant of [...participants].reverse()) {
    try {
      participant.assertSourceCurrent();
      return participant;
    } catch (error) {
      if (
        !(error instanceof PiAdmissionAuthorityError) &&
        !(
          error instanceof Error &&
          [
            'native-inbox-context-expired',
            'native-original-request-bookend-unavailable',
            'native-original-request-bookend-changed',
          ].includes(error.message)
        )
      )
        throw error;
      expired = error;
    }
  }
  throw expired ?? new Error('mineru-wait-stopped');
}
interface DocumentParseFlight {
  promise: Promise<DocumentParseJob<DocumentParseJobOriginal>>;
  abort: AbortController;
  originalHash: string;
  participants: Set<ExecutionParticipant>;
  preparingWrite?: Promise<unknown>;
}
const active = new Map<string, DocumentParseFlight>();
function waitForCaller<T>(
  flight: Promise<T>,
  signal: AbortSignal | undefined,
  leave: () => void,
  enteredWrite?: () => Promise<unknown> | undefined,
): Promise<T> {
  if (!signal) return flight.finally(leave);
  return new Promise<T>((resolve, reject) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      const ended = () => {
        leave();
        reject(new Error('mineru-wait-stopped'));
      };
      const pending = enteredWrite?.();
      if (pending) void pending.then(ended, ended);
      else ended();
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    void flight.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', stop);
      leave();
    });
  });
}
export function stopDocumentParseWaiting(key: string): boolean {
  const current = active.get(key);
  current?.abort.abort();
  return current !== undefined;
}
export function documentParseExecutionKey(job: DocumentParseJob<DocumentParseJobOriginal>): string {
  return hash([job.original.namespace, job.jobId]);
}
async function persistPreRunResult<Original extends DocumentParseJobOriginal>(
  initial: DocumentParseJob<Original>,
  context: DocumentParseExecutionContext<Original>,
  error: unknown,
  stopped: boolean,
): Promise<DocumentParseJob<Original>> {
  let job = structuredClone(initial);
  job.status = stopped ? 'stopped' : 'failed';
  job.reason = stopped
    ? 'waiting-stopped'
    : safeDocumentParseReason(error, 'local-runtime-start-failed');
  if (job.effect) {
    job.status = stopped ? 'stopped' : 'unknown';
    job.stages.execution = 'unknown';
    job.reason = 'upstream-effect-unknown';
  } else {
    const stage = job.stages.execution === 'done' ? 'fetch' : 'execution';
    if (job.stages[stage] !== 'done') job.stages[stage] = 'failed';
  }
  job = { ...job, version: job.version + 1, updatedAt: Date.now() };
  await context.store.write(job, initial.version, () => context.assertOwnerCurrent());
  return job;
}
// Closed machine reasons from the installed parser/model/index contracts. Never
// persist arbitrary exception text (including an apparent machine-code prefix).
const indexReasons = new Set([
  'mineru-index-actual-parser-recipe-unqualified',
  'mineru-index-artifact-changed',
  'mineru-index-callback-input-mismatch',
  'mineru-index-derived-path-unavailable',
  'mineru-index-derived-publication-changed',
  'mineru-index-duplicate-block-identity',
  'mineru-index-entry-identity-collision',
  'mineru-index-global-material-numeric-plan-unreleased',
  'mineru-index-global-publication-identity-ambiguous',
  'mineru-index-global-publication-incomplete',
  'mineru-index-global-publication-owner-required',
  'mineru-index-material-publication-mismatch',
  'mineru-index-material-source-unqualified',
  'mineru-index-namespace-mismatch',
  'mineru-index-native-documents-unavailable',
  'mineru-index-native-job-changed',
  'mineru-index-native-publication-changed',
  'mineru-index-numeric-readback-unavailable',
  'mineru-index-observed-material-changed',
  'mineru-index-original-source-changed',
  'mineru-index-page-inventory-incomplete',
  'mineru-index-region-or-block-resource-unavailable',
  'mineru-index-retained-proof-changed',
  'mineru-index-retained-publication-incomplete',
  'mineru-index-source-readback-unavailable',
  'mineru-index-source-unqualified',
  'mineru-index-sql-readback-mismatch',
  'mineru-index-not-ready:explicit-provider-owner-unavailable',
  'mineru-index-not-ready:numeric-resource-unavailable',
  'mineru-index-not-ready:global-material-qualified-native-embedding-plan-unreleased',
  'mineru-index-not-ready:image-asset/local-image-provider-required',
  'mineru-index-not-ready:image-asset/production-decoder-unavailable',
  'mineru-index-not-ready:image-asset/preparation-budget-full',
  'mineru-index-incomplete',
  'mineru-structured-index-consumer-unavailable',
  'mineru-native-index-handoff-unavailable',
  'mineru-index-retry-parser-busy',
  'mineru-index-retry-native-unsettled',
  'mineru-worker-active-intake',
  'mineru-runtime-start-failed',
  'mineru-provider-sealed',
  'mineru-worker-tree-not-empty',
  'mineru-parser-native-handoff',
  'mineru-parser-index-in-progress',
  'vector-integration/selection-changed',
  'vector-integration/provider-selection-changed',
  'vector-integration/admission-closed',
  'explicit-provider-owner-unavailable',
  'image-asset/local-image-provider-required',
  'image-asset/production-decoder-unavailable',
  'unavailable',
  'selection-changed',
  'invalid-input',
  'invalid-vector',
  'artifact-invalid',
  'runtime-failed',
  'disposal-failed',
  'fresh-process-required',
  'partial-numeric-model-not-configured',
  'unavailable-numeric-model-not-configured',
  'numeric config changed',
  'numeric index stale',
]);
function safeIndexReason(error: unknown): string {
  const code =
    error !== null && typeof error === 'object'
      ? 'code' in error
        ? error.code
        : undefined
      : undefined;
  if (typeof code === 'string' && indexReasons.has(code)) return code;
  const message = error instanceof Error ? error.message : '';
  return indexReasons.has(message) ? message : 'mineru-index-incomplete';
}
// Small closed public boundary for exceptions from parser/import/guard ports.
// A machine-looking prefix is not sufficient to disclose arbitrary text.
const stageReasons = new Set([
  'mineru-artifact-corrupt',
  'mineru-protection',
  'mineru-artifact-import-failed',
  'mineru-manual-edits-preserved',
  'mineru-derived-content-unavailable',
  'mineru-global-publication-unqualified',
  'mineru-global-author-capture-required',
  'mineru-notify-undelivered',
  'mineru-invalid-key',
  'mineru-source-empty',
  'mineru-runtime-recipe-changed',
  'mineru-native-recipe-changed',
  'mineru-managed-endpoint-unavailable',
  'mineru-self-hosted-url-missing',
  'mineru-remote-identity-missing',
  'mineru-result-location-unavailable',
  'mineru-result-refresh-unavailable',
  'mineru-archive-receipt-conflict',
  'mineru-artifact-fetch-failed',
  'mineru-artifact-unavailable',
  'mineru-archive-invalid',
  'mineru-archive-ambiguous',
  'mineru-archive-member-invalid',
  'mineru-archive-oversize',
  'mineru-artifact-oversize',
  'mineru-artifact-hash-mismatch',
  'mineru-manifest-invalid',
  'mineru-manifest-hash-mismatch',
  'mineru-native-owner-unavailable',
  'mineru-native-owner-intake-sealed',
  'mineru-native-intake-sealed',
  'mineru-cache-source-or-recipe-unqualified',
  'mineru-native-original-immutable',
  'mineru-source-changed',
  'mineru-source-input-changed',
  'mineru-source-identity-changed',
  'mineru-registered-source-changed',
  'mineru-local-runtime-not-ready',
  'local-runtime-not-installed',
  'local-runtime-unavailable',
  'selected-tier-not-calibrated',
  'mineru-runtime-start-failed',
  'mineru-provider-sealed',
  'mineru-worker-tree-not-empty',
  'mineru-worker-active-intake',
  'mineru-worker-start-failed',
  'mineru-native-index-handoff-unavailable',
  'mineru-existing-upstream-reconciliation-required',
  'mineru-terminal-retry-unqualified',
  'native-inbox-context-expired',
  'native-original-request-bookend-unavailable',
  'native-original-request-bookend-changed',
]);
export function safeDocumentParseReason(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return stageReasons.has(message) ? message : fallback;
}
/** Preparation uses the SAME volatile flight map as accepted execution. It
 * coalesces selection/create/cache recovery before any competing native commit. */
export function prepareNativeDocumentParseJob(
  original: DocumentParseNativeInboxOriginal,
  sourceId: string,
  context: Pick<
    DocumentParseExecutionContext<DocumentParseNativeInboxOriginal>,
    | 'assertOwnerCurrent'
    | 'assertSourceCurrent'
    | 'readSource'
    | 'waitSignal'
    | 'callerSignal'
    | 'trackExecution'
  >,
  prepare: (
    current: () => DocumentParseNativeInboxOriginal,
    commit: <T>(
      work: (assertCurrent: () => void) => Promise<T>,
      producer?: DocumentParseNativeInboxOriginal,
    ) => Promise<T>,
  ) => Promise<DocumentParseJob<DocumentParseNativeInboxOriginal>>,
): Promise<DocumentParseJob<DocumentParseNativeInboxOriginal>> {
  if (context.callerSignal?.aborted) return Promise.reject(new Error('mineru-wait-stopped'));
  const basis = hash([
    original.namespace,
    sourceId,
    original.sourceByteHash,
    original.sourceInput,
    original.config,
    original.recipe,
  ]);
  const key = 'prepare:' + basis,
    existing = active.get(key);
  const participant: ExecutionParticipant = {
    original,
    assertSourceCurrent: () => context.assertSourceCurrent(original),
    readSource: () => context.readSource(original),
  };
  const observe = (entry: NonNullable<typeof existing>) => {
    entry.participants.add(participant);
    const flight = entry.promise as Promise<DocumentParseJob<DocumentParseNativeInboxOriginal>>;
    context.trackExecution?.(flight);
    return waitForCaller(
      flight,
      context.callerSignal,
      () => {
        entry.participants.delete(participant);
        if (entry.participants.size === 0 && active.get(key) === entry) entry.abort.abort();
      },
      () => entry.preparingWrite,
    );
  };
  if (existing) {
    if (!existing.abort.signal.aborted) return observe(existing);
    return waitForCaller(existing.promise, context.callerSignal, () => {})
      .catch((error) => {
        if (!(error instanceof Error && error.message === 'mineru-wait-stopped')) throw error;
      })
      .then(() => prepareNativeDocumentParseJob(original, sourceId, context, prepare));
  }
  const abort = new AbortController(),
    participants = new Set<ExecutionParticipant>([participant]);
  const stop = () => abort.abort();
  context.waitSignal?.addEventListener('abort', stop, { once: true });
  if (context.waitSignal?.aborted) stop();
  const current = () => {
    context.assertOwnerCurrent();
    if (abort.signal.aborted) throw new Error('mineru-wait-stopped');
    assertDocumentParserConfigCurrent(original.config);
    return authorizedParticipant(participants).original as DocumentParseNativeInboxOriginal;
  };
  const commit = async <T>(
    work: (assertCurrent: () => void) => Promise<T>,
    producer?: DocumentParseNativeInboxOriginal,
  ): Promise<T> => {
    current();
    const candidates = producer
      ? new Set(
          [...participants].filter(
            (participant) =>
              participant.original.sourceKind === 'native-inbox' &&
              JSON.stringify(participant.original.nativeOriginal) ===
                JSON.stringify(producer.nativeOriginal),
          ),
        )
      : participants;
    const admittedParticipant = authorizedParticipant(candidates);
    const assertAdmitted = () => {
      context.assertOwnerCurrent();
      assertDocumentParserConfigCurrent(original.config);
      admittedParticipant.assertSourceCurrent();
    };
    // Keep the actual qualifying caller scope alive through this entered write.
    // A caller may stop remote observation without invalidating its own commit.
    const write = Promise.resolve().then(() => work(assertAdmitted));
    entry.preparingWrite = write;
    try {
      return await write;
    } finally {
      if (entry.preparingWrite === write) entry.preparingWrite = undefined;
    }
  };
  const promise = Promise.resolve()
    .then(() => {
      current();
      return prepare(current, commit);
    })
    .finally(() => {
      context.waitSignal?.removeEventListener('abort', stop);
      if (active.get(key)?.promise === promise) active.delete(key);
    });
  const entry: DocumentParseFlight = { promise, abort, participants, originalHash: basis };
  active.set(key, entry);
  return observe(entry);
}
/** One accepted native job. Every mutating network intent is committed BEFORE I/O. */
export function executeDocumentParseJob<
  Original extends DocumentParseJobOriginal = DocumentParseOriginal,
>(
  job: DocumentParseJob<Original>,
  context: DocumentParseExecutionContext<Original>,
  through: 'persist' | 'notify' = 'notify',
): Promise<DocumentParseJob<Original>> {
  return executeJob(job, context, through);
}
/** Observe and retain only the frozen upstream identity/result. No create,
 * upload or publication is reachable when current source/config differs. */
export function reconcileDocumentParseUpstream<Original extends DocumentParseJobOriginal>(
  job: DocumentParseJob<Original>,
  context: DocumentParseExecutionContext<Original>,
): Promise<DocumentParseJob<Original>> {
  return executeJob(job, context, 'upstream');
}
function executeJob<Original extends DocumentParseJobOriginal>(
  job: DocumentParseJob<Original>,
  context: DocumentParseExecutionContext<Original>,
  through: 'persist' | 'notify' | 'upstream',
): Promise<DocumentParseJob<Original>> {
  if (context.callerSignal?.aborted) return Promise.reject(new Error('mineru-wait-stopped'));
  const key = documentParseExecutionKey(job),
    existing = active.get(key);
  const participant: ExecutionParticipant = {
    original: job.original,
    assertSourceCurrent: () => context.assertSourceCurrent(job.original),
    readSource: () => context.readSource(job.original),
  };
  const observe = (entry: NonNullable<typeof existing>) => {
    if (entry.originalHash !== hash(job.original))
      return Promise.reject(new Error('mineru-native-original-immutable'));
    entry.participants.add(participant);
    const flight = entry.promise as Promise<DocumentParseJob<Original>>;
    context.trackExecution?.(flight);
    return waitForCaller(flight, context.callerSignal, () => {
      entry.participants.delete(participant);
      if (entry.participants.size === 0 && active.get(key) === entry) entry.abort.abort();
    });
  };
  if (existing) {
    if (!existing.abort.signal.aborted && through !== 'upstream') return observe(existing);
    context.trackExecution?.(existing.promise as Promise<DocumentParseJob<Original>>);
    // A stopped observer is not a resumable execution. Join its final native
    // writes, then reload the authoritative saved version before starting again.
    return waitForCaller(existing.promise, context.callerSignal, () => {}).then(async () => {
      context.assertOwnerCurrent();
      if (context.callerSignal?.aborted) throw new Error('mineru-wait-stopped');
      const saved = await context.store.read(job.jobId);
      if (!saved || hash(saved.original) !== hash(job.original))
        throw new Error('mineru-native-original-immutable');
      return executeJob(saved, context, through);
    });
  }
  const abort = new AbortController(),
    participants = new Set<ExecutionParticipant>([participant]);
  const source = () => authorizedParticipant(participants);
  const executionContext: DocumentParseExecutionContext<Original> = {
    ...context,
    assertSourceCurrent: () => {
      source();
    },
    readSource: () => source().readSource(),
  };
  const stop = () => abort.abort();
  context.waitSignal?.addEventListener('abort', stop, { once: true });
  if (context.waitSignal?.aborted) stop();
  const promise = Promise.resolve()
    .then(() =>
      context.admit(async () => {
        let entered = false;
        let enteredRun: Promise<DocumentParseJob<Original>> | undefined;
        const execute = (
          executionContext: DocumentParseExecutionContext<Original>,
          download?: NonNullable<ReturnType<typeof recoverDocumentParseDownload>>,
          persisted?: (job: DocumentParseJob<Original>) => void,
        ) => {
          entered = true;
          enteredRun = run(
            job,
            executionContext,
            abort.signal,
            download,
            persisted ?? (through === 'persist' ? () => {} : undefined),
          );
          return enteredRun;
        };
        const admitted = async () => {
          if (through === 'upstream') {
            entered = true;
            enteredRun = reconcileUpstream(job, executionContext, abort.signal);
            return enteredRun;
          }
          if (
            job.original.config.mode !== 'local' ||
            (job.stages.execution === 'done' && job.stages.fetch === 'done')
          )
            return execute(executionContext);
          if (job.stages.execution === 'done') {
            const download = recoverDocumentParseDownload(context.artifactRoot, job.jobId);
            if (download) return execute(executionContext, download);
          }
          const owner =
            context.localRuntime ?? captureDocumentParserRuntime(job.original.config.local.tier);
          let persisted: DocumentParseJob<Original> | undefined;
          let beforeLocalIndex = context.beforeLocalIndex;
          const upstream = await owner.withEndpoint(
            { signal: abort.signal, tier: job.original.config.local.tier },
            (endpoint, beforeIndex) => {
              beforeLocalIndex ??= beforeIndex;
              return execute(
                { ...executionContext, localRuntime: owner, localEndpoint: endpoint },
                undefined,
                (result) => {
                  persisted = result;
                },
              );
            },
          );
          // Release this job's actual worker borrow before any import/index/model
          // consumer can wait for physical settlement of that same worker.
          return persisted && through === 'notify'
            ? run(
                persisted,
                { ...executionContext, localRuntime: owner, beforeLocalIndex },
                abort.signal,
              )
            : upstream;
        };
        try {
          return await admitted();
        } catch (error) {
          if (entered) {
            if (enteredRun) await enteredRun;
            throw error;
          }
          return persistPreRunResult(job, context, error, abort.signal.aborted);
        }
      }),
    )
    .finally(() => {
      context.waitSignal?.removeEventListener('abort', stop);
      if (active.get(key)?.promise === promise) active.delete(key);
    });
  const entry = { promise, abort, participants, originalHash: hash(job.original) };
  active.set(key, entry);
  return observe(entry);
}
function logLocalTerminalFailure(jobId: string, result: MineruProtocolResult): void {
  if (result.state !== 'failed' || result.remote?.mode !== 'local') return;
  const file = Array.isArray(result.raw.files) ? result.raw.files[0] : undefined;
  const error =
    file !== null && typeof file === 'object' && !Array.isArray(file)
      ? (file as Record<string, unknown>).error
      : undefined;
  const code =
    error !== null && typeof error === 'object' && !Array.isArray(error)
      ? (error as Record<string, unknown>).code
      : undefined;
  const errorCode =
    typeof code === 'string' &&
    [
      'parse_failed',
      'engine_dead',
      'task_submission_failed',
      'task_refresh_failed',
      'upload_expired',
    ].includes(code)
      ? code
      : undefined;
  getLogger().warn(
    { jobId, state: result.state, ...(errorCode === undefined ? {} : { errorCode }) },
    'mineru-upstream-terminal',
  );
}

async function reconcileUpstream<Original extends DocumentParseJobOriginal>(
  initial: DocumentParseJob<Original>,
  c: DocumentParseExecutionContext<Original>,
  signal: AbortSignal,
): Promise<DocumentParseJob<Original>> {
  let job = structuredClone(initial);
  let terminalFailure: MineruProtocolResult | undefined;
  const current = () => {
    c.assertOwnerCurrent();
    if (signal.aborted) throw new Error('mineru-wait-stopped');
    c.assertSourceCurrent(job.original);
  };
  current();
  if (job.upstreamTerminal) return job;
  if (job.effect && !job.remote) return job; // Missing remote identity is not no-effect.
  if (job.remote && job.stages.execution !== 'done') {
    const options = { ...c.protocol, signal };
    const result =
      job.remote.mode === 'local'
        ? await resumeMineruLocal(job.remote, options)
        : job.remote.mode === 'self_hosted'
          ? await resumeMineruSelfHosted(
              job.remote,
              documentParserSnapshotSelfHostedToken(job.original.config),
              options,
            )
          : await resumeMineruHosted(
              job.remote,
              documentParserSnapshotKey(job.original.config),
              options,
            );
    current();
    if ('remote' in result && result.remote) job.remote = result.remote;
    if (result.state === 'execution-completed' || result.state === 'partial') {
      job.stages.execution = 'done';
      job.zipUrl = result.zipUrl;
      delete job.effect;
      delete job.upload;
      delete job.uploadAttempted;
      if (result.state === 'partial') {
        job.upstreamPartial = true;
        job.coverage = 'partial';
      }
    } else if (result.state === 'failed' || result.state === 'canceled') {
      job.upstreamTerminal = result.state;
      job.status = 'failed';
      job.stages.execution = 'failed';
      job.reason = 'upstream-' + result.state;
      delete job.effect;
      terminalFailure = result;
    } else {
      // GET may report an upload action, but this observer never dispatches it.
      job.status = 'unknown';
      job.reason = 'upstream-reconciliation-required';
      if (result.state === 'upload-required' && !job.upload) job.upload = result.upload;
      if (job.effect) job.stages.execution = 'unknown';
    }
  }
  if (!job.effect && job.stages.execution === 'done') {
    // Positive completion still owns its result. Reuse only the retained GET /
    // decode / atomic-save suffix, with the old identity/recipe and no publication.
    // In particular Task9 cannot release a local worker while this artifact is absent.
    job = await run(job, c, signal, undefined, () => {});
    if (job.stages.fetch !== 'done' || job.stages.persist !== 'done') return job;
  }
  if (!job.effect && (job.stages.execution === 'done' || !job.remote)) {
    job.status = 'stale';
    job.reason = 'source-or-config-changed';
  }
  const prior = job.version;
  job = { ...job, version: prior + 1, updatedAt: Date.now() };
  current();
  await c.store.write(job, prior, current);
  if (terminalFailure) logLocalTerminalFailure(job.jobId, terminalFailure);
  return job;
}
async function run<Original extends DocumentParseJobOriginal>(
  initial: DocumentParseJob<Original>,
  c: DocumentParseExecutionContext<Original>,
  signal: AbortSignal,
  download?: NonNullable<ReturnType<typeof recoverDocumentParseDownload>>,
  persisted?: (job: DocumentParseJob<Original>) => void,
): Promise<DocumentParseJob<Original>> {
  let job = structuredClone(initial),
    stage: DocumentParseStage = 'execution';
  let nativeWriteFailed = false;
  const save = async () => {
    const prior = job.version,
      next = { ...job, version: prior + 1, updatedAt: Date.now() };
    try {
      await c.store.write(next, prior, () => c.assertOwnerCurrent());
      job = next;
    } catch (error) {
      nativeWriteFailed = true;
      throw error;
    }
  };
  const current = () => {
    c.assertOwnerCurrent();
    if (signal.aborted) throw new Error('mineru-wait-stopped');
    c.assertSourceCurrent(job.original);
    assertDocumentParserConfigCurrent(job.original.config);
  };
  const fail = async (error: unknown): Promise<DocumentParseJob<Original>> => {
    if (nativeWriteFailed) throw error;
    const code = error instanceof Error ? error.message : '';
    const guardChanged =
      [
        'mineru-source-changed',
        'mineru-source-input-changed',
        'mineru-source-identity-changed',
        'mineru-registered-source-changed',
        'mineru-config-changed',
      ].includes(code) ||
      (error instanceof Error &&
        error.name === 'MineruConfigError' &&
        'code' in error &&
        error.code === 'stale');
    job.status = signal.aborted ? 'stopped' : guardChanged ? 'stale' : 'failed';
    job.reason = signal.aborted
      ? 'waiting-stopped'
      : job.status === 'stale'
        ? 'source-or-config-changed'
        : safeDocumentParseReason(error, 'parser-stage-failed');
    // A dispatch intent cannot be converted to known failure by a thrown/lost response.
    if (job.effect) {
      job.status = signal.aborted ? 'stopped' : 'unknown';
      job.stages.execution = 'unknown';
    } else if (job.stages[stage] !== 'done')
      job.stages[stage] = stage === 'import' && job.publicationIntent ? 'unknown' : 'failed';
    await save();
    return job;
  };
  const options: MineruProtocolOptions = { ...c.protocol, signal };
  const executionDone = () => job.stages.execution === 'done';
  const accept = async (result: MineruProtocolResult, mutation?: 'create' | 'upload') => {
    if ('remote' in result && result.remote) job.remote = result.remote;
    if (result.state === 'submission-unknown') {
      job.effect = job.effect?.startsWith('upload') ? 'upload-unknown' : 'create-unknown';
      job.status = 'unknown';
      job.stages.execution = 'unknown';
      job.reason = 'upstream-effect-unknown';
      await save();
      return false;
    }
    if (result.state === 'unavailable') {
      if (!mutation && job.effect) {
        job.effect = job.effect.startsWith('upload') ? 'upload-unknown' : 'create-unknown';
        job.status = signal.aborted ? 'stopped' : 'unknown';
        job.stages.execution = 'unknown';
        job.reason = 'upstream-effect-unknown';
        await save();
        return false;
      }
      delete job.effect;
      if (mutation === 'upload') {
        delete job.uploadAttempted;
      }
      job.status = signal.aborted ? 'stopped' : 'failed';
      job.stages.execution = 'failed';
      job.reason = 'upstream-' + result.reason;
      await save();
      return false;
    }
    if (result.state === 'failed' || result.state === 'canceled') {
      job.upstreamTerminal = result.state;
      job.status = 'failed';
      job.stages.execution = 'failed';
      job.reason = 'upstream-' + result.state;
      delete job.effect;
      await save();
      logLocalTerminalFailure(job.jobId, result);
      return false;
    }
    if (result.state === 'partial') {
      job.status = 'partial';
      job.upstreamPartial = true;
      job.stages.execution = 'done';
      job.coverage = 'partial';
      job.zipUrl = result.zipUrl;
      delete job.effect;
      await save();
      return !!result.zipUrl;
    }
    if (result.state === 'execution-completed') {
      job.stages.execution = 'done';
      job.zipUrl = result.zipUrl;
      delete job.effect;
      delete job.upload;
      delete job.uploadAttempted;
      await save();
      return true;
    }
    if (result.state === 'upload-required') job.upload = result.upload;
    delete job.effect;
    job.status = 'pending';
    job.stages.execution = 'running';
    await save();
    return true;
  };
  const uploadPending = async (): Promise<boolean> => {
    if (!job.upload) return true;
    if (
      job.uploadAttempted ||
      job.effect === 'upload-unknown' ||
      job.effect === 'upload-dispatching'
    ) {
      job.uploadAttempted = true;
      job.effect = 'upload-unknown';
      job.status = 'unknown';
      job.stages.execution = 'unknown';
      job.reason = 'upload-reconciliation-required';
      await save();
      return false;
    }
    current();
    const bytes = c.readSource(job.original);
    current();
    job.effect = 'upload-dispatching';
    job.uploadAttempted = true;
    await save();
    try {
      current();
    } catch (error) {
      delete job.effect;
      delete job.uploadAttempted;
      throw error;
    }
    const result =
      'url' in job.upload
        ? job.upload.remote.mode === 'self_hosted'
          ? await uploadMineruSelfHosted(
              job.upload,
              bytes,
              documentParserSnapshotSelfHostedToken(job.original.config),
              options,
            )
          : await uploadMineruLocal(job.upload, bytes, options)
        : await uploadMineruHosted(job.upload, bytes, options);
    return accept(result, 'upload');
  };
  try {
    c.assertOwnerCurrent();
    if (job.upstreamTerminal && !job.effect) return job; // Explicit author retry creates a linked fresh occurrence in the service.
    if (job.stages.execution !== 'done') {
      current();
      let onlineKey: string | undefined;
      let selfHostedToken: string | undefined;
      let selfHostedTokenLoaded = false;
      const resolveSelfHostedToken = () => {
        if (!selfHostedTokenLoaded) {
          selfHostedToken = documentParserSnapshotSelfHostedToken(job.original.config);
          selfHostedTokenLoaded = true;
        }
        return selfHostedToken;
      };
      // A persisted dispatch without receipt is unknown after restart. Reconcile by saved identity only.
      if (job.effect && !job.remote) {
        job.status = 'unknown';
        job.stages.execution = 'unknown';
        job.reason = 'upstream-effect-unknown';
        job.effect = 'create-unknown';
        await save();
        return job;
      }
      if (!job.remote) {
        if (job.original.config.mode === 'local') {
          const owner =
            c.localRuntime ?? captureDocumentParserRuntime(job.original.config.local.tier);
          if (
            owner.manifest.modelRevision !== job.original.recipe.modelRevision ||
            owner.manifest.parserVersion !== job.original.recipe.parserVersion
          )
            throw new Error('mineru-runtime-recipe-changed');
          if (!c.localEndpoint) throw new Error('mineru-managed-endpoint-unavailable');
        }
        if (job.original.config.mode === 'online') {
          onlineKey = documentParserSnapshotKey(job.original.config);
          if (!onlineKey.trim() || /[\r\n]/.test(onlineKey)) throw new Error('mineru-invalid-key');
        }
        if (job.original.config.mode === 'self_hosted') {
          if (!job.original.config.selfHosted?.baseUrl)
            throw new Error('mineru-self-hosted-url-missing');
          const token = resolveSelfHostedToken();
          if (token !== undefined && (!token.trim() || /[\r\n]/.test(token)))
            throw new Error('mineru-invalid-key');
        }
        const bytes = c.readSource(job.original);
        current();
        if (!bytes.byteLength) throw new Error('mineru-source-empty');
        job.stages.execution = 'running';
        job.status = 'running';
        job.effect = 'create-dispatching';
        await save();
        try {
          current();
        } catch (error) {
          delete job.effect;
          throw error;
        }
        if (job.original.config.mode === 'online') {
          const settings = job.original.config.online;
          const result = await prepareMineruHosted(
            {
              fileName: job.original.sourcePath.split(/[\\/]/).pop()!,
              dataId: job.jobId,
              ...settings,
            },
            onlineKey!,
            options,
          );
          if (result.state === 'upload-prepared') {
            job.remote = result.upload.remote;
            job.upload = result.upload;
            delete job.effect;
            await save();
          } else {
            await accept(result, 'create');
            return job;
          }
        } else if (job.original.config.mode === 'self_hosted') {
          const result = await submitMineruSelfHosted(
            {
              baseUrl: job.original.config.selfHosted!.baseUrl,
              bytes,
              fileName: job.original.sourcePath.split(/[\\/]/).pop()!,
              tier: job.original.config.local.tier,
              ocrMode: job.original.config.local.ocrMode,
              pageRange: 'all',
              outputFormats: ['default'],
            },
            resolveSelfHostedToken(),
            options,
          );
          if (!(await accept(result, 'create'))) return job;
        } else {
          const result = await submitMineruLocal(
            {
              baseUrl: c.localEndpoint!,
              bytes,
              fileName: job.original.sourcePath.split(/[\\/]/).pop()!,
              tier: job.original.config.local.tier,
              ocrMode: job.original.config.local.ocrMode,
              pageRange: 'all',
              outputFormats: ['default'],
            },
            options,
          );
          if (!(await accept(result, 'create'))) return job;
        }
      }
      const uploadNeedsReconciliation = () =>
        job.uploadAttempted === true ||
        job.effect === 'upload-unknown' ||
        job.effect === 'upload-dispatching';
      if (job.upload && !uploadNeedsReconciliation() && !(await uploadPending())) return job;
      const polls = c.maxPolls ?? 60;
      for (let i = 0; i < polls && !executionDone(); i++) {
        if (signal.aborted) throw new Error('mineru-wait-stopped');
        c.assertOwnerCurrent();
        if (job.remote?.mode === 'online')
          onlineKey ??= documentParserSnapshotKey(job.original.config);
        const result =
          job.remote?.mode === 'local'
            ? await resumeMineruLocal(job.remote, options)
            : job.remote?.mode === 'self_hosted'
              ? await resumeMineruSelfHosted(job.remote, resolveSelfHostedToken(), options)
              : job.remote?.mode === 'online'
                ? await resumeMineruHosted(job.remote, onlineKey!, options)
                : undefined;
        if (!result) throw new Error('mineru-remote-identity-missing');
        if (result.state === 'upload-required') {
          if (uploadNeedsReconciliation()) {
            if (!job.upload) job.upload = result.upload;
            job.uploadAttempted = true;
            job.effect = 'upload-unknown';
            job.status = 'unknown';
            job.stages.execution = 'unknown';
            job.reason = 'upload-reconciliation-required';
            await save();
            return job;
          }
          job.upload = result.upload;
          delete job.effect;
          job.status = 'pending';
          await save();
          if (!(await uploadPending())) return job;
          continue;
        }
        if (!(await accept(result))) return job;
        if (!executionDone())
          await (c.wait?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 1000)));
      }
      if (!executionDone()) {
        job.status = 'stopped';
        job.reason = 'poll-limit-reached';
        await save();
        return job;
      }
    }
    let artifact: DocumentParseArtifact;
    if (job.stages.persist === 'done' && job.archiveHash) {
      artifact = readDocumentParseArtifact(c.artifactRoot, job.jobId, {
        sourceByteHash: job.original.sourceByteHash,
        recipeHash: job.actualRecipeHash ?? job.recipeHash,
        archiveHash: job.archiveHash,
        manifestHash: job.manifestHash ?? '',
      });
    } else {
      let bytes: Uint8Array;
      if (job.stages.fetch === 'done' && job.archiveHash)
        bytes = readDocumentParseDownload(c.artifactRoot, job.jobId, job.archiveHash);
      else {
        stage = 'fetch';
        const retained = download ?? recoverDocumentParseDownload(c.artifactRoot, job.jobId);
        if (retained) {
          if (job.archiveHash && job.archiveHash !== retained.archiveHash)
            throw new Error('mineru-archive-receipt-conflict');
          bytes = retained.bytes;
          job.archiveHash = retained.archiveHash;
          job.stages.fetch = 'done';
          await save();
        } else {
          // Signed downloads can expire after upstream completion. Reconcile only the retained
          // identity; a failed fetch never re-enters creation or upload, even if GET is unavailable.
          if (job.stages.fetch === 'failed' && job.remote) {
            c.assertOwnerCurrent();
            if (signal.aborted) throw new Error('mineru-wait-stopped');
            const refreshed =
              job.remote.mode === 'local'
                ? await resumeMineruLocal(job.remote, options)
                : job.remote.mode === 'self_hosted'
                  ? await resumeMineruSelfHosted(
                      job.remote,
                      documentParserSnapshotSelfHostedToken(job.original.config),
                      options,
                    )
                  : await resumeMineruHosted(
                      job.remote,
                      documentParserSnapshotKey(job.original.config),
                      options,
                    );
            if (
              (refreshed.state !== 'execution-completed' && refreshed.state !== 'partial') ||
              !refreshed.zipUrl
            )
              throw new Error('mineru-result-refresh-unavailable');
            job.remote = refreshed.remote ?? job.remote;
            job.zipUrl = refreshed.zipUrl;
            if (refreshed.state === 'partial') job.upstreamPartial = true;
            await save();
          }
          job.stages.fetch = 'running';
          await save();
          if (!job.remote || !job.zipUrl) throw new Error('mineru-result-location-unavailable');
          bytes =
            job.remote.mode === 'local'
              ? await fetchMineruLocalArtifact(job.remote, job.zipUrl, 256 * 1024 * 1024, options)
              : job.remote.mode === 'self_hosted'
                ? await fetchMineruSelfHostedArtifact(
                    job.remote,
                    job.zipUrl,
                    256 * 1024 * 1024,
                    documentParserSnapshotSelfHostedToken(job.original.config),
                    options,
                  )
                : await fetchMineruHostedArtifact(job.zipUrl, 256 * 1024 * 1024, options);
          job.archiveHash = retainDocumentParseDownload(c.artifactRoot, job.jobId, bytes);
          job.stages.fetch = 'done';
          await save();
        }
      }
      stage = 'persist';
      job.stages.persist = 'running';
      await save();
      const decoded = await decodeDocumentParseArchive(bytes, {
        sourceByteHash: job.original.sourceByteHash,
        recipeHash: job.recipeHash,
        jobId: job.jobId,
      });
      artifact = decoded.artifact;
      if (job.upstreamPartial) artifact.coverage = 'partial';
      else if (job.original.expectedPages === undefined) artifact.coverage = 'unknown';
      else if (
        artifact.pages.length !== job.original.expectedPages ||
        new Set(artifact.pages.map((page) => page.pageIndex)).size !== job.original.expectedPages ||
        artifact.pages.some(
          (page) => page.pageIndex < 0 || page.pageIndex >= job.original.expectedPages!,
        )
      )
        artifact.coverage = 'partial';
      else if (
        artifact.format === 'mineru-legacy-middle' &&
        job.original.config.mode === 'online' &&
        job.original.recipe.pageScope === 'all' &&
        job.stages.execution === 'done' &&
        Number.isSafeInteger(job.original.expectedPages) &&
        job.original.expectedPages > 0
      )
        artifact.coverage = 'complete';
      job.actualRecipeHash = hash([
        job.original.recipe,
        {
          parserVersion: artifact.parserVersion ?? null,
          actualTier: artifact.actualTier ?? null,
          actualBackend: artifact.actualBackend ?? null,
        },
      ]);
      artifact.recipeHash = job.actualRecipeHash;
      persistDocumentParseArchive(c.artifactRoot, job.jobId, bytes, decoded);
      job.manifestHash = documentParseManifestHash(artifact);
      job.archiveHash = artifact.archiveHash;
      job.coverage = artifact.coverage;
      job.parserVersion = artifact.parserVersion;
      job.actualTier = artifact.actualTier;
      job.stages.persist = 'done';
      await save();
    }
    if (
      artifact.coverage !== 'complete' ||
      !artifact.parserVersion ||
      (job.original.config.mode === 'online' &&
        artifact.format === 'mineru-legacy-middle' &&
        artifact.actualBackend !== job.original.config.online.modelVersion) ||
      (job.original.config.mode === 'local' &&
        (artifact.actualTier !== job.original.config.local.tier ||
          artifact.parserVersion !== job.original.recipe.parserVersion))
    ) {
      job.status = 'partial';
      job.reason =
        artifact.coverage === 'complete'
          ? 'actual-parser-recipe-unverified'
          : 'document-coverage-' + artifact.coverage;
      await save();
      return job;
    }
    if (persisted) {
      current();
      if (job.original.sourceKind === 'native-inbox') {
        job.status = 'completed';
        delete job.reason;
        await save();
      }
      persisted(job);
      return job;
    }
    for (const suffix of ['import', 'index', 'notify'] as const) {
      stage = suffix;
      if (job.stages[suffix] === 'done') continue;
      current();
      if (['running', 'unknown', 'failed'].includes(job.stages[suffix]) && suffix !== 'notify') {
        const state = await c.reconcile(suffix, job, artifact);
        if (state === 'unknown') {
          job.status = 'unknown';
          job.stages[suffix] = 'unknown';
          job.reason = 'publication-effect-unknown';
          await save();
          return job;
        }
        if (state === 'done') {
          job.stages[suffix] = 'done';
          await save();
          continue;
        }
      }
      if (suffix === 'index') {
        const rejectIndex = async (error: unknown) => {
          if (nativeWriteFailed) throw error;
          // Consumer readiness is independent of parser source/config guards.
          // Settle every entered callback/write while the phase fence is held.
          try {
            current();
          } catch (guardError) {
            await fail(guardError);
            return false;
          }
          job.status = 'failed';
          job.stages.index = 'failed';
          job.reason = safeIndexReason(error);
          await save();
          return false;
        };
        const perform = async () => {
          try {
            current();
            job.stages.index = 'running';
            await save();
            current();
            await c.indexArtifact(job, artifact);
            current();
            job.stages.index = 'done';
            await save();
            return true;
          } catch (error) {
            return rejectIndex(error);
          }
        };
        try {
          if (job.original.config.mode === 'local') {
            const owner =
              c.localRuntime ?? captureDocumentParserRuntime(job.original.config.local.tier);
            const beforeIndex = c.beforeLocalIndex ?? owner.beforeIndex;
            if (!beforeIndex) throw new Error('mineru-native-index-handoff-unavailable');
            if (!(await beforeIndex(perform))) return job;
          } else if (!(await perform())) return job;
        } catch (error) {
          await rejectIndex(error);
          return job;
        }
        continue;
      } else {
        job.stages[suffix] = 'running';
        await save();
        current();
        if (suffix === 'import')
          await c.importArtifact(job, artifact, async (intent) => {
            job.publicationIntent = intent;
            await save();
            current();
          });
        else await c.notify(job);
      }
      current();
      job.stages[suffix] = 'done';
      await save();
    }
    job.status = 'completed';
    delete job.reason;
    await save();
    return job;
  } catch (error) {
    return fail(error);
  }
}
