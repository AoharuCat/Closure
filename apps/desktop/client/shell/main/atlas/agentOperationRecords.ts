import { AtlasRepositoryError } from '@closure/creative-domains/atlas/repository';
import { z } from 'zod';
import { atlasSyncApplyProofSchema } from '@closure/pi-runtime-host/runtime/piDurable/nativeAtlasSyncProof';
import {
  isId,
  isRecord,
  jsonDiagnostics,
  stableStringify,
  MAX_ATLAS_BYTES,
  GEOGRAPHY_GENERATOR_VERSION,
  type RepositoryDelivery,
} from '@closure/shared-contracts/atlas';
import type {
  PiNativeToolExecutionResult,
  PiNativeLiveToolOccurrence,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { nativeConsumedFileStateSchema } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  nativeToolSessionId,
  parseNativeToolProducer,
  type NativeToolProducer,
} from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { atlasAgentProofSchema } from './agentActions';
import {
  atlasGenerationInputSchema,
  atlasGenerationRequestSchema,
  atlasGenerationCandidateSchema,
} from './generation';
import { atlasManagedImagePayloadSchema } from '@closure/creative-domains/atlas/managedImageAdoption';
import { atlasArchivePayloadSchema } from './archiveAdoption';
import {
  atlasLocationLifecycleRequestSchema,
  atlasLocationCardPlanSchema,
} from './locationLifecycle';
import { sourceRefSchema } from '@closure/shared-contracts/contracts/source-lifecycle';
import {
  atlasAgentOperationProofSchema,
  atlasAgentGenerationInputSchema,
  validateAtlasAgentOperationAction,
  type AtlasOuterIdentity,
  type AtlasInnerIdentity,
  requireAtlasOperation,
  readCurrentAtlasOperationGate,
  readAtlasStepInTx,
} from './agentOperationProof';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import type { AtlasNativeRequest, AtlasNativeDelivery } from './nativeActions';
import type { AtlasNativeGenerationDelivery } from './generation';
import type { ToolExecuteResponse } from '../ipc/toolHandlers/types';
import { effectApplied } from '../ipc/toolHandlers/effectEvidence';
function requireAtlas(value: unknown, reason: string): asserts value {
  if (!value) throw new AtlasRepositoryError(reason, `atlas-native:${reason}`);
}
export const ATLAS_ACTION_KIND = 'closure.atlas-action';
export const TOOL = 'atlas_author_command',
  MANIFEST = 'closure.atlas-author-command/1';
const identityOf = (request: AtlasNativeRequest) =>
  request.kind === 'edit' ? request.command : request.identity;
export const key = z.string().min(1).max(256),
  sha = z.string().regex(/^[a-f0-9]{64}$/);
export const preimageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('absent'), revision: z.literal(0) }).strict(),
  z
    .object({
      kind: z.literal('present'),
      sha256: sha,
      bytes: z.number().int().nonnegative(),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
]);
export const nativeRequestSchema: z.ZodType<AtlasNativeRequest> = z.custom<AtlasNativeRequest>(
  (value) => {
    if (jsonDiagnostics(value).length || !value || typeof value !== 'object') return false;
    const r = value as AtlasNativeRequest,
      identity =
        r.kind === 'edit'
          ? r.command
          : r.kind === 'undo' || r.kind === 'redo'
            ? r.identity
            : undefined;
    return (
      !!identity &&
      isId(identity.operationId) &&
      isId(identity.projectId) &&
      Number.isSafeInteger(identity.baseRevision) &&
      identity.baseRevision >= 0 &&
      ['author', 'ai', 'import'].includes(identity.actor?.kind) &&
      isId(identity.actor.id) &&
      (r.kind === 'edit' || isId(r.targetOperationId)) &&
      Buffer.byteLength(stableStringify(value)) <= MAX_ATLAS_BYTES
    );
  },
);
export const requestSchema = nativeRequestSchema.refine(
  (value) =>
    identityOf(value).actor.kind === 'author' && stableStringify(value).length <= 1024 * 1024,
);
const locationMapRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('bind'),
      objectId: key,
      locationId: key,
      bindingId: key,
      relationKind: key,
    })
    .strict(),
  z.object({ kind: z.literal('merge'), oldId: key, survivorId: key }).strict(),
  z.object({ kind: z.literal('requalify'), locationId: key }).strict(),
]);
export const actionSchema = z
  .object({
    version: z.literal(1),
    packet: z
      .object({
        purpose: z.literal('atlas'),
        projectPath: z.string().min(1),
        registryId: key,
        workId: key,
        operationId: key,
        source: nativeConsumedFileStateSchema,
        budget: z.null(),
      })
      .strict(),
    event: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('read'), atlas: preimageSchema }).strict(),
      z
        .object({
          kind: z.literal('command'),
          request: nativeRequestSchema,
          atlas: preimageSchema,
          nextSha256: sha,
          plannedReceipt: z.unknown(),
          generationCandidateId: key.optional(),
          effectProtocol: z
            .enum([
              'native-atlas-attempt/1',
              'native-atlas-managed-image/1',
              'native-atlas-archive/1',
            ])
            .optional(),
          agent: z.lazy(() => atlasAgentProofSchema).optional(),
          agentOperation: z.lazy(() => atlasAgentOperationProofSchema).optional(),
          historySha256: sha.optional(),
          managedImage: atlasManagedImagePayloadSchema.optional(),
          archive: atlasArchivePayloadSchema.optional(),
          sync: atlasSyncApplyProofSchema.optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('generation'),
          input: z.union([
            atlasGenerationInputSchema,
            z.lazy(() => atlasAgentGenerationInputSchema),
          ]),
          request: atlasGenerationRequestSchema,
          atlas: preimageSchema,
          agentOperation: z.lazy(() => atlasAgentOperationProofSchema).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal('location-lifecycle'),
          request: atlasLocationLifecycleRequestSchema,
          correlationId: key,
          cardRootEntryId: z.number().int().positive().nullable(),
          card: atlasLocationCardPlanSchema.nullable(),
          continuationRef: sourceRefSchema.nullable(),
          mapRequest: locationMapRequestSchema.nullable(),
          atlas: preimageSchema,
          atlasRaw: z.string().max(MAX_ATLAS_BYTES).nullable(),
          effectProtocol: z.literal('native-atlas-location/1'),
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((action, ctx) => {
    const event = action.event;
    if (event.kind === 'command' && event.archive !== undefined) {
      const identity = identityOf(event.request);
      if (
        event.sync !== undefined ||
        event.agentOperation !== undefined ||
        event.managedImage ||
        event.agent ||
        event.generationCandidateId ||
        event.effectProtocol !== 'native-atlas-archive/1' ||
        event.request.kind !== 'edit' ||
        identity.actor.kind !== 'import' ||
        identity.operationId !== event.archive.request.operationId
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Archive adoption requires its exclusive Main producer.',
        });
      return;
    }
    if (event.kind === 'command' && event.effectProtocol === 'native-atlas-archive/1')
      ctx.addIssue({ code: 'custom', message: 'Archive payload required.' });
    if (event.kind === 'command' && event.sync !== undefined) {
      const identity = identityOf(event.request);
      if (
        event.agentOperation ||
        event.agent ||
        event.generationCandidateId ||
        event.managedImage ||
        event.archive ||
        event.effectProtocol !== 'native-atlas-attempt/1' ||
        event.request.kind !== 'edit' ||
        identity.actor.kind !== 'ai' ||
        nativeSourceHash(event.request.command) !== event.sync.commandSha256
      )
        ctx.addIssue({
          code: 'custom',
          message: 'Native synchronization must retain its exclusive exact reviewed AI command.',
        });
      return;
    }
    if (
      (event.kind === 'command' || event.kind === 'generation') &&
      event.agentOperation !== undefined
    ) {
      validateAtlasAgentOperationAction(action, ctx);
      return;
    }
    if (event.kind === 'generation' && event.agentOperation === undefined) {
      if (!atlasGenerationInputSchema.safeParse(event.input).success)
        ctx.addIssue({
          code: 'custom',
          message: 'Native author generation requires its existing exact manual input.',
        });
      return;
    }
    if (event.kind !== 'command') return;
    const identity = identityOf(event.request);
    if (
      event.managedImage
        ? event.agent !== undefined ||
          event.generationCandidateId !== undefined ||
          event.effectProtocol !== 'native-atlas-managed-image/1' ||
          event.request.kind !== 'edit' ||
          identity.actor.kind !== 'author' ||
          identity.operationId !== event.managedImage.request.operationId
        : event.effectProtocol === 'native-atlas-managed-image/1'
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Managed image requires its exclusive native author command lane.',
      });
    }
    if (
      event.agent
        ? event.request.kind !== 'edit' ||
          identity.actor.kind !== 'ai' ||
          event.generationCandidateId !== undefined ||
          nativeSourceHash(event.request.command) !== event.agent.commandHash
        : identity.actor.kind !== 'author'
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Native command lane does not match its actual producer.',
      });
  });
