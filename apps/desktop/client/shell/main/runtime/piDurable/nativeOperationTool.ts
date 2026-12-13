import path from 'node:path';
import { recordArcAuditRequestSchema } from '@closure/shared-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type {
  Json,
  NativeMentionByteAssemblyReceipt,
  PiNativeAuthorProfileAutoOperand,
  PiNativeLiveToolOccurrence,
  PiNativeOccurrenceContext,
  PiNativeOperationRef,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
  nativeChapterSourceMutationSchema,
  nativeChapterSourceTargetIdentity,
  nativeChapterSourceReadSchema,
} from '../nativeChapterSourceReceipt';
import { canonicalJsonHash } from '../storeRuntimeCore';
import { isPlainObject } from './runBudget';
import { qualifyNativeProfileAppendSource } from './nativeProfileSourceReceipt';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';
import type { ClosurePiAuthority } from './authority';
import type { PiGatewayServices, BeginLeafOccurrenceInput } from './gatewayServices';
import {
  atlasExecutionResult,
  classifyAtlasOperationResultInTx,
  isAtlasNativeProducer,
  qualifyAtlasOperationStoredState,
  qualifyAtlasStoredOccurrenceInTx,
  readAtlasClaim,
  readAtlasInnerTerminalInTx,
  readAtlasLink,
  readAtlasOuterRow,
  readAtlasSealedRefusalInTx,
} from '../../atlas/agentOperationRecords';
export const nativeSourceJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
export const nativeSourceHash = (value: unknown) => canonicalJsonHash(nativeSourceJson(value));

async function settleAtlasOperationErrorFromActualState(
  input: { adapter: BetterSqliteAdapter; services: PiGatewayServices },
  producer: NativeToolProducer,
  occurrenceKey: string,
  error: unknown,
) {
  await input.adapter.transactionSyncQueued((tx) => {
    const row = readAtlasOuterRow(tx, occurrenceKey);
    if (!row) throw new Error('native-atlas-link-mismatch');
    const evidence: unknown = JSON.parse(row.evidence_json ?? 'null');
    if (isPlainObject(evidence) && evidence.kind === 'native-atlas-admission-refusal') {
      readAtlasSealedRefusalInTx(tx, producer, row);
      return;
    }
    if (evidence !== null) {
      const actual = readAtlasInnerTerminalInTx(tx, producer, readAtlasLink(evidence));
      const result = atlasExecutionResult(actual.actualResult, true);
      const classified = classifyAtlasOperationResultInTx(tx, producer, occurrenceKey, result);
      input.services.settleLeafOccurrence(
        occurrenceKey,
        {
          status: classified.status,
          evidence: classified.evidence,
          result: nativeSourceJson(result),
          claim: nativeSourceJson({
            ...readAtlasClaim(row),
            stage: 'atlas-result-delivery',
            error: error instanceof Error ? error.message : String(error),
            delivered: false,
          }),
        },
        tx,
      );
      return;
    }
    // No Atlas result/association is not proof of no effect. In particular this
    // must never use the generic absence-of-chapter-progress inference.
    input.services.settleLeafOccurrence(
      occurrenceKey,
      {
        status: 'unknown',
        claim: nativeSourceJson({
          stage: 'atlas-before-association',
          error: error instanceof Error ? error.message : String(error),
        }),
      },
      tx,
    );
  });
}

export const NATIVE_TOOL_PRODUCER_REVISION = 'closure.native-tool-producer';
export const NATIVE_PROFILE_AUTO_ORIGIN = 'native-author-profile-auto';
export interface NativeToolProducer {
  readonly version: 1;
  readonly operation: PiNativeOperationRef;
  readonly role: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly invocationKey: string;
  readonly toolId: string;
  readonly paramsHash: string;
  readonly manifestRevision: string;
  readonly toolOccurrence?: PiNativeLiveToolOccurrence;
  readonly rootToolOccurrence?: PiNativeLiveToolOccurrence;
  readonly toolTaskId?: number;
  readonly generationTaskId?: number;
  readonly submissionId?: number;
  readonly lineage: readonly PiNativeOperationRef[];
  readonly params: Json;
  readonly profileAutoSource?: Json;
  /** Exact durable purpose-specific claim, only readonly chapter reader may carry it. */
  readonly discussionSource?: Json;
  /** Exact main-owned action claim; never a model tool capability. */
  readonly sourceUpdateSource?: Json;
}
type SourceMutation = ReturnType<typeof nativeChapterSourceMutationSchema.parse>;
const mentionSha = z.string().regex(/^[a-f0-9]{64}$/);
const nonEmptyStr = z.string().min(1);
const operationRefSchema = z
  .object({ projectPath: nonEmptyStr, sessionId: nonEmptyStr, originalRequestId: nonEmptyStr })
  .strict();
