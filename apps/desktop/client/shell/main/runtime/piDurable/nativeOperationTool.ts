import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { captureNativeToolManifest, isNativeMentionInvocation } from './nativeOperationManifest';
export { captureNativeToolManifest, isNativeMentionInvocation };
import type {
  Json,
  NativeMentionByteAssemblyReceipt,
  PiNativeAuthorProfileAutoOperand,
  PiNativeLiveToolOccurrence,
  PiNativeOccurrenceContext,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
  nativeChapterSourceMutationSchema,
  nativeChapterSourceTargetIdentity,
  nativeChapterSourceReadSchema,
} from '../nativeChapterSourceReceipt';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
export { nativeSourceHash, nativeSourceJson };
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';
import {
  isChapterReadEvidenceDisposition,
  isFailedNoEffectOperationSettlement,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterReadHelpers';
import {
  findActiveDerivedSummaryOccurrenceKey,
  isActiveDispatchingOccurrence,
  qualifyActiveDerivedSummaryInTx,
  registerActiveDerivedSummaryForProducer,
  runInProjectSourceToolQueue,
  trackActiveDispatchingOccurrence,
} from '@closure/pi-runtime-host/runtime/piDurable/derivedSummaryRegistry';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { qualifyNativeProfileAppendSource } from './nativeProfileSourceReceipt';
import type {
  BetterSqliteAdapter,
  BetterSqliteTransactionContext,
} from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import type {
  PiGatewayServices,
  BeginLeafOccurrenceInput,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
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
} from './atlasHostProxy';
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
import {
  NATIVE_PROFILE_AUTO_ORIGIN,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeProfileAutoOperand,
  nativeToolSessionId,
  parseNativeToolProducer,
  type NativeToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';
export * from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';
type SourceMutation = ReturnType<typeof nativeChapterSourceMutationSchema.parse>;
const targetId = nativeChapterSourceTargetIdentity;
const cmpTarget = (a: SourceMutation['targets'][number], b: SourceMutation['targets'][number]) =>
  targetId(a) < targetId(b) ? -1 : targetId(a) > targetId(b) ? 1 : 0;
const mutationSetHash = (m: SourceMutation) =>
  nativeSourceHash({ version: m.version, targets: [...m.targets].sort(cmpTarget) });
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
export const currentNativeToolOccurrence = () => occurrenceScope.getStore();
export const runOutsideNativeOccurrence = <T>(fn: () => T): T =>
  occurrenceScope.run(undefined as never, fn);
export const resolveActiveDerivedSummaryOccurrenceKey = (input: {
  projectPath: string;
  operation: PiNativeOperationRef;
  toolOccurrence?: PiNativeLiveToolOccurrence;
}) =>
  findActiveDerivedSummaryOccurrenceKey({
    ...input,
    hash: nativeSourceHash,
    liveOccurrence: occurrenceScope.getStore(),
  });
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
      (row.status === 'prepared' || row.status === 'dispatching' || row.status === 'pending') &&
      producer.conversationId === allowLiveDispatchingConversationId &&
      row.tool_id === producer.toolId &&
      row.params_hash === producer.paramsHash &&
      row.manifest_revision === producer.manifestRevision &&
      typeof authority.projectPath === 'string' &&
      authority.projectPath.length > 0 &&
      isActiveDispatchingOccurrence(
        producer,
        authority.projectPath,
        row.occurrence_key,
        nativeSourceHash,
      )
    )
      continue;
    if (derivedSummaryOccurrenceKey === row.occurrence_key && row.status === 'dispatching') {
      const live = occurrenceScope.getStore();
      if (
        qualifyActiveDerivedSummaryInTx({
          tx,
          row,
          producer,
          authorityProjectPath: authority.projectPath,
          live,
          liveQualify: live && activeDerivedSummary.get(live),
          hash: nativeSourceHash,
        })
      )
        continue;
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
        // Legacy retired tool: tolerate historical archived occurrence rows read-only.
        if (
          !isPlainObject(evidence) ||
          evidence.kind !== 'native-arc-audit-publication' ||
          evidence.toolId !== 'record_arc_audit'
        )
          throw new Error('native-arc-original-record-mismatch');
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
  const runTracked = () =>
    trackActiveDispatchingOccurrence(
      input.producer,
      input.projectPath,
      occurrenceKey,
      nativeSourceHash,
      () => executeNativeOperationToolInner(input),
    );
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
  const occurrenceBase = {
    operation: producer.operation,
    occurrenceKey,
    toolId: producer.toolId,
    paramsHash: producer.paramsHash,
    manifestRevision: producer.manifestRevision,
  };
  const receiptBase = { version: 1 as const, ...occurrenceBase };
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
      for (const target of mutation.targets) {
        const previous = accumulated.find((candidate) => targetId(candidate) === targetId(target));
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
  const qualifyDerivedSummary = (tx: BetterSqliteTransactionContext) => {
    if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
    sourceGuard.run({ operation: producer.operation, occurrenceKey, progress, mention }, () =>
      input.qualify(tx),
    );
  };
  activeDerivedSummary.set(context, qualifyDerivedSummary);
  const unregisterDerivedSummary = registerActiveDerivedSummaryForProducer({
    occurrenceKey,
    producer,
    authorityProjectPath: input.projectPath,
    hash: nativeSourceHash,
    isActiveAndCertain: () => active && !uncertain,
    qualify: qualifyDerivedSummary,
  });
  activeSourceReads.set(context, (read) => {
    if (!active || uncertain) throw new Error('native-operation-tool-effect-unproved');
    return sourceGuard.run(
      { operation: producer.operation, occurrenceKey, progress, mention },
      read,
    );
  });
  const fallbackEvidence = (): Json | undefined =>
    mention
      ? nativeSourceJson(mention)
      : progress !== undefined
        ? nativeSourceJson(mutationReceipt(progress))
        : undefined;
  let result: T;
  try {
    try {
      result = await occurrenceScope.run(context, () => input.execute(context));
    } finally {
      active = false;
      unregisterDerivedSummary?.();
    }
  } catch (error) {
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
    const ev = fallbackEvidence();
    try {
      await input.services.settleLeafOccurrenceQueued(occurrenceKey, {
        status,
        ...(ev !== undefined ? { evidence: ev } : {}),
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
    const failedNoEffect = isFailedNoEffectOperationSettlement({
      toolId: producer.toolId,
      disposition,
      profile,
      uncertain,
      progress,
      mention,
      result,
      metadata,
      hashFn: nativeSourceHash,
      expectedNoEffectAdapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      expectedNoEffect: { kind: 'native-tool-no-effect', ...occurrenceBase },
    });
    if (failedNoEffect) status = 'failed-no-effect';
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
      } else if (isChapterReadEvidenceDisposition(producer.toolId, disposition)) {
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
        if (progress !== undefined && mutationSetHash(progress) !== mutationSetHash(mutation))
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
    const settlementEvidence = evidence ?? fallbackEvidence();
    const settlement = {
      status,
      result: nativeSourceJson(result),
      ...(settlementEvidence !== undefined ? { evidence: settlementEvidence } : {}),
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
    const catchEvidence =
      profile !== undefined && evidence !== undefined ? evidence : fallbackEvidence();
    try {
      await input.services.settleLeafOccurrenceQueued(occurrenceKey, {
        status: 'unknown',
        ...(catchEvidence !== undefined ? { evidence: catchEvidence } : {}),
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