export type Action = z.infer<typeof actionSchema>;
export const authorAuthoritySchema = z
  .object({
    actor: z.string(),
    projectPath: z.string(),
    role: z.literal('atlas'),
    permissions: z.array(z.string()),
    revisions: z.record(z.string(), z.string()),
  })
  .passthrough();
export type Original = {
  action: Action;
  conversationId: string;
  entryId: number;
  authority: z.infer<typeof authorAuthoritySchema>;
};
export interface AtlasRecordIdentity {
  actor: string;
  projectPath: string;
  projectId: string;
  workId: string;
}
const sha256 = sha;
export const atlasAssociationSchema = z
  .object({
    kind: z.literal('native-atlas-operation-link'),
    version: z.literal(1),
    outer: z
      .object({ outerOccurrenceKey: key, producerHash: sha256, acceptedInputHash: sha256 })
      .strict(),
    inner: z
      .object({
        conversationId: key,
        actionEntryId: z.number().int().positive(),
        innerOccurrenceKey: key,
      })
      .strict(),
    actionHash: sha256,
    parentProofHash: sha256,
    targetHash: sha256,
  })
  .strict();
export type AtlasAssociation = z.infer<typeof atlasAssociationSchema>;
export const atlasProgressSchema = z
  .object({
    kind: z.literal('native-atlas-operation-progress'),
    version: z.literal(1),
    link: atlasAssociationSchema,
    phase: z.enum(['associated', 'computation-started', 'application-attempt']),
  })
  .strict();
export const atlasTerminalSchema = z
  .object({
    kind: z.literal('native-atlas-operation-terminal'),
    version: z.literal(1),
    link: atlasAssociationSchema,
    innerStatus: z.enum(['confirmed', 'failed-no-effect', 'unknown']),
    innerResultHash: sha256,
    innerEvidenceHash: sha256,
    responseDigest: sha256,
    executionDigest: sha256,
  })
  .strict();
const noEffectSchema = z
  .object({
    kind: z.literal('native-atlas-no-effect'),
    version: z.literal(1),
    actionHash: sha256,
    occurrenceKey: key,
    resultHash: sha256,
    basis: z.enum([
      'live-writer-not-attempted',
      'never-dispatched',
      'no-attempt-marker',
      'recorded-no-attempt',
    ]),
  })
  .strict();