const extractMetadataAndDisposition = (result: unknown) => {
  const metadata =
    isPlainObject(result) && isPlainObject(result.metadata) ? result.metadata : undefined;
  const disposition =
    metadata && isPlainObject(metadata.nativeLeafDisposition)
      ? metadata.nativeLeafDisposition
      : undefined;
  return { metadata, disposition };
};
export const nativeMentionByteAssemblyReceiptSchema: z.ZodType<NativeMentionByteAssemblyReceipt> = z
  .object({
    kind: z.literal('native-mention-byte-assembly'),
    version: z.literal(1),
    operation: operationRefSchema,
    occurrenceKey: nonEmptyStr,
    toolId: z.literal('record_episode_mentions'),
    paramsHash: mentionSha,
    manifestRevision: nonEmptyStr,
    projectId: nonEmptyStr,
    episodeId: nonEmptyStr,
    generation: z.string().uuid(),
    recipe: z.literal('mention.coarse-accepted-bytes.v1'),
    basisSha256: mentionSha,
    rowsSha256: mentionSha,
    signalsSha256: mentionSha,
  })
  .strict();
/** The stored result and evidence must name the same actual derivative producer. */
export function qualifyNativeMentionReceipt(
  producer: NativeToolProducer,
  evidence: unknown,
  result: unknown,
): NativeMentionByteAssemblyReceipt {
  const receipt = nativeMentionByteAssemblyReceiptSchema.parse(evidence);
  const { metadata, disposition } = extractMetadataAndDisposition(result);
  if (
    producer.toolId !== 'record_episode_mentions' ||
    producer.role !== 'chain-mutation' ||
    !isPlainObject(producer.params) ||
    receipt.occurrenceKey !== `${nativeToolSessionId(producer)}:leaf` ||
    receipt.paramsHash !== producer.paramsHash ||
    producer.paramsHash !== nativeSourceHash(producer.params) ||
    receipt.manifestRevision !== producer.manifestRevision ||
    nativeSourceHash(receipt.operation) !== nativeSourceHash(producer.operation) ||
    receipt.episodeId !== producer.params.episodeId ||
    metadata?.ok !== true ||
    metadata.byteAssembly !== 'current' ||
    metadata.generation !== receipt.generation ||
    nativeSourceHash(metadata.nativeMentionByteAssembly ?? null) !== nativeSourceHash(receipt) ||
    disposition?.status !== 'confirmed' ||
    nativeSourceHash(disposition.evidence ?? null) !== nativeSourceHash(receipt)
  )
    throw new Error('native-mention-original-receipt-mismatch');
  return receipt;
}
const nativeArcPublicationSchema = z
  .object({
    kind: z.literal('native-arc-audit-publication'),
    version: z.literal(1),
    operation: operationRefSchema,
    occurrenceKey: nonEmptyStr,
    toolId: z.literal('record_arc_audit'),
    paramsHash: mentionSha,
    manifestRevision: nonEmptyStr,
    publication: z
      .object({
        kind: z.literal('native-arc-audit'),
        witnessSha256: mentionSha,
        arcRef: nonEmptyStr,
        auditKind: z.enum(['closure', 'stagnation']),
      })
      .strict(),
  })
  .strict();
/** Validate the original stored publication/result/producer, not current source. */
export function qualifyNativeArcPublication(
  producer: NativeToolProducer,
  evidence: unknown,
  result: unknown,
) {
  const receipt = nativeArcPublicationSchema.parse(evidence);
  const params = recordArcAuditRequestSchema.parse(producer.params);
  const { metadata, disposition } = extractMetadataAndDisposition(result);
  if (
    producer.toolId !== 'record_arc_audit' ||
    producer.role !== 'chain-mutation' ||
    !params.nativeCompletedInput ||
    receipt.occurrenceKey !== `${nativeToolSessionId(producer)}:leaf` ||
    receipt.paramsHash !== producer.paramsHash ||
    producer.paramsHash !== nativeSourceHash(producer.params) ||
    receipt.manifestRevision !== producer.manifestRevision ||
    nativeSourceHash(receipt.operation) !== nativeSourceHash(producer.operation) ||
    nativeSourceHash(params.nativeCompletedInput.operation) !==
      nativeSourceHash(producer.operation) ||
    receipt.publication.arcRef !== params.result.arcRef ||
    receipt.publication.auditKind !== params.auditKind ||
    metadata?.ok !== true ||
    metadata.recorded !== true ||
    metadata.qualified !== true ||
    metadata.arcRef !== receipt.publication.arcRef ||
    metadata.auditKind !== receipt.publication.auditKind ||
    nativeSourceHash(metadata.nativeArcPublication ?? null) !==
      nativeSourceHash(receipt.publication) ||
    disposition?.status !== 'confirmed' ||
    nativeSourceHash(disposition.evidence ?? null) !== nativeSourceHash(receipt)
  )
    throw new Error('native-arc-original-publication-mismatch');
  return receipt;
}
export interface NativeToolOccurrenceContext extends PiNativeOccurrenceContext {
  readonly markEffectStarted: () => void;
  readonly recordSourceMutation: (mutation: unknown) => Promise<void>;
  /** Main writer only, after its original registry transaction commits, under its existing lock. */
  readonly recordMentionByteAssembly: (
    input: {
      projectId: string;
      episodeId: string;
      basisJson: string;
      rowsSha256: string;
      signalsSha256: string;
    },
    validate: () => void,
  ) => Promise<NativeMentionByteAssemblyReceipt>;
}
const occurrenceScope = new AsyncLocalStorage<NativeToolOccurrenceContext>();
const activeDerivedSummary = new WeakMap<
  NativeToolOccurrenceContext,
  (tx: BetterSqliteTransactionContext) => void