export interface AtlasOccurrenceRow {
  occurrence_key: string;
  status: string;
  params_hash: string;
  manifest_revision: string;
  authority_json: string;
  result_json: string | null;
  evidence_json: string | null;
  claim_json: string | null;
}
export function atlasInnerLeaf(original: Original) {
  const sessionId = `atlas:${original.conversationId}:${original.action.packet.operationId}`;
  return { occurrenceKey: `${sessionId}:leaf`, sessionId };
}
export function readAtlasOriginalRecord(
  tx: BetterSqliteTransactionContext,
  identity: AtlasRecordIdentity,
  entryId: number,
): Original {
  const { actor, projectPath, projectId, workId } = identity;
  const row = tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', entryId);
  requireAtlas(row, 'original-entry-unavailable');
  const entry = z
    .object({
      id: z.number().int().positive(),
      conversationId: z.number().int().positive(),
      kind: z.literal(ATLAS_ACTION_KIND),
      data: actionSchema,
    })
    .passthrough()
    .parse(JSON.parse(row.record));
  requireAtlas(entry.id === entryId, 'original-entry-mismatch');
  const conversationId = String(entry.conversationId),
    requestId = entry.data.packet.operationId;
  const submission = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    entry.conversationId,
    requestId,
  );
  const saved = z
    .object({
      type: z.literal('write'),
      status: z.literal('done'),
      conversationId: z.number(),
      requestId: z.string(),
      entry: z.number(),
    })
    .passthrough()
    .parse(JSON.parse(submission?.record ?? 'null'));
  requireAtlas(
    saved.conversationId === entry.conversationId &&
      saved.entry === entry.id &&
      saved.requestId === requestId,
    'original-submission-mismatch',
  );
  const bound = tx.getSync<{ binding_json: string; payload_hash: string; created_at_ms: number }>(
    'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    conversationId,
    requestId,
  );
  requireAtlas(bound, 'original-binding-unavailable');
  const binding = z
    .object({
      conversationId: z.string(),
      requestId: z.string(),
      payloadHash: sha,
      createdAtMs: z.number(),
      authority: authorAuthoritySchema,
    })
    .passthrough()
    .parse(JSON.parse(bound.binding_json));
  const payloadHash = nativeSourceHash({
    type: 'write',
    requestId,
    entry: { kind: ATLAS_ACTION_KIND, data: entry.data },
  });
  requireAtlas(
    binding.conversationId === conversationId &&
      binding.requestId === requestId &&
      bound.payload_hash === payloadHash &&
      binding.payloadHash === payloadHash &&
      binding.createdAtMs === bound.created_at_ms &&
      binding.authority.actor === actor &&
      binding.authority.projectPath === projectPath &&
      nativeSourceHash(binding.authority.permissions) === nativeSourceHash(['discussion']) &&
      binding.authority.revisions[ATLAS_ACTION_KIND] === nativeSourceHash(entry.data) &&
      !('runBudget' in binding),
    'original-binding-mismatch',
  );
  const original = { action: entry.data, conversationId, entryId, authority: binding.authority };
  const packet = original.action.packet;
  requireAtlas(
    packet.projectPath === projectPath &&
      packet.registryId === projectId &&
      packet.workId === workId,
    'original-project-mismatch',
  );
  return original;
}
export function readAtlasBoundOccurrence(
  tx: BetterSqliteTransactionContext,
  original: Original,
  identity: AtlasRecordIdentity,
) {
  const leaf = atlasInnerLeaf(original);
  const row = tx.getSync<AtlasOccurrenceRow>(
    'SELECT occurrence_key,status,params_hash,manifest_revision,authority_json,result_json,evidence_json,claim_json FROM closure_pi_occurrences WHERE occurrence_key=?',
    leaf.occurrenceKey,
  );
  if (!row) return undefined;
  requireAtlasOperation(
    row.occurrence_key === leaf.occurrenceKey &&
      row.params_hash === nativeSourceHash(original.action) &&
      row.manifest_revision === MANIFEST,
    'receipt-operand-mismatch',
  );
  const authority = authorAuthoritySchema.parse(JSON.parse(row.authority_json)),
    evidence: unknown = JSON.parse(row.evidence_json ?? 'null');
  const negative =
    isRecord(evidence) && evidence.kind === 'native-atlas-no-effect'
      ? noEffectSchema.parse(evidence)
      : undefined;
  if (negative)
    requireAtlasOperation(
      row.status === 'failed-no-effect' &&
        negative.actionHash === nativeSourceHash(original.action) &&
        negative.occurrenceKey === leaf.occurrenceKey &&
        negative.resultHash === nativeSourceHash(JSON.parse(row.result_json ?? 'null')),
      'no-effect-proof-mismatch',
    );
  if (row.status === 'failed-no-effect')
    requireAtlasOperation(negative, 'no-effect-proof-required');
  const originalOnly =
    row.status === 'failed-no-effect' &&
    negative?.basis === 'never-dispatched' &&
    nativeSourceHash(authority) === nativeSourceHash(original.authority);
  requireAtlasOperation(
    authority.actor === identity.actor &&
      authority.projectPath === identity.projectPath &&
      (originalOnly ||
        nativeSourceHash(authority.permissions) === nativeSourceHash([`tool:${TOOL}`])) &&
      authority.revisions[ATLAS_ACTION_KIND] === nativeSourceHash(original.action),
    'receipt-authority-mismatch',
  );
  return row;
}
export const atlasCommandDeliverySchema: z.ZodType<RepositoryDelivery> =
  z.custom<RepositoryDelivery>((value) => {
    if (!isRecord(value) || !isRecord(value.receipt) || !Array.isArray(value.warnings))
      return false;
    const r = value.receipt;
    return (
      isId(r.operationId) &&
      isId(r.projectId) &&
      [
        'applied',
        'no-op',
        'conflict',
        'rejected',
        'cancelled',
        'failed',
        'pending_external',
      ].includes(String(r.status)) &&
      Number.isSafeInteger(r.baseRevision) &&
      Number.isSafeInteger(r.revision) &&
      Array.isArray(r.changes) &&
      r.changes.length <= 16_384 &&
      r.changes.every(isRecord) &&
      Array.isArray(r.diagnostics) &&
      r.diagnostics.every(isRecord) &&
      jsonDiagnostics(value).length === 0
    );
  });
export interface AtlasAgentOperationResult {
  outcome: AtlasNativeDelivery | AtlasNativeGenerationDelivery;
  response: ToolExecuteResponse;
}
export function atlasOperationResult(
  outcome: AtlasAgentOperationResult['outcome'],
  toolId: string,
  confirmedApplied = false,
): AtlasAgentOperationResult {
  return {
    outcome,
    response: {
      title: 'Atlas',
      output: stableStringify(outcome),
      metadata: {
        type:
          outcome.status === 'settled' && 'candidate' in outcome
            ? 'atlas-native-generation'
            : 'atlas-native-command',
        nativeAtlasOutcome: nativeSourceJson(outcome),
      },
      ...(confirmedApplied ? effectApplied(toolId) : {}),
    },
  };
}
export function atlasExecutionResult(
  result: AtlasAgentOperationResult,
  child: boolean,
): PiNativeToolExecutionResult {
  return {
    output: result.response.output,
    isError: result.response.output.startsWith('Error:'),
    ...(result.response.metadata === undefined ? {} : { metadata: result.response.metadata }),
    ...(child ? { terminal: true } : {}),
  };
}
export interface AtlasStoredOuterRow {
  occurrence_key: string;
  session_id: string;
  tool_id: string;
  params_hash: string;
  manifest_revision: string;
  status: string;
  authority_json: string | null;
  result_json: string | null;
  evidence_json: string | null;
  claim_json?: string | null;
}
export function readAtlasOuterRow(tx: BetterSqliteTransactionContext, key: string) {
  return tx.getSync<AtlasStoredOuterRow>(
    'SELECT occurrence_key,session_id,tool_id,params_hash,manifest_revision,status,authority_json,result_json,evidence_json,claim_json FROM closure_pi_occurrences WHERE occurrence_key=?',
    key,
  );
}
export function readAtlasClaim(row: AtlasStoredOuterRow) {
  if (row.claim_json === undefined || row.claim_json === null) return {};
  const claim: unknown = JSON.parse(row.claim_json);
  requireAtlasOperation(isRecord(claim), 'link-mismatch');
  return claim;
}
/** An explicit real S reconcile may advance its receipt after the old SDK
 * delivered unknown. Keep that old accounting/delivery unchanged; a fresh RPC
 * can serialize the newly proved S truth after its held workspace read. */
export function readAtlasPriorUnknownDeliveryInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  row: AtlasStoredOuterRow,
) {
  const evidence = atlasTerminalSchema.parse(JSON.parse(row.evidence_json ?? 'null'));
  const actual = readAtlasInnerTerminalInTx(tx, producer, evidence.link),
    outcome = actual.actualResult.outcome;
  requireAtlasOperation(
    row.status === 'unknown' &&
      evidence.innerStatus === 'unknown' &&
      actual.status === 'confirmed' &&
      outcome.status === 'settled' &&
      'delivery' in outcome &&
      outcome.delivery.warnings.some((warning) => warning.code === 'native-reconciled'),
    'link-mismatch',
  );
  const execution: unknown = JSON.parse(row.result_json ?? 'null');
  requireAtlasOperation(
    isRecord(execution) && typeof execution.output === 'string',
    'link-mismatch',
  );
  const previous: unknown = JSON.parse(execution.output);
  requireAtlasOperation(
    isRecord(previous) &&
      previous.status === 'unknown' &&
      previous.operationId === actual.original.action.packet.operationId &&
      typeof previous.reason === 'string',
    'link-mismatch',
  );
  const response = atlasOperationResult(
    { status: 'unknown', operationId: previous.operationId, reason: previous.reason },
    producer.toolId,
  );
  requireAtlasOperation(
    evidence.responseDigest === nativeSourceHash(response.response) &&
      evidence.executionDigest === nativeSourceHash(execution) &&
      evidence.executionDigest === nativeSourceHash(atlasExecutionResult(response, true)),
    'link-mismatch',
  );
  readAtlasDeliveredEvidence(
    tx,
    producer.conversationId,
    producer.toolOccurrence!,
    producer.paramsHash,
    atlasExecutionResult(response, true),
    row.claim_json,
  );
  const event = actual.original.action.event;
  requireAtlasOperation(event.kind === 'command' && event.agentOperation, 'link-mismatch');
  const step = event.agentOperation.parent.step;
  readAtlasDeliveredEvidence(
    tx,
    step.enablingConversationId,
    step.enablingOccurrence,
    step.enablingAcceptedInputHash,
    atlasExecutionResult(response, false),
  );
}
export function isAtlasNativeProducer(producer: NativeToolProducer) {
  return (
    (producer.role === 'atlas-authoring' && producer.toolId === 'atlas_operation') ||
    (producer.role === 'atlas-design' && producer.toolId === 'atlas_edit')
  );
}
export function readAtlasLink(evidence: unknown): AtlasAssociation {
  const result = atlasProgressSchema.safeParse(evidence);
  if (result.success) return result.data.link;
  const terminal = atlasTerminalSchema.safeParse(evidence);
  requireAtlasOperation(terminal.success, 'link-mismatch');
  return terminal.data.link;
}
export function findAtlasReciprocalOriginals(
  tx: BetterSqliteTransactionContext,
  outer: AtlasOuterIdentity,
) {
  const rows = tx.allSync<{ id: number }>(
    `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
    AND json_extract(record,'$.data.event.agentOperation.parent.enclosing.occurrenceKey')=? LIMIT 2`,
    ATLAS_ACTION_KIND,
    outer.outerOccurrenceKey,
  );
  requireAtlasOperation(rows.length < 2, 'link-mismatch');
  return rows;
}
export function readAtlasOuterProducer(row: AtlasStoredOuterRow): NativeToolProducer {
  const authority = z
    .object({ revisions: z.record(z.string(), z.string()) })
    .passthrough()
    .parse(JSON.parse(row.authority_json ?? 'null'));
  return parseAtlasProducer(authority.revisions['closure.native-tool-producer']);
}
function parseAtlasProducer(value: string): NativeToolProducer {
  // The original parser also validates ordinary/chapter producer shapes. It is
  // imported lazily through a function binding, not replaced by JSON authority.
  return parseNativeToolProducer(value);
}
export function recordAtlasAssociation(
  runtime: ClosurePiDurableRuntime,
  inner: AtlasInnerIdentity,
) {
  const gate = readCurrentAtlasOperationGate();
  return runtime.adapter.transactionSyncQueued((tx) => {
    runtime.owner.guard(tx);
    const producer = gate.producer,
      outerKey = gate.current.occurrenceKey;
    const original = readAtlasOriginalRecord(
      tx,
      {
        actor: gate.proof.actor,
        projectPath: gate.proof.operation.projectPath,
        projectId: gate.proof.projectId,
        workId: gate.proof.workId,
      },
      inner.actionEntryId,
    );
    const event = original.action.event;
    requireAtlasOperation(
      (event.kind === 'command' || event.kind === 'generation') &&
        event.agentOperation &&
        nativeSourceHash(event.agentOperation.parent) === nativeSourceHash(gate.proof),
      'link-mismatch',
    );
    const link = atlasAssociationSchema.parse({
      kind: 'native-atlas-operation-link',
      version: 1,
      outer: {
        outerOccurrenceKey: outerKey,
        producerHash: nativeSourceHash(producer),
        acceptedInputHash: producer.paramsHash,
      },
      inner,
      actionHash: nativeSourceHash(original.action),
      parentProofHash: nativeSourceHash(gate.proof),
      targetHash: event.agentOperation.target.targetHash,
    });
    const row = readAtlasOuterRow(tx, outerKey);
    requireAtlasOperation(row?.status === 'dispatching', 'link-mismatch');
    if (row.evidence_json !== null)
      requireAtlasOperation(
        nativeSourceHash(readAtlasLink(JSON.parse(row.evidence_json))) === nativeSourceHash(link),
        'link-mismatch',
      );
    readAtlasInnerTerminalInTx(tx, producer, link);
    tx.runSync(
      'UPDATE closure_pi_occurrences SET evidence_json=?,result_json=? WHERE occurrence_key=? AND status=?',
      JSON.stringify({
        kind: 'native-atlas-operation-progress',
        version: 1,
        link,
        phase: 'associated',
      }),
      JSON.stringify({
        status: 'unknown',
        reason: 'Actual Atlas original associated; no settled outcome.',
      }),
      outerKey,
      'dispatching',
    );
  });
}
export async function recordAtlasOperationPhase(
  runtime: ClosurePiDurableRuntime,
  inner: AtlasInnerIdentity,
  phase: 'computation-started' | 'application-attempt',
) {
  const gate = readCurrentAtlasOperationGate();
  await gate.current.assertCurrent();
  await runtime.adapter.transactionSyncQueued((tx) => {
    runtime.owner.guard(tx);
    const row = readAtlasOuterRow(tx, gate.current.occurrenceKey);
    requireAtlasOperation(row?.status === 'dispatching', 'link-mismatch');
    const link = readAtlasLink(JSON.parse(row.evidence_json ?? 'null'));
    requireAtlasOperation(
      nativeSourceHash(link.inner) === nativeSourceHash(inner),
      'link-mismatch',
    );
    readAtlasInnerTerminalInTx(tx, gate.producer, link);
    tx.runSync(
      'UPDATE closure_pi_occurrences SET evidence_json=? WHERE occurrence_key=? AND status=?',
      JSON.stringify({ kind: 'native-atlas-operation-progress', version: 1, link, phase }),
      row.occurrence_key,
      'dispatching',
    );
  });
}
export function stageAtlasOperationResponse(
  runtime: ClosurePiDurableRuntime,
  unknownDelivery?: Extract<AtlasNativeDelivery, { status: 'unknown' }>,
) {
  const gate = readCurrentAtlasOperationGate();
  return runtime.adapter.transactionSyncQueued((tx) => {
    runtime.owner.guard(tx);
    const row = readAtlasOuterRow(tx, gate.current.occurrenceKey);
    requireAtlasOperation(row?.status === 'dispatching', 'link-mismatch');
    const link = readAtlasLink(JSON.parse(row.evidence_json ?? 'null'));
    let actual = readAtlasInnerTerminalInTx(tx, gate.producer, link);
    if (unknownDelivery) {
      requireAtlasOperation(
        actual.status === 'unknown' &&
          unknownDelivery.operationId === actual.original.action.packet.operationId,
        'link-mismatch',
      );
      tx.runSync(
        'UPDATE closure_pi_occurrences SET claim_json=? WHERE occurrence_key=?',
        JSON.stringify({
          kind: 'native-atlas-unknown-delivery',
          operationId: unknownDelivery.operationId,
          reason: unknownDelivery.reason,
          innerResultHash: nativeSourceHash(JSON.parse(actual.row?.result_json ?? 'null')),
          innerEvidenceHash: nativeSourceHash(JSON.parse(actual.row?.evidence_json ?? 'null')),
        }),
        row.occurrence_key,
      );
      actual = readAtlasInnerTerminalInTx(tx, gate.producer, link);
    }
    const execution = atlasExecutionResult(actual.actualResult, true);
    const classified = classifyAtlasOperationResultInTx(
      tx,
      gate.producer,
      row.occurrence_key,
      execution,
    );
    tx.runSync(
      'UPDATE closure_pi_occurrences SET evidence_json=?,result_json=? WHERE occurrence_key=? AND status=?',
      JSON.stringify(classified.evidence),
      JSON.stringify(execution),
      row.occurrence_key,
      'dispatching',
    );
    return actual.actualResult;
  });
}
export const atlasRefusalSchema = z
  .object({
    kind: z.literal('native-atlas-admission-refusal'),
    version: z.literal(1),
    outerOccurrenceKey: key,
    producerHash: sha256,
    paramsHash: sha256,
    manifestRevision: key,
    projectId: key,
    workId: key,
    actor: key,
    projectPath: key,
    sourceHash: sha256,
    stage: z.literal('R1.workbench-scope'),
    failure: z
      .object({
        name: z.literal('PiAdmissionAuthorityError'),
        code: z.literal('policy-denied'),
        detail: z.literal('workbench-discussion'),
        message: z.literal('admission-authority(policy-denied): workbench-discussion'),
      })
      .strict(),
    execution: z
      .object({
        output: z.literal(
          'tool execution failed: admission-authority(policy-denied): workbench-discussion',
        ),
        isError: z.literal(true),
      })
      .strict(),
    refusalDigest: sha256,
  })
  .strict();
export type AtlasSealedRefusal = z.infer<typeof atlasRefusalSchema>;
function assertNoAtlasOriginalOrAttempt(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  outerKey: string,
) {
  requireAtlasOperation(producer.toolOccurrence, 'link-mismatch');
  const operationId = `atlas-ai-op:${nativeSourceHash({ childOperation: producer.operation, childLiveOccurrence: producer.toolOccurrence })}`;
  const originals = tx.allSync<{ id: number }>(
    `SELECT id FROM entries WHERE json_extract(record,'$.kind')=?
    AND (json_extract(record,'$.data.packet.operationId')=? OR json_extract(record,'$.data.event.agentOperation.parent.enclosing.occurrenceKey')=?) LIMIT 2`,
    ATLAS_ACTION_KIND,
    operationId,
    outerKey,
  );
  requireAtlasOperation(originals.length === 0, 'link-mismatch');
  const suffix = `:${operationId}`;
  const attempts = tx.allSync<{ occurrence_key: string }>(
    `SELECT occurrence_key FROM closure_pi_occurrences
    WHERE origin=? AND substr(session_id,-length(?))=? LIMIT 1`,
    ATLAS_ACTION_KIND,
    suffix,
    suffix,
  );
  requireAtlasOperation(attempts.length === 0, 'link-mismatch');
}
export function readAtlasSealedRefusalInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  row: AtlasStoredOuterRow,
) {
  const parsed = atlasRefusalSchema.safeParse(JSON.parse(row.evidence_json ?? 'null'));
  requireAtlasOperation(parsed.success, 'link-mismatch');
  const seal = parsed.data;
  const { refusalDigest, ...payload } = seal;
  const authority = z
    .object({ actor: key, projectPath: key, revisions: z.record(z.string(), z.string()) })
    .passthrough()
    .parse(JSON.parse(row.authority_json ?? 'null'));
  requireAtlasOperation(
    isAtlasNativeProducer(producer) &&
      seal.outerOccurrenceKey === `${nativeToolSessionId(producer)}:leaf` &&
      seal.outerOccurrenceKey === row.occurrence_key &&
      row.session_id === nativeToolSessionId(producer) &&
      row.tool_id === producer.toolId &&
      row.params_hash === producer.paramsHash &&
      row.manifest_revision === producer.manifestRevision &&
      seal.producerHash === nativeSourceHash(producer) &&
      seal.paramsHash === producer.paramsHash &&
      seal.manifestRevision === producer.manifestRevision &&
      authority.actor === seal.actor &&
      authority.projectPath === seal.projectPath &&
      seal.projectPath === producer.operation.projectPath &&
      authority.revisions['closure.native-tool-producer'] === JSON.stringify(producer) &&
      refusalDigest === nativeSourceHash(payload) &&
      nativeSourceHash(JSON.parse(row.result_json ?? 'null')) ===
        nativeSourceHash(seal.execution) &&
      row.status === 'failed-no-effect',
    'link-mismatch',
  );
  assertNoAtlasOriginalOrAttempt(tx, producer, row.occurrence_key);
  return seal;
}
export function sealAtlasAdmissionRefusal(
  runtime: ClosurePiDurableRuntime,
  producer: NativeToolProducer,
  error: unknown,
  facts: AtlasRecordIdentity & { sourceHash: string },
) {
  requireAtlasOperation(
    error instanceof PiAdmissionAuthorityError &&
      error.code === 'policy-denied' &&
      error.detail === 'workbench-discussion',
    'refusal-not-sealable',
  );
  return runtime.adapter.transactionSyncQueued((tx) => {
    runtime.owner.guard(tx);
    const outerKey = `${nativeToolSessionId(producer)}:leaf`,
      row = readAtlasOuterRow(tx, outerKey);
    requireAtlasOperation(
      row?.status === 'dispatching' && row.evidence_json === null && row.result_json === null,
      'link-mismatch',
    );
    assertNoAtlasOriginalOrAttempt(tx, producer, outerKey);
    const execution = { output: `tool execution failed: ${error.message}`, isError: true as const };
    const payload = {
      kind: 'native-atlas-admission-refusal' as const,
      version: 1 as const,
      outerOccurrenceKey: outerKey,
      producerHash: nativeSourceHash(producer),
      paramsHash: producer.paramsHash,
      manifestRevision: producer.manifestRevision,
      ...facts,
      stage: 'R1.workbench-scope' as const,
      failure: {
        name: 'PiAdmissionAuthorityError' as const,
        code: 'policy-denied' as const,
        detail: 'workbench-discussion' as const,
        message: error.message,
      },
      execution,
    };
    const seal = atlasRefusalSchema.parse({ ...payload, refusalDigest: nativeSourceHash(payload) });
    runtime.services.settleLeafOccurrence(
      outerKey,
      {
        status: 'failed-no-effect',
        evidence: nativeSourceJson(seal),
        result: nativeSourceJson(execution),
      },
      tx,
    );
    return seal.execution;
  });
}
export function readAtlasInnerTerminalInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  link: AtlasAssociation,
) {
  requireAtlasOperation(
    isAtlasNativeProducer(producer) &&
      producer.paramsHash === nativeSourceHash(producer.params) &&
      link.outer.outerOccurrenceKey === `${nativeToolSessionId(producer)}:leaf` &&
      link.outer.producerHash === nativeSourceHash(producer) &&
      link.outer.acceptedInputHash === producer.paramsHash,
    'link-mismatch',
  );
  const outer = readAtlasOuterRow(tx, link.outer.outerOccurrenceKey);
  requireAtlasOperation(
    outer &&
      outer.params_hash === producer.paramsHash &&
      outer.manifest_revision === producer.manifestRevision &&
      outer.tool_id === producer.toolId &&
      outer.session_id === nativeToolSessionId(producer),
    'link-mismatch',
  );
  const authority = z
    .object({ actor: key, projectPath: key, revisions: z.record(z.string(), z.string()) })
    .passthrough()
    .parse(JSON.parse(outer.authority_json ?? 'null'));
  requireAtlasOperation(
    authority.revisions['closure.native-tool-producer'] === JSON.stringify(producer),
    'link-mismatch',
  );
  const entry = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE id=?',
    link.inner.actionEntryId,
  );
  const data = z
    .object({ data: actionSchema })
    .passthrough()
    .parse(JSON.parse(entry?.record ?? 'null')).data;
  const identity = {
    actor: authority.actor,
    projectPath: authority.projectPath,
    projectId: data.packet.registryId,
    workId: data.packet.workId,
  };
  const original = readAtlasOriginalRecord(tx, identity, link.inner.actionEntryId),
    event = original.action.event;
  requireAtlasOperation(
    (event.kind === 'command' || event.kind === 'generation') && event.agentOperation,
    'link-mismatch',
  );
  const proof = event.agentOperation,
    leaf = atlasInnerLeaf(original);
  const reciprocal = findAtlasReciprocalOriginals(tx, link.outer);
  requireAtlasOperation(
    reciprocal.length === 1 &&
      reciprocal[0].id === original.entryId &&
      original.conversationId === link.inner.conversationId &&
      leaf.occurrenceKey === link.inner.innerOccurrenceKey &&
      link.actionHash === nativeSourceHash(original.action) &&
      link.parentProofHash === nativeSourceHash(proof.parent) &&
      link.targetHash === proof.target.targetHash &&
      nativeSourceHash(proof.parent.enclosing) ===
        nativeSourceHash({
          occurrenceKey: link.outer.outerOccurrenceKey,
          producerHash: link.outer.producerHash,
          manifestRevision: producer.manifestRevision,
        }) &&
      proof.parent.actor === authority.actor &&
      proof.parent.operation.projectPath === authority.projectPath &&
      nativeSourceHash(proof.parent.operation) === nativeSourceHash(producer.operation) &&
      nativeSourceHash(proof.parent.occurrence) === nativeSourceHash(producer.toolOccurrence) &&
      proof.parent.acceptedInputHash === producer.paramsHash &&
      nativeSourceHash(proof.parent.acceptedInput) === producer.paramsHash,
    'link-mismatch',
  );
  const parent = readAtlasStepInTx(tx, producer.operation, identity.actor);
  requireAtlasOperation(
    nativeSourceHash(parent.binding) === proof.parent.parentBindingHash &&
      nativeSourceHash(parent.step) === nativeSourceHash(proof.parent.step) &&
      proof.parent.toolTaskId === producer.toolTaskId &&
      proof.parent.generationTaskId === producer.generationTaskId &&
      proof.parent.submissionId === producer.submissionId,
    'link-mismatch',
  );
  const row = readAtlasBoundOccurrence(tx, original, identity);
  if (row?.status === 'confirmed') {
    const decisionId = `atlas-answer:${nativeSourceHash({ action: nativeSourceHash(original.action), approval: proof.parent.approval })}`;
    const decision = tx.getSync<{
      scope: string;
      scope_id: string;
      tool_id: string;
      payload_hash: string;
      actor: string;
      decision: string;
      granted_tool_revision: string;
    }>(
      'SELECT scope,scope_id,tool_id,payload_hash,actor,decision,granted_tool_revision FROM closure_pi_decisions WHERE decision_id=?',
      decisionId,
    );
    requireAtlasOperation(
      decision?.scope === 'session' &&
        decision.scope_id === leaf.sessionId &&
        decision.tool_id === TOOL &&
        decision.payload_hash === nativeSourceHash(original.action) &&
        decision.actor === identity.actor &&
        decision.decision === 'approved' &&
        decision.granted_tool_revision === MANIFEST,
      'decision-evidence-mismatch',
    );
  }
  let outcome: AtlasAgentOperationResult['outcome'],
    confirmedApplied = false;
  if (!row || !['confirmed', 'failed-no-effect'].includes(row.status)) {
    const saved: unknown = JSON.parse(row?.result_json ?? 'null');
    if (
      isRecord(saved) &&
      saved.status === 'unknown' &&
      saved.operationId === original.action.packet.operationId &&
      typeof saved.reason === 'string'
    )
      outcome = { status: 'unknown', operationId: saved.operationId, reason: saved.reason };
    else
      outcome = {
        status: 'unknown',
        operationId: original.action.packet.operationId,
        reason: 'Native Atlas outcome is not confirmed.',
      };
    const claim: unknown = JSON.parse(
      tx.getSync<{ claim_json: string | null }>(
        'SELECT claim_json FROM closure_pi_occurrences WHERE occurrence_key=?',
        outer.occurrence_key,
      )?.claim_json ?? 'null',
    );
    if (isRecord(claim) && claim.kind === 'native-atlas-unknown-delivery') {
      requireAtlasOperation(
        claim.operationId === original.action.packet.operationId &&
          typeof claim.reason === 'string' &&
          claim.innerResultHash === nativeSourceHash(JSON.parse(row?.result_json ?? 'null')) &&
          claim.innerEvidenceHash === nativeSourceHash(JSON.parse(row?.evidence_json ?? 'null')),
        'link-mismatch',
      );
      outcome = {
        status: 'unknown',
        operationId: original.action.packet.operationId,
        reason: claim.reason,
      };
    }
  } else if (event.kind === 'generation') {
    if (row.status === 'failed-no-effect')
      outcome = {
        status: 'unknown',
        operationId: original.action.packet.operationId,
        reason: 'Native Atlas computation was not admitted.',
      };
    else {
      const result = z
        .object({ candidateId: key, candidate: atlasGenerationCandidateSchema })
        .strict()
        .parse(JSON.parse(row.result_json ?? 'null'));
      const evidence = z
        .object({
          kind: z.literal('native-atlas-generation'),
          version: z.literal(1),
          actionHash: sha256,
          occurrenceKey: key,
          candidateId: key,
          candidateSha256: sha256,
        })
        .strict()
        .parse(JSON.parse(row.evidence_json ?? 'null'));
      requireAtlasOperation(
        result.candidateId ===
          `atlas-gen:${original.entryId}:${nativeSourceHash(original.action)}` &&
          evidence.candidateId === result.candidateId &&
          evidence.actionHash === nativeSourceHash(original.action) &&
          evidence.occurrenceKey === leaf.occurrenceKey &&
          evidence.candidateSha256 === nativeSourceHash(result.candidate) &&
          result.candidate.generatorVersion === GEOGRAPHY_GENERATOR_VERSION &&
          result.candidate.seed === event.request.seed &&
          result.candidate.baseRevision === event.request.baseRevision,
        'generation-result-mismatch',
      );
      outcome = {
        status: 'settled',
        ...result,
        native: { conversationId: original.conversationId, occurrenceKey: leaf.occurrenceKey },
      };
    }
  } else {
    const delivery = atlasCommandDeliverySchema.parse(JSON.parse(row.result_json ?? 'null'));
    requireAtlasOperation(
      delivery.receipt.operationId === original.action.packet.operationId &&
        delivery.receipt.projectId === identity.projectId,
      'receipt-result-mismatch',
    );
    if (row.status === 'confirmed') {
      const evidence = z
        .object({
          kind: z.literal('native-atlas-snapshot'),
          version: z.literal(1),
          actionHash: sha256,
          occurrenceKey: key,
          nextSha256: sha256,
          receipt: z.unknown(),
        })
        .strict()
        .parse(JSON.parse(row.evidence_json ?? 'null'));
      requireAtlasOperation(
        evidence.actionHash === nativeSourceHash(original.action) &&
          evidence.occurrenceKey === leaf.occurrenceKey &&
          evidence.nextSha256 === event.nextSha256 &&
          nativeSourceHash(evidence.receipt) === nativeSourceHash(delivery.receipt) &&
          nativeSourceHash(delivery.receipt) === nativeSourceHash(event.plannedReceipt),
        'receipt-evidence-mismatch',
      );
      confirmedApplied =
        delivery.receipt.status === 'applied' && delivery.receipt.changes.length > 0;
    }
    outcome = {
      status: 'settled',
      delivery,
      native: { conversationId: original.conversationId, occurrenceKey: leaf.occurrenceKey },
    };
  }
  const actualResult = atlasOperationResult(outcome, producer.toolId, confirmedApplied);
  return {
    original,
    row,
    status:
      row?.status === 'confirmed'
        ? ('confirmed' as const)
        : row?.status === 'failed-no-effect'
          ? ('failed-no-effect' as const)
          : ('unknown' as const),
    association: link,
    actualResult,
    responseDigest: nativeSourceHash(actualResult.response),
  };
}
export function classifyAtlasOperationResultInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  outerKey: string,
  returned: unknown,
) {
  const outer = readAtlasOuterRow(tx, outerKey);
  requireAtlasOperation(outer, 'link-mismatch');
  const evidence: unknown = JSON.parse(outer.evidence_json ?? 'null');
  if (isRecord(evidence) && evidence.kind === 'native-atlas-admission-refusal') {
    const seal = readAtlasSealedRefusalInTx(tx, producer, outer);
    requireAtlasOperation(
      nativeSourceHash(returned) === nativeSourceHash(seal.execution),
      'link-mismatch',
    );
    return {
      status: 'failed-no-effect' as const,
      evidence: nativeSourceJson(seal),
      responseDigest: seal.refusalDigest,
      executionDigest: nativeSourceHash(seal.execution),
    };
  }
  const link = readAtlasLink(evidence),
    actual = readAtlasInnerTerminalInTx(tx, producer, link);
  const execution = atlasExecutionResult(actual.actualResult, true);
  requireAtlasOperation(
    nativeSourceHash(execution) === nativeSourceHash(returned),
    'link-mismatch',
  );
  const executionDigest = nativeSourceHash(execution);
  return {
    status: actual.status,
    responseDigest: actual.responseDigest,
    executionDigest,
    evidence: nativeSourceJson({
      kind: 'native-atlas-operation-terminal',
      version: 1,
      link,
      innerStatus: actual.status,
      innerResultHash: nativeSourceHash(JSON.parse(actual.row?.result_json ?? 'null')),
      innerEvidenceHash: nativeSourceHash(JSON.parse(actual.row?.evidence_json ?? 'null')),
      responseDigest: actual.responseDigest,
      executionDigest,
    }),
  };
}
export function readAtlasStoredTerminalInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  row: AtlasStoredOuterRow,
) {
  const raw: unknown = JSON.parse(row.evidence_json ?? 'null');
  if (isRecord(raw) && raw.kind === 'native-atlas-admission-refusal') {
    const seal = readAtlasSealedRefusalInTx(tx, producer, row);
    readAtlasDeliveredEvidence(
      tx,
      producer.conversationId,
      producer.toolOccurrence!,
      producer.paramsHash,
      seal.execution,
      row.claim_json,
    );
    const { step } = readAtlasStepInTx(tx, producer.operation, seal.actor);
    readAtlasDeliveredEvidence(
      tx,
      step.enablingConversationId,
      step.enablingOccurrence,
      step.enablingAcceptedInputHash,
      seal.execution,
    );
    return;
  }
  if (atlasProgressSchema.safeParse(raw).success) {
    const actual = readAtlasInnerTerminalInTx(tx, producer, readAtlasLink(raw));
    return actual;
  }
  const parsed = atlasTerminalSchema.safeParse(raw);
  requireAtlasOperation(parsed.success, 'link-mismatch');
  const evidence = parsed.data;
  const actual = readAtlasInnerTerminalInTx(tx, producer, evidence.link);
  requireAtlasOperation(
    (!['confirmed', 'failed-no-effect'].includes(row.status) ||
      row.status === evidence.innerStatus) &&
      evidence.innerStatus === actual.status &&
      evidence.responseDigest === actual.responseDigest &&
      evidence.executionDigest === nativeSourceHash(JSON.parse(row.result_json ?? 'null')) &&
      evidence.innerResultHash ===
        nativeSourceHash(JSON.parse(actual.row?.result_json ?? 'null')) &&
      evidence.innerEvidenceHash ===
        nativeSourceHash(JSON.parse(actual.row?.evidence_json ?? 'null')) &&
      nativeSourceHash(atlasExecutionResult(actual.actualResult, true)) ===
        evidence.executionDigest,
    'link-mismatch',
  );
  readAtlasDeliveredEvidence(
    tx,
    producer.conversationId,
    producer.toolOccurrence!,
    producer.paramsHash,
    atlasExecutionResult(actual.actualResult, true),
    row.claim_json,
  );
  const event = actual.original.action.event;
  requireAtlasOperation(
    (event.kind === 'command' || event.kind === 'generation') && event.agentOperation,
    'link-mismatch',
  );
  const step = event.agentOperation.parent.step;
  readAtlasDeliveredEvidence(
    tx,
    step.enablingConversationId,
    step.enablingOccurrence,
    step.enablingAcceptedInputHash,
    atlasExecutionResult(actual.actualResult, false),
  );
  return actual;
}
export function qualifyAtlasOperationStoredState(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  row: AtlasStoredOuterRow,
) {
  const actual = readAtlasStoredTerminalInTx(tx, producer, row);
  if (
    !['confirmed', 'failed-no-effect'].includes(row.status) ||
    atlasProgressSchema.safeParse(JSON.parse(row.evidence_json ?? 'null')).success ||
    actual?.status === 'unknown'
  )
    throw new Error('native-operation-tool-effect-unknown');
}
/** Actual committed SDK model payload only. During a running callback it does
 * not exist; neither a staged result nor an exception can claim its digest. */