>();
const activeSourceReads = new WeakMap<NativeToolOccurrenceContext, <T>(read: () => T) => T>();
const activeDispatchingOccurrences = new Map<string, Map<symbol, string>>();
const activeDispatchKey = (projectPath: string, key: string) =>
  `${path.resolve(projectPath)}\0${key}`;
const activeDispatchSignature = (p: NativeToolProducer, authorityProjectPath: string) =>
  JSON.stringify([
    p.conversationId,
    nativeSourceHash(p.operation),
    p.toolId,
    p.paramsHash,
    p.manifestRevision,
    path.resolve(authorityProjectPath),
  ]);
export const currentNativeToolOccurrence = () => occurrenceScope.getStore();
const sourceGuard = new AsyncLocalStorage<{
  operation: PiNativeOperationRef;
  occurrenceKey: string;
  progress?: SourceMutation;
  mention?: NativeMentionByteAssemblyReceipt;
}>();
export const currentNativeToolSourceGuard = () => sourceGuard.getStore();
/** Read our own in-flight source effect with its actual acknowledged progress. */
export function withCurrentNativeToolSourceGuard<T>(read: () => T): T {
  const live = occurrenceScope.getStore();
  const guarded = live && activeSourceReads.get(live);
  return guarded ? guarded(read) : read();
}
export function parseNativeToolProducer(text: unknown): NativeToolProducer {
  const value = JSON.parse(typeof text === 'string' ? text : '') as unknown;
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.operation))
    throw new Error('native-operation-tool-producer-corrupt');
  const operation = value.operation;
  if (
    !['projectPath', 'sessionId', 'originalRequestId'].every(
      (key) => typeof operation[key] === 'string' && operation[key],
    ) ||
    ![
      'role',
      'conversationId',
      'requestId',
      'invocationKey',
      'toolId',
      'paramsHash',
      'manifestRevision',
    ].every((key) => typeof value[key] === 'string' && value[key]) ||
    !Array.isArray(value.lineage) ||
    !value.lineage.length ||
    value.lineage.length > 64 ||
    value.lineage.some(
      (ref) =>
        !isPlainObject(ref) ||
        !['projectPath', 'sessionId', 'originalRequestId'].every(
          (key) => typeof ref[key] === 'string' && ref[key],
        ),
    )
  )
    throw new Error('native-operation-tool-producer-corrupt');
  return value as unknown as NativeToolProducer;
}
export const nativeToolSessionId = (producer: NativeToolProducer) =>
  `native-operation-tool:${producer.conversationId}:${producer.requestId}:${producer.role}:${producer.toolId}:${producer.invocationKey}`;