export function readAtlasDeliveredEvidence(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  occurrence: PiNativeLiveToolOccurrence,
  paramsHash: string,
  expected: PiNativeToolExecutionResult,
  claimJson?: string | null,
) {
  const assistantId = Number(occurrence.sourceMessageId.slice(3));
  const tasks = tx.allSync<{ record: string }>(
    `SELECT record FROM tasks WHERE conversation_id=?
    AND json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.assistant')=?
    AND json_extract(record,'$.input.callId')=? LIMIT 2`,
    Number(conversationId),
    assistantId,
    occurrence.callId,
  );
  requireAtlasOperation(tasks.length === 1, 'link-mismatch');
  const task: unknown = JSON.parse(tasks[0].record),
    claim: unknown = JSON.parse(claimJson ?? 'null');
  requireAtlasOperation(isRecord(task) && isRecord(task.state), 'link-mismatch');
  const assistant: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', assistantId)?.record ??
      'null',
  );
  requireAtlasOperation(
    isRecord(assistant) &&
      assistant.kind === 'pi.assistant' &&
      assistant.id === assistantId &&
      String(assistant.conversationId) === conversationId &&
      assistant.byTaskId === task.owner &&
      Array.isArray(assistant.model) &&
      assistant.model.length === 1 &&
      isRecord(assistant.model[0]) &&
      Array.isArray(assistant.model[0].content),
    'link-mismatch',
  );
  const calls = assistant.model[0].content.filter(
    (part) => isRecord(part) && part.type === 'toolCall',
  );
  const call = calls[occurrence.callIndex];
  requireAtlasOperation(
    isRecord(call) &&
      call.id === occurrence.callId &&
      call.name === occurrence.toolName &&
      nativeSourceHash(call.arguments) === paramsHash,
    'link-mismatch',
  );
  const claimedDigest = isRecord(claim) ? claim.deliveredDigest : undefined;
  if (task.state.status !== 'terminal') {
    requireAtlasOperation(claimedDigest === undefined, 'link-mismatch');
    return undefined;
  }
  const outcome = task.state.outcome;
  requireAtlasOperation(isRecord(outcome), 'link-mismatch');
  const result = outcome.result;
  if (!isRecord(result) || typeof result.entryId !== 'number') {
    requireAtlasOperation(
      outcome.status !== 'completed' && claimedDigest === undefined,
      'link-mismatch',
    );
    return undefined;
  }
  const entry: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', result.entryId)
      ?.record ?? 'null',
  );
  requireAtlasOperation(
    isRecord(call) &&
      call.id === occurrence.callId &&
      call.name === occurrence.toolName &&
      nativeSourceHash(call.arguments) === paramsHash &&
      isRecord(entry) &&
      entry.kind === 'pi.tool-result' &&
      entry.id === result.entryId &&
      entry.byTaskId === task.id &&
      String(entry.conversationId) === conversationId &&
      Array.isArray(entry.model) &&
      entry.model.length === 1 &&
      isRecord(entry.model[0]),
    'link-mismatch',
  );
  const payload = entry.model[0];
  requireAtlasOperation(
    payload.role === 'toolResult' &&
      payload.toolCallId === occurrence.callId &&
      payload.toolName === occurrence.toolName &&
      payload.isError === (expected.isError === true) &&
      nativeSourceHash(payload.content) ===
        nativeSourceHash([{ type: 'text', text: expected.output }]) &&
      nativeSourceHash(payload.details ?? null) === nativeSourceHash(expected.metadata ?? null),
    'link-mismatch',
  );
  const deliveredDigest = nativeSourceHash(payload);
  requireAtlasOperation(
    claimedDigest === undefined || claimedDigest === deliveredDigest,
    'link-mismatch',
  );
  return { entryId: result.entryId, taskId: task.id, deliveredDigest, payload };
}
export function qualifyAtlasStoredOccurrenceInTx(
  tx: BetterSqliteTransactionContext,
  producer: NativeToolProducer,
  occurrenceKey: string,
) {
  const row = readAtlasOuterRow(tx, occurrenceKey);
  requireAtlasOperation(row, 'link-mismatch');
  qualifyAtlasOperationStoredState(tx, producer, row);
}
// biome-ignore format: keep compact port registration within god-file line budget
registerPiDurableHostPorts({ atlas: { readAtlasOuterProducer: readAtlasOuterProducer as never, isAtlasNativeProducer: isAtlasNativeProducer as never, readAtlasOuterRow: readAtlasOuterRow as never, atlasExecutionResult: atlasExecutionResult as never, classifyAtlasOperationResultInTx: classifyAtlasOperationResultInTx as never, readAtlasSealedRefusalInTx: readAtlasSealedRefusalInTx as never, sealAtlasAdmissionRefusal: sealAtlasAdmissionRefusal as never, readAtlasPriorUnknownDeliveryInTx: readAtlasPriorUnknownDeliveryInTx as never, readAtlasClaim: readAtlasClaim as never, readAtlasInnerTerminalInTx: readAtlasInnerTerminalInTx as never, readAtlasLink: readAtlasLink as never, qualifyAtlasOperationStoredState: qualifyAtlasOperationStoredState as never, qualifyAtlasStoredOccurrenceInTx: qualifyAtlasStoredOccurrenceInTx as never, atlasTerminalSchema } });