export function nativeProfileAutoOperand(
  producer: NativeToolProducer,
): PiNativeAuthorProfileAutoOperand {
  const value = producer.params;
  const target = isPlainObject(value) && isPlainObject(value.target) ? value.target : undefined;
  if (
    producer.role !== 'author-profile-auto' ||
    producer.toolId !== 'author_profile_update' ||
    !isPlainObject(producer.profileAutoSource) ||
    !isPlainObject(value) ||
    value.version !== 1 ||
    typeof value.note !== 'string' ||
    !value.note.trim() ||
    value.note.length > 4000 ||
    !Number.isSafeInteger(value.atMs) ||
    Number(value.atMs) <= 0 ||
    Number(value.atMs) > 8640000000000000 ||
    !target ||
    Object.keys(target).length !== 6 ||
    ![
      'homePath',
      'profilePath',
      'registryPath',
      'realHomePath',
      'realOrisonPath',
      'realRegistryPath',
    ].every((key) => typeof target[key] === 'string' && target[key]) ||
    producer.paramsHash !== nativeSourceHash(value)
  )
    throw new Error('native-profile-auto-operand-corrupt');
  return value as unknown as PiNativeAuthorProfileAutoOperand;
}
export function assertNativeOperationToolsSettledInTx(
  tx: BetterSqliteTransactionContext,
  operations: readonly PiNativeOperationRef[],
  derivedSummaryOccurrenceKey?: string,
  allowLiveDispatchingConversationId?: string,
): void {
  if (!operations.length) return;
  const rows = tx.allSync<{
    occurrence_key: string;
    session_id: string;
    tool_id: string;
    params_hash: string;
    manifest_revision: string;
    status: string;
    authority_json: string | null;
    result_json: string | null;
    evidence_json: string | null;
  }>(
    'SELECT occurrence_key,session_id,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json FROM closure_pi_occurrences WHERE origin=? LIMIT 32769',
    'native-operation-tool',
  );
  if (rows.length > 32768) throw new Error('native-operation-tool-accounting-window-exhausted');
  for (const row of rows) {
    const authority = JSON.parse(row.authority_json ?? '') as unknown;
    if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
      throw new Error('native-operation-tool-original-authority-corrupt');
    const producer = parseNativeToolProducer(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]);
    if (
      !producer.lineage.some((ref) =>
        operations.some((operation) => nativeSourceHash(ref) === nativeSourceHash(operation)),
      )
    )
      continue;
    if (
      allowLiveDispatchingConversationId !== undefined &&
      (row.status === 'dispatching' || row.status === 'pending') &&
      producer.conversationId === allowLiveDispatchingConversationId &&
      row.tool_id === producer.toolId &&
      row.params_hash === producer.paramsHash &&
      row.manifest_revision === producer.manifestRevision &&
      typeof authority.projectPath === 'string' &&
      authority.projectPath.length > 0 &&
      [
        ...(activeDispatchingOccurrences
          .get(activeDispatchKey(producer.operation.projectPath, row.occurrence_key))
          ?.values() ?? []),
      ].includes(activeDispatchSignature(producer, authority.projectPath))
    )
      continue;
    if (derivedSummaryOccurrenceKey === row.occurrence_key && row.status === 'dispatching') {
      const live = occurrenceScope.getStore(),
        qualify = live && activeDerivedSummary.get(live);
      if (
        live &&
        qualify &&
        live.occurrenceKey === row.occurrence_key &&
        ['setting_md_update', 'save_craft_doc'].includes(producer.toolId) &&
        live.toolId === producer.toolId &&
        live.paramsHash === producer.paramsHash &&
        live.manifestRevision === producer.manifestRevision &&
        nativeSourceHash(live.operation) === nativeSourceHash(producer.operation)
      ) {
        qualify(tx);
        continue;
      }
    }
    if (isAtlasNativeProducer(producer)) {
      qualifyAtlasOperationStoredState(tx, producer, row);
      continue;
    }
    if (!['confirmed', 'failed-no-effect'].includes(row.status))
      throw new Error('native-operation-tool-effect-unknown');
    const result = JSON.parse(row.result_json ?? '') as unknown;
    if (!isPlainObject(result))
      throw new Error('native-operation-tool-original-result-unavailable');
    if (row.status === 'confirmed') {
      const evidence = JSON.parse(row.evidence_json ?? '') as unknown;
      if (producer.toolId === 'record_episode_mentions') {
        qualifyNativeMentionReceipt(producer, evidence, result);
        continue;
      }
      if (row.tool_id === 'record_arc_audit' || producer.toolId === 'record_arc_audit') {
        if (
          row.occurrence_key !== `${nativeToolSessionId(producer)}:leaf` ||
          row.session_id !== nativeToolSessionId(producer) ||
          row.tool_id !== producer.toolId ||
          row.params_hash !== producer.paramsHash ||
          row.manifest_revision !== producer.manifestRevision
        )
          throw new Error('native-arc-original-record-mismatch');
        qualifyNativeArcPublication(producer, evidence, result);
        continue;
      }
      if (
        !isPlainObject(evidence) ||
        ![
          'native-chapter-source-mutation',
          'native-chapter-source-read',
          'native-arc-audit-publication',
        ].includes(evidence.kind as string) ||
        evidence.toolId !== producer.toolId ||
        evidence.paramsHash !== producer.paramsHash ||
        evidence.manifestRevision !== producer.manifestRevision ||
        nativeSourceHash(evidence.operation) !== nativeSourceHash(producer.operation)
      )
        throw new Error('native-operation-tool-application-evidence-corrupt');
      if (evidence.kind === 'native-chapter-source-mutation')
        nativeChapterSourceMutationSchema.parse(evidence.mutation);
    }
  }
}

const projectSourceToolQueues = new Map<string, Promise<void>>();
const projectSourceToolLastTickMs = new Map<string, number>();

async function runInProjectSourceToolQueue<T>(projectPath: string, task: () => Promise<T>) {
  const key = path.resolve(projectPath);
  const previous = projectSourceToolQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => void (release = resolve));
  const next = () => gate;
  const tail = previous.then(next, next);
  projectSourceToolQueues.set(key, tail);
  await previous.catch(() => undefined);
  try {
    // Keep prepared_at_ms strictly increasing so source receipts replay in exact execution order.
    const lastMs = projectSourceToolLastTickMs.get(key) ?? 0;
    while (Date.now() <= lastMs) await new Promise((resolve) => setTimeout(resolve, 1));
    return await task();
  } finally {
    projectSourceToolLastTickMs.set(key, Date.now());
    release();
    if (projectSourceToolQueues.get(key) === tail) projectSourceToolQueues.delete(key);
  }
}

interface ExecuteNativeOperationToolInput<T> {
  adapter: BetterSqliteAdapter;
  authority: ClosurePiAuthority;
  services: PiGatewayServices;
  actor: string;
  projectPath: string;
  producer: NativeToolProducer;
  params: Json;
  validateSource?: () => void | Promise<void>;
  beforeSettle?: (occurrenceKey: string) => void;
  qualify: (tx: BetterSqliteTransactionContext) => void;
  execute: (context: PiNativeOccurrenceContext) => Promise<T>;
}

export async function executeNativeOperationTool<T>(
  input: ExecuteNativeOperationToolInput<T>,
): Promise<T> {
  const occurrenceKey = `${nativeToolSessionId(input.producer)}:leaf`;
  const dispatchKey = activeDispatchKey(input.producer.operation.projectPath, occurrenceKey);
  const runTracked = () => {
    const token = Symbol(occurrenceKey);
    const bucket = activeDispatchingOccurrences.get(dispatchKey) ?? new Map<symbol, string>();
    bucket.set(token, activeDispatchSignature(input.producer, input.projectPath));
    activeDispatchingOccurrences.set(dispatchKey, bucket);
    return executeNativeOperationToolInner(input).finally(() => {
      bucket.delete(token);
      if (!bucket.size) activeDispatchingOccurrences.delete(dispatchKey);
    });
  };
  if (
    currentNativeToolOccurrence() === undefined &&
    (NATIVE_CHAPTER_SOURCE_TOOL_IDS.includes(input.producer.toolId) ||
      NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS.includes(input.producer.toolId))
  )
    return runInProjectSourceToolQueue(input.projectPath, runTracked);
  return runTracked();
}

async function executeNativeOperationToolInner<T>(
  input: ExecuteNativeOperationToolInput<T>,
): Promise<T> {
  const producer = structuredClone(input.producer);
  const sessionId = nativeToolSessionId(producer);
  const occurrenceKey = `${sessionId}:leaf`;
  const marker = JSON.stringify(producer);
  const profile =
    producer.role === 'author-profile-auto' ? nativeProfileAutoOperand(producer) : undefined;
  const leaf: BeginLeafOccurrenceInput = {
    occurrenceKey,
    toolId: producer.toolId,
    origin: profile ? NATIVE_PROFILE_AUTO_ORIGIN : 'native-operation-tool',
    sessionId,
    params: input.params,
    manifestRevision: producer.manifestRevision,
  };
  await input.validateSource?.();
  await input.authority.registerToolManifestQueued(
    { toolId: producer.toolId, revision: producer.manifestRevision },
    input.qualify,
  );
  await input.authority.issueTurnAuthorityQueued(
    {
      scope: 'session',
      scopeId: sessionId,
      actor: input.actor,
      projectPath: input.projectPath,
      permissions: [`tool:${producer.toolId}`],
      revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: marker },
    },
    (tx) => {
      input.qualify(tx);
      const existing = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
        "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        sessionId,
      );
      if (existing !== undefined) {
        const revisions = JSON.parse(existing.revisions_json) as Record<string, string>;
        if (
          existing.actor !== input.actor ||
          existing.project_path !== input.projectPath ||
          revisions[NATIVE_TOOL_PRODUCER_REVISION] !== marker
        )
          throw new Error('native-operation-tool-original-authority-conflict');
        return false;
      }
      if (
        tx.getSync('SELECT 1 FROM closure_pi_occurrences WHERE occurrence_key=?', occurrenceKey) !==
        undefined
      )
        throw new Error('native-operation-tool-original-authority-unavailable');
      return true;
    },
  );
  const begin = await input.services.beginLeafOccurrenceQueued(leaf, input.qualify);
  if (begin.status === 'reused') {
    if (isAtlasNativeProducer(producer))
      await input.adapter.transactionSyncQueued((tx) =>
        qualifyAtlasStoredOccurrenceInTx(tx, producer, occurrenceKey),
      );
    if (begin.result === undefined)
      throw new Error('native-operation-tool-original-result-unavailable');
    return begin.result as T;
  }
  await input.services.markLeafDispatchingQueued(leaf, input.qualify);
  let active = true;
  let uncertain = false;
  let progress: SourceMutation | undefined;
  const transitions: SourceMutation['targets'] = [];
  let mention: NativeMentionByteAssemblyReceipt | undefined;
  let validateMention: (() => void) | undefined;
  const receiptBase = {
    version: 1 as const,
    operation: producer.operation,
    occurrenceKey,
    toolId: producer.toolId,
    paramsHash: producer.paramsHash,
    manifestRevision: producer.manifestRevision,
  };
  const mutationReceipt = (mutation: SourceMutation) => ({
    kind: 'native-chapter-source-mutation',
    ...receiptBase,
    mutation,
  });
  const partialResult = () => ({
    metadata: {
      nativeChapterSourceMutation: progress,
      nativeChapterPartialTransitions: transitions,
      nativeLeafDisposition: { status: 'unknown' },
    },
  });
  const context: NativeToolOccurrenceContext = Object.freeze({
    ...producer,
    occurrenceKey,
    ...(profile ? { authorProfileAuto: structuredClone(profile) } : {}),
    assertCurrent: async () => {
      if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
      await sourceGuard.run(
        { operation: producer.operation, occurrenceKey, progress, mention },
        async () => {
          await input.validateSource?.();
        },
      );
      await input.adapter.transactionSyncQueued(input.qualify);
    },
    markEffectStarted: () => {
      if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
      uncertain = true;
    },
    recordMentionByteAssembly: async (
      value: {
        projectId: string;
        episodeId: string;
        basisJson: string;
        rowsSha256: string;
        signalsSha256: string;
      },
      validate: () => void,
    ) => {
      if (
        !active ||
        !uncertain ||
        mention ||
        producer.toolId !== 'record_episode_mentions' ||
        producer.role !== 'chain-mutation' ||
        value.basisJson.length > 128 * 1024 ||
        !isPlainObject(producer.params) ||
        producer.params.episodeId !== value.episodeId
      )
        throw new Error('native-mention-writer-context-invalid');
      const basis: unknown = JSON.parse(value.basisJson);
      if (
        !isPlainObject(basis) ||
        !isPlainObject(basis.native) ||
        basis.version !== 1 ||
        basis.recipe !== 'mention.coarse-accepted-bytes.v1' ||
        basis.episodeId !== value.episodeId ||
        basis.rowsSha256 !== value.rowsSha256 ||
        basis.signalsSha256 !== value.signalsSha256 ||
        basis.native.occurrenceKey !== occurrenceKey ||
        basis.native.paramsHash !== producer.paramsHash ||
        basis.native.manifestRevision !== producer.manifestRevision ||
        nativeSourceHash(basis.native.operation) !== nativeSourceHash(producer.operation)
      )
        throw new Error('native-mention-original-basis-mismatch');
      const original = nativeMentionByteAssemblyReceiptSchema.parse({
        kind: 'native-mention-byte-assembly',
        ...receiptBase,
        projectId: value.projectId,
        episodeId: value.episodeId,
        generation: basis.generation,
        recipe: basis.recipe,
        basisSha256: createHash('sha256').update(value.basisJson, 'utf8').digest('hex'),
        rowsSha256: value.rowsSha256,
        signalsSha256: value.signalsSha256,
      });
      validate();
      mention = Object.freeze({ ...original, operation: Object.freeze({ ...original.operation }) });
      validateMention = validate;
      await input.services.recordLeafProgressQueued({
        occurrenceKey,
        paramsHash: producer.paramsHash,
        manifestRevision: producer.manifestRevision,
        evidence: nativeSourceJson(original),
        result: {
          metadata: {
            nativeMentionByteAssembly: nativeSourceJson(original),
            nativeLeafDisposition: { status: 'unknown' },
          },
        },
      });
      uncertain = false;
      return structuredClone(mention);
    },
    recordSourceMutation: async (value: unknown) => {
      if (!active || !uncertain) throw new Error('native-operation-tool-progress-without-effect');
      const mutation = nativeChapterSourceMutationSchema.parse(value);
      const accumulated = structuredClone(progress?.targets ?? []);
      const identity = nativeChapterSourceTargetIdentity;
      for (const target of mutation.targets) {
        const previous = accumulated.find((candidate) => identity(candidate) === identity(target));
        if (previous === undefined) accumulated.push(target);
        else {
          if (nativeSourceHash(previous.after) !== nativeSourceHash(target.before))
            throw new Error('native-operation-tool-progress-source-drift');
          Object.assign(previous, { after: target.after });
        }
      }
      const next = nativeChapterSourceMutationSchema.parse({ version: 1, targets: accumulated });
      if (transitions.length + mutation.targets.length > 4096)
        throw new Error('native-operation-tool-progress-window-exhausted');
      const nextTransitions = [...transitions, ...mutation.targets];
      await input.services.recordLeafProgressQueued({
        occurrenceKey,
        paramsHash: producer.paramsHash,
        manifestRevision: producer.manifestRevision,
        evidence: nativeSourceJson(mutationReceipt(next)),
        result: {
          metadata: {
            nativeChapterSourceMutation: next,
            nativeChapterPartialTransitions: nextTransitions,
            nativeLeafDisposition: { status: 'unknown' },
          },
        } as Json,
      });
      transitions.push(...mutation.targets);
      progress = next;
      uncertain = false;
    },
  });
  activeDerivedSummary.set(context, (tx) => {
    if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
    sourceGuard.run({ operation: producer.operation, occurrenceKey, progress, mention }, () =>
      input.qualify(tx),
    );
  });
  activeSourceReads.set(context, (read) => {
    if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
    return sourceGuard.run(
      { operation: producer.operation, occurrenceKey, progress, mention },
      read,
    );
  });
  let result: T;
  try {
    result = await occurrenceScope.run(context, () => input.execute(context));
  } catch (error) {
    active = false;
    if (isAtlasNativeProducer(producer)) {
      await settleAtlasOperationErrorFromActualState(input, producer, occurrenceKey, error);
      throw error;
    }
    const status =
      !uncertain && progress === undefined && mention === undefined
        ? 'failed-no-effect'
        : 'unknown';
    const failure = partialResult();
    failure.metadata.nativeLeafDisposition.status = status;
    try {
      await input.services.settleLeafOccurrenceQueued(occurrenceKey, {
        status,
        ...(mention
          ? { evidence: nativeSourceJson(mention) }
          : progress === undefined
            ? {}
            : { evidence: nativeSourceJson(mutationReceipt(progress)) }),
        result: nativeSourceJson({
          ...failure,
          ...(mention ? { originalMentionReceipt: mention } : {}),
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } catch (saveError) {
      throw new AggregateError(
        [error, saveError],
        'native-operation-tool-effect-and-save-unknown',
        { cause: saveError },
      );
    }
    throw error;
  }
  active = false;
  if (isAtlasNativeProducer(producer)) {
    const actual = await input.adapter.transactionSyncQueued((tx) => ({
      ...classifyAtlasOperationResultInTx(tx, producer, occurrenceKey, result),
      claim: readAtlasClaim(readAtlasOuterRow(tx, occurrenceKey)!),
    }));
    await input.services.settleLeafOccurrenceQueued(occurrenceKey, {
      status: actual.status,
      result: nativeSourceJson(result),
      evidence: actual.evidence,
      claim: nativeSourceJson({
        ...actual.claim,
        responseDigest: actual.responseDigest,
        executionDigest: actual.executionDigest,
      }),
    });
    return result;
  }
  const { metadata, disposition } = extractMetadataAndDisposition(result);
  let status: 'confirmed' | 'failed-no-effect' | 'unknown' = 'unknown';
  let evidence: Json | undefined;
  try {
    const noEffectErrorReturn =
      disposition === undefined &&
      profile === undefined &&
      !uncertain &&
      progress === undefined &&
      mention === undefined &&
      isPlainObject(result) &&
      (result.isError === true ||
        (typeof result.output === 'string' && result.output.startsWith('Error:')) ||
        (metadata?.applied === false && metadata?.reason === 'no_change'));
    if (
      (disposition?.status === 'failed-no-effect' || noEffectErrorReturn) &&
      !uncertain &&
      (progress === undefined ||
        progress.targets.every(
          (target) => nativeSourceHash(target.before) === nativeSourceHash(target.after),
        ))
    )
      status = 'failed-no-effect';
    if (disposition?.status === 'confirmed' && (profile !== undefined || !uncertain)) {
      let receipt: unknown;
      if (profile !== undefined) {
        const saved = metadata?.profileReceipt;
        if (
          !isPlainObject(saved) ||
          saved.writer !== 'appendAuthorProfileNote' ||
          saved.filePath !== profile.target.profilePath ||
          saved.acceptedAtMs !== profile.atMs ||
          nativeSourceHash(saved.target) !== nativeSourceHash(profile.target) ||
          saved.noteHash !== createHash('sha256').update(profile.note).digest('hex') ||
          typeof saved.postFileHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(saved.postFileHash) ||
          metadata?.ok !== true ||
          metadata.applied !== true ||
          !uncertain
        )
          throw new Error('native-profile-auto-append-evidence-invalid');
        qualifyNativeProfileAppendSource(profile, saved);
        receipt = {
          kind: 'native-author-profile-append',
          ...receiptBase,
          append: saved,
        };
      } else if (producer.toolId === 'record_arc_audit') {
        receipt = qualifyNativeArcPublication(producer, disposition.evidence, result);
      } else if (producer.toolId === 'record_episode_mentions') {
        if (!mention || !validateMention)
          throw new Error('native-mention-original-writer-proof-missing');
        receipt = qualifyNativeMentionReceipt(producer, mention, result);
        await sourceGuard.run(
          { operation: producer.operation, occurrenceKey, mention },
          async () => {
            await input.validateSource?.();
          },
        );
      } else if (producer.toolId === 'chapter_read') {
        const read = metadata?.nativeChapterSourceRead;
        if (!nativeChapterSourceReadSchema.safeParse(read).success)
          throw new Error('native-operation-tool-read-evidence-invalid');
        const output = isPlainObject(result) ? result.output : undefined;
        if (output === undefined) throw new Error('native-operation-tool-read-output-unavailable');
        const delivered = typeof output === 'string' ? output : JSON.stringify(output);
        receipt = {
          kind: 'native-chapter-source-read',
          ...receiptBase,
          read,
          delivered: {
            sha256: createHash('sha256').update(delivered).digest('hex'),
            bytes: Buffer.byteLength(delivered, 'utf8'),
          },
        };
        if (
          !isPlainObject(disposition.evidence) ||
          disposition.evidence.kind !== 'native-chapter-source-read' ||
          nativeSourceHash(disposition.evidence.read) !== nativeSourceHash(read)
        )
          throw new Error('native-operation-tool-read-evidence-mismatch');
      } else {
        const mutation = nativeChapterSourceMutationSchema.parse(
          metadata?.nativeChapterSourceMutation,
        );
        if (progress !== undefined && nativeSourceHash(progress) !== nativeSourceHash(mutation))
          throw new Error('native-operation-tool-progress-final-mismatch');
        receipt = mutationReceipt(mutation);
        if (
          !isPlainObject(disposition.evidence) ||
          nativeSourceHash(nativeSourceJson(disposition.evidence)) !== nativeSourceHash(receipt)
        )
          throw new Error('native-operation-tool-application-evidence-mismatch');
      }
      evidence = receipt as Json;
      status = 'confirmed';
    }
    if (status === 'confirmed') input.beforeSettle?.(occurrenceKey);
    const settlement = {
      status,
      result: nativeSourceJson(result),
      ...(evidence === undefined && mention === undefined && progress === undefined
        ? {}
        : {
            evidence:
              evidence ??
              (mention ? nativeSourceJson(mention) : nativeSourceJson(mutationReceipt(progress!))),
          }),
      claim: nativeSourceJson({
        nativeParams: input.params,
        nativePartialTransitions: transitions,
        actualClaim: disposition?.claim,
      }),
    };
    if (producer.toolId === 'record_episode_mentions' && status === 'confirmed')
      await input.adapter.transactionSyncQueued((tx) => {
        input.qualify(tx);
        validateMention!();
        input.services.settleLeafOccurrence(occurrenceKey, settlement, tx);
      });
    else await input.services.settleLeafOccurrenceQueued(occurrenceKey, settlement);
  } catch (error) {
    try {
      await input.services.settleLeafOccurrenceQueued(occurrenceKey, {
        status: 'unknown',
        ...(mention
          ? { evidence: nativeSourceJson(mention) }
          : profile !== undefined && evidence !== undefined
            ? { evidence }
            : progress === undefined
              ? {}
              : { evidence: nativeSourceJson(mutationReceipt(progress)) }),
        result: nativeSourceJson(result),
        claim: nativeSourceJson({
          nativeParams: input.params,
          nativePartialTransitions: transitions,
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } catch (saveError) {
      throw new AggregateError(
        [error, saveError],
        'native-operation-tool-post-effect-save-unknown',
        { cause: saveError },
      );
    }
    throw error;
  }
  return result;
}

/** Session identifiers are literal operands, never regular-expression syntax. */
export function isNativeMentionInvocation(executionKey: string, invocationKey: string): boolean {
  const prefix = `chain:${executionKey}:node:mention-ledger-node:`;
  return (
    invocationKey.startsWith(prefix) &&
    /^revision:[1-9][0-9]*:tool:[1-9][0-9]*:record_episode_mentions$/.test(
      invocationKey.slice(prefix.length),
    )
  );
}

/** Original host manifest validator, shared unchanged with detached readers. */
export function captureNativeToolManifest(
  specs: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(specs)) throw new Error('tool-refresh-manifest-invalid');
  const names = new Set<string>();
  for (const spec of specs) {
    if (
      spec === null ||
      typeof spec !== 'object' ||
      typeof spec.id !== 'string' ||
      spec.id.length === 0 ||
      typeof spec.description !== 'string' ||
      spec.parametersJson === null ||
      typeof spec.parametersJson !== 'object' ||
      Array.isArray(spec.parametersJson) ||
      (spec.manifestRevision !== undefined && typeof spec.manifestRevision !== 'string')
    ) {
      throw new Error('tool-refresh-manifest-invalid');
    }
    if (names.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    names.add(spec.id);
  }
  return JSON.parse(JSON.stringify(specs)) as PiNativeToolSpec[];
}
