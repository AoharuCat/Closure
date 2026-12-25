import { readNativeWorkbenchTaskOrigin } from '../runtime/piDurable/nativeWorkbenchTaskOrigin';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { isId, isRecord, jsonDiagnostics, stableStringify } from '@closure/shared-contracts/atlas';
import type { PiNativeLiveToolOccurrence, PiNativeOperationRef } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { NativeOriginalRequestBookend } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import {
  currentNativeToolOccurrence,
  type NativeToolProducer,
} from '../runtime/piDurable/nativeOperationTool';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readRunBudgetFromBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  parseNativeLiveToolOccurrence,
  qualifyNativeAuthorToolProducer,
  qualifyNativeWorkbenchToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { assertWorkbenchInheritedEffect } from '../runtime/piDurable/workbenchInheritance';
import {
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import {
  atlasAgentParamsSchema,
  type AtlasAgentDependencies,
  type AtlasAgentToolContext,
} from './agentActions';
import { atlasGenerationRequestSchema } from './generation';
import {
  ATLAS_STEP_REVISION,
  registerPiDurableHostPorts,
} from '@closure/shell-core/core/piDurableHostPorts';
export { ATLAS_STEP_REVISION };
export const ATLAS_OPERATION_ROLES = ['atlas-authoring', 'atlas-design'] as const;
const key = z.string().min(1).max(4096),
  sha = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  id = z.string().refine(isId);
export const atlasBootstrapAcceptedInputSchema = z
  .object({
    kind: z.literal('bootstrap_workspace'),
    baseRevision: z.literal(0).optional(),
    title: z.string().min(1).max(200).optional(),
    domainId: id.optional(),
    frameId: id.optional(),
    mapId: id.optional(),
    layerId: id.optional(),
    operationId: id.optional(),
  })
  .strict();
export const atlasOperationAcceptedInputSchema = z
  .discriminatedUnion('kind', [
    atlasBootstrapAcceptedInputSchema,
    z.object({ kind: z.literal('generate'), request: atlasGenerationRequestSchema }).strict(),
    z
      .object({
        kind: z.literal('rebuild'),
        baseRevision: revision,
        terrainObjectId: id,
        terrainVersion: revision,
      })
      .strict(),
    z.object({ kind: z.literal('adopt'), baseRevision: revision, candidateId: key }).strict(),
    z.object({ kind: z.literal('undo'), baseRevision: revision, targetOperationId: id }).strict(),
    z.object({ kind: z.literal('redo'), baseRevision: revision, targetOperationId: id }).strict(),
  ])
  .refine(
    (value) =>
      jsonDiagnostics(value).length === 0 &&
      Buffer.byteLength(stableStringify(value)) <= 1024 * 1024,
  );
export type AtlasOperationAcceptedInput = z.infer<typeof atlasOperationAcceptedInputSchema>;
export function isAtlasBootstrapOperationInput(
  params: unknown,
): params is z.infer<typeof atlasBootstrapAcceptedInputSchema> {
  const parsed = atlasOperationAcceptedInputSchema.safeParse(params);
  return parsed.success && parsed.data.kind === 'bootstrap_workspace';
}
export type AtlasAgentGenerationInput = Extract<
  AtlasOperationAcceptedInput,
  { kind: 'generate' | 'rebuild' }
>;
export const atlasAgentGenerationInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('generate'), request: atlasGenerationRequestSchema }).strict(),
  z
    .object({
      kind: z.literal('rebuild'),
      baseRevision: revision,
      terrainObjectId: id,
      terrainVersion: revision,
    })
    .strict(),
]);
export const atlasAcceptedCallSchema = z.discriminatedUnion('toolId', [
  z
    .object({
      toolId: z.literal('atlas_edit'),
      operationKind: z.literal('edit'),
      acceptedInput: z.lazy(() => atlasAgentParamsSchema),
    })
    .strict(),
  z
    .object({
      toolId: z.literal('atlas_operation'),
      operationKind: z.enum([
        'bootstrap_workspace',
        'generate',
        'rebuild',
        'adopt',
        'undo',
        'redo',
      ]),
      acceptedInput: atlasOperationAcceptedInputSchema,
    })
    .strict()
    .refine((value) => value.operationKind === value.acceptedInput.kind),
]);
export type AtlasAcceptedCall = z.infer<typeof atlasAcceptedCallSchema>;
const operationSchema = z
  .object({ projectPath: key, sessionId: key, originalRequestId: key })
  .strict();
const occurrenceSchema = z
  .object({
    kind: z.literal('live-tool'),
    sourceMessageId: z.string().regex(/^pi@[1-9][0-9]*$/),
    callId: key,
    callIndex: z
      .number()
      .int()
      .min(0)
      .refine((n) => n < LIVE_TOOL_ORIGIN_SCAN_LIMIT),
    toolName: z.enum(['atlas_edit', 'atlas_operation']),
  })
  .strict();
export const atlasStepSchema = z
  .object({
    version: z.literal(1),
    role: z.enum(ATLAS_OPERATION_ROLES),
    enablingOperation: operationSchema,
    enablingOccurrence: occurrenceSchema,
    enablingConversationId: key,
    enablingRequestId: key,
    enablingAcceptedInputHash: sha,
    childSessionId: key,
    childRequestId: key,
    invocationKey: key,
    attempt: z.literal(1),
    budgetRef: key,
    budgetBlockHash: sha,
    assignmentHash: sha,
    nativeLineage: z.array(operationSchema).min(1).max(64),
    businessOwner: z.object({ sessionId: key, conversationId: key }).strict(),
  })
  .strict();
export type AtlasStepIdentity = z.infer<typeof atlasStepSchema>;
const parentBaseSchema = z
  .object({
    kind: z.literal('native-atlas-tool-parent'),
    version: z.literal(1),
    step: atlasStepSchema,
    operation: operationSchema,
    occurrence: occurrenceSchema,
    acceptedInputHash: sha,
    projectId: id,
    workId: id,
    actor: id,
    conversationId: key,
    submissionId: z.number().int().positive(),
    inputEntryId: z.number().int().positive(),
    generationTaskId: z.number().int().positive(),
    toolTaskId: z.number().int().positive(),
    parentBindingHash: sha,
    enclosing: z.object({ occurrenceKey: key, producerHash: sha, manifestRevision: key }).strict(),
    grantOwner: z.object({ sessionId: key, conversationId: key, originalRequestId: key }).strict(),
    approval: z
      .object({
        revision: z.number().int().positive(),
        questionEntryId: key,
        answerEntryId: key,
        stateHash: sha,
        questionHash: sha,
        answerHash: sha,
      })
      .strict(),
    ancestryHash: sha,
  })
  .strict();
// Intersection with strict objects would reject the other's fields. Parse each
// correlated component from its own keys while rejecting unknown envelope keys.
const parentKeys = Object.keys(parentBaseSchema.shape);
export const atlasPreIOParentSchema = z
  .object({
    ...parentBaseSchema.shape,
    toolId: z.enum(['atlas_edit', 'atlas_operation']),
    operationKind: z.enum([
      'edit',
      'bootstrap_workspace',
      'generate',
      'rebuild',
      'adopt',
      'undo',
      'redo',
    ]),
    acceptedInput: z.unknown(),
  })
  .strict()
  .transform((value) => {
    const call = atlasAcceptedCallSchema.parse({
      toolId: value.toolId,
      operationKind: value.operationKind,
      acceptedInput: value.acceptedInput,
    });
    const fields = Object.fromEntries(
      parentKeys.map((name) => [name, value[name as keyof typeof value]]),
    );
    return { ...parentBaseSchema.parse(fields), ...call };
  });
export type AtlasPreIOParentProof = z.infer<typeof atlasPreIOParentSchema>;
export const atlasOperationParentProofSchema = atlasPreIOParentSchema;
const historyProofSchema = z
  .object({
    operationId: key,
    actionEntryId: z.number().int().positive(),
    occurrenceKey: key,
    actionHash: sha,
    receiptHash: sha,
    historyHash: sha,
    witness: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('original-history-sha') }).strict(),
      z.object({ kind: z.literal('exact-native-next-snapshot'), nextSha256: sha }).strict(),
      z
        .object({
          kind: z.literal('verified-history-successor'),
          actionEntryId: z.number().int().positive(),
          actionHash: sha,
        })
        .strict(),
    ]),
  })
  .strict();
export type AtlasNativeHistoryProof = z.infer<typeof historyProofSchema>;
const commandTarget = {
  request: z.unknown(),
  targetHash: sha,
  rawPreimageHash: sha,
  nextSha256: sha,
  plannedReceiptHash: sha,
};
export const atlasPostProjectionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('generation'),
      mode: z.enum(['generate', 'rebuild']),
      request: atlasGenerationRequestSchema,
      targetHash: sha,
      rawPreimageHash: sha,
      baseRevision: revision,
    })
    .strict(),
  z.object({ kind: z.literal('edit'), ...commandTarget }).strict(),
  z
    .object({
      kind: z.literal('adopt'),
      ...commandTarget,
      candidateId: key,
      candidateOriginalEntryId: z.number().int().positive(),
      candidateActionHash: sha,
      candidateOccurrenceKey: key,
      candidateHash: sha,
    })
    .strict(),
  z.object({ kind: z.literal('undo'), ...commandTarget, original: historyProofSchema }).strict(),
  z
    .object({
      kind: z.literal('redo'),
      ...commandTarget,
      original: historyProofSchema,
      selectedUndo: historyProofSchema,
    })
    .strict(),
]);
export type AtlasPostProjectionTarget = z.infer<typeof atlasPostProjectionSchema>;
export const atlasAgentOperationProofSchema = z
  .object({
    kind: z.literal('native-atlas-agent-operation'),
    version: z.literal(1),
    parent: atlasPreIOParentSchema,
    target: atlasPostProjectionSchema,
  })
  .strict()
  .superRefine((proof, context) => {
    const { targetHash, ...target } = proof.target;
    const expectedKind =
      proof.parent.operationKind === 'generate' || proof.parent.operationKind === 'rebuild'
        ? 'generation'
        : proof.parent.operationKind;
    if (
      proof.parent.acceptedInputHash !== nativeSourceHash(proof.parent.acceptedInput) ||
      targetHash !== nativeSourceHash(target) ||
      proof.target.kind !== expectedKind ||
      (proof.target.kind === 'generation' && proof.target.mode !== proof.parent.operationKind)
    )
      context.addIssue({
        code: 'custom',
        message: 'Native Atlas operation input/target correlation mismatch.',
      });
  });
export type AtlasAgentOperationProof = z.infer<typeof atlasAgentOperationProofSchema>;
export type AtlasOuterIdentity = {
  outerOccurrenceKey: string;
  producerHash: string;
  acceptedInputHash: string;
};
export type AtlasInnerIdentity = {
  conversationId: string;
  actionEntryId: number;
  innerOccurrenceKey: string;
};
export interface AtlasForwardCapability {
  tools: readonly string[];
  nativeEditing: 'available' | 'unavailable';
  nativeWriterEditing: 'available' | 'unavailable';
  operationGrantScope: 'tool:atlas_operation/all-five';
  operations: Record<
    'generate' | 'rebuild' | 'adopt' | 'undo' | 'redo',
    { availability: 'available' | 'unavailable'; reason: string }
  >;
}
export interface AtlasAgentOperationAdmission {
  ctx: AtlasAgentToolContext;
  original: NativeOriginalRequestBookend;
  parent: AtlasPreIOParentProof;
  operationId: string;
  target?: AtlasPostProjectionTarget;
}
export function requireAtlasOperation(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(`native-atlas-${reason}`);
}
export function atlasAcceptedCall(toolId: string, params: unknown): AtlasAcceptedCall {
  if (toolId === 'atlas_edit')
    return atlasAcceptedCallSchema.parse({ toolId, operationKind: 'edit', acceptedInput: params });
  const acceptedInput = atlasOperationAcceptedInputSchema.parse(params);
  return atlasAcceptedCallSchema.parse({
    toolId,
    operationKind: acceptedInput.kind,
    acceptedInput,
  });
}
export function atlasOperationIdentity(ctx: AtlasAgentToolContext, projectPath: string) {
  requireAtlasOperation(ctx.projectDir === projectPath, 'project-mismatch');
  const ref = ctx.nativeTurnReference;
  requireAtlasOperation(ref?.originalRequestId && ref.toolOccurrence, 'current-tool-required');
  const occurrence = occurrenceSchema.parse(parseNativeLiveToolOccurrence(ref.toolOccurrence));
  const operation = operationSchema.parse({
    projectPath,
    sessionId: ref.sessionId ?? ctx.sessionId,
    originalRequestId: ref.originalRequestId,
  });
  const call = atlasAcceptedCall(occurrence.toolName, ctx.params);
  return {
    operation,
    occurrence,
    call,
    operationId: `atlas-ai-op:${nativeSourceHash({ childOperation: operation, childLiveOccurrence: occurrence })}`,
  };
}
export function atlasStepKeys(
  operation: PiNativeOperationRef,
  occurrence: PiNativeLiveToolOccurrence,
) {
  const stepKey = nativeSourceHash({
      parentOperation: operation,
      enablingLiveOccurrence: occurrence,
    }),
    childSessionId = `atlas-child:${stepKey}`;
  return {
    childSessionId,
    requestId: `child:${childSessionId}:1`,
    invocationKey: `atlas-step:${stepKey}`,
  };
}
export function atlasAgentOperationIdentity(admission: AtlasAgentOperationAdmission) {
  const parent = admission.parent;
  requireAtlasOperation(
    parent.operationKind !== 'generate' &&
      parent.operationKind !== 'rebuild' &&
      parent.operationKind !== 'bootstrap_workspace',
    'command-identity-required',
  );
  const params = parent.acceptedInput;
  requireAtlasOperation(
    'baseRevision' in params && typeof params.baseRevision === 'number',
    'command-base-required',
  );
  return {
    projectId: parent.projectId,
    operationId: admission.operationId,
    baseRevision: params.baseRevision,
    actor: { id: parent.actor, kind: 'ai' as const },
  };
}
const record = (
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: number,
): unknown =>
  JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
function objectRecord(tx: BetterSqliteTransactionContext, table: 'entries' | 'tasks', id: number) {
  const value = record(tx, table, id);
  requireAtlasOperation(isRecord(value), 'record-unavailable');
  return value;
}
function authorEntry(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  entryId: string,
  kind: string,
  prefix: string,
) {
  const value = z
    .object({
      id: z.number().int().positive(),
      conversationId: z.number().int().positive(),
      kind: z.literal(kind),
      data: z.record(z.string(), z.unknown()),
    })
    .passthrough()
    .parse(record(tx, 'entries', Number(entryId)));
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      `${prefix}:${value.data.requestId}`,
    )?.record ?? 'null',
  );
  requireAtlasOperation(
    String(value.id) === entryId &&
      String(value.conversationId) === conversationId &&
      isRecord(submission) &&
      submission.type === 'write' &&
      submission.status === 'done' &&
      submission.entry === value.id,
    'author-submission-uncommitted',
  );
  return value;
}
export function readAtlasAcceptedProducer(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    conversationId: string;
    originalRequestId: string;
    occurrence: PiNativeLiveToolOccurrence;
    paramsHash: string;
  },
) {
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(input.conversationId),
      input.originalRequestId,
    )?.record ?? 'null',
  );
  requireAtlasOperation(
    isRecord(submission) && typeof submission.entry === 'number',
    'submission-unavailable',
  );
  const assistant = objectRecord(tx, 'entries', Number(input.occurrence.sourceMessageId.slice(3)));
  requireAtlasOperation(typeof assistant.byTaskId === 'number', 'assistant-unavailable');
  const generation = objectRecord(tx, 'tasks', assistant.byTaskId);
  const checkpoint = isRecord(generation.state) ? generation.state.checkpoint : undefined,
    ids = isRecord(checkpoint) ? checkpoint.tools : undefined;
  requireAtlasOperation(
    Array.isArray(ids) &&
      ids.length <= LIVE_TOOL_ORIGIN_SCAN_LIMIT &&
      ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0),
    'tool-window-unavailable',
  );
  const facts = {
    ...input,
    submission,
    inputEntry: record(tx, 'entries', submission.entry),
    assistant,
    generation,
    tools: ids.map((id) => record(tx, 'tasks', id)),
  };
  const memo = isRecord(generation.memos) ? generation.memos[PREPARATION_ORIGIN_MEMO] : undefined;
  const producer =
    isRecord(memo) && memo.kind === 'generic'
      ? qualifyNativeWorkbenchToolProducer(tx, facts, input.projectPath, input.paramsHash)
      : qualifyNativeAuthorToolProducer({ ...facts, acceptedParamsHash: input.paramsHash });
  requireAtlasOperation(
    producer.paramsHash === input.paramsHash && producer.callArgumentsHash === input.paramsHash,
    'accepted-params-mismatch',
  );
  return producer;
}
export function readAtlasStepInTx(
  tx: BetterSqliteTransactionContext,
  operation: PiNativeOperationRef,
  actor: string,
) {
  const maps = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
    "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
    operation.projectPath,
    operation.sessionId,
  );
  requireAtlasOperation(maps.length === 1, 'step-map-mismatch');
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    maps[0].conversation_id,
    operation.originalRequestId,
  );
  const binding = z
    .object({
      authority: z
        .object({ actor: key, projectPath: key, revisions: z.record(z.string(), z.string()) })
        .passthrough(),
    })
    .passthrough()
    .parse(JSON.parse(row?.binding_json ?? 'null'));
  requireAtlasOperation(
    binding.authority.actor === actor && binding.authority.projectPath === operation.projectPath,
    'step-owner-mismatch',
  );
  const step = atlasStepSchema.parse(
    JSON.parse(binding.authority.revisions[ATLAS_STEP_REVISION] ?? 'null'),
  );
  const snapshot = parseNativeOperationSnapshot(binding.authority.revisions['closure.operation']);
  requireAtlasOperation(
    step.childSessionId === operation.sessionId &&
      step.childRequestId === operation.originalRequestId &&
      snapshot.rootRole === step.role &&
      snapshot.rootKind === 'child' &&
      snapshot.rootSource === 'atlas-authoring' &&
      snapshot.rootInvocationKey === step.invocationKey &&
      snapshot.rootAttempt === step.attempt &&
      snapshot.parentOperation?.role === step.role &&
      nativeSourceHash(snapshot.parentOperation.operation) ===
        nativeSourceHash(step.enablingOperation) &&
      nativeSourceHash(snapshot.parentOperation.toolOccurrence) ===
        nativeSourceHash(step.enablingOccurrence) &&
      nativeSourceHash(snapshot.parentLineage ?? [snapshot.parentOperation.operation]) ===
        nativeSourceHash(step.nativeLineage) &&
      maps[0].parent_business_id === step.businessOwner.sessionId,
    'step-binding-mismatch',
  );
  const parents = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
    operation.projectPath,
    step.enablingOperation.sessionId,
  );
  const business = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
    operation.projectPath,
    step.businessOwner.sessionId,
  );
  requireAtlasOperation(
    parents.length === 1 &&
      parents[0].conversation_id === step.enablingConversationId &&
      business.length === 1 &&
      business[0].conversation_id === step.businessOwner.conversationId,
    'step-map-mismatch',
  );
  const budget = readRunBudgetFromBindingJson(row!.binding_json);
  requireAtlasOperation(
    budget.kind === 'block' &&
      budget.block.budgetRef === step.budgetRef &&
      nativeSourceHash(budget.block) === step.budgetBlockHash &&
      nativeSourceHash(snapshot.roles[step.role]) === step.assignmentHash,
    'step-budget-assignment-mismatch',
  );
  return { step, binding, conversationId: maps[0].conversation_id };
}
const rootGates = new WeakMap<
  object,
  { proof: AtlasPreIOParentProof; producer: NativeToolProducer }
>();
function proveParent(
  tx: BetterSqliteTransactionContext,
  deps: AtlasAgentDependencies,
  ctx: AtlasAgentToolContext,
  original: NativeOriginalRequestBookend,
  producer: NativeToolProducer,
): AtlasPreIOParentProof {
  deps.runtime.owner.guard(tx);
  original.assertCurrent();
  const identity = atlasOperationIdentity(ctx, deps.projectPath),
    parent = original.original;
  requireAtlasOperation(
    parent.actor === deps.actor &&
      parent.projectPath === deps.projectPath &&
      parent.sessionId === identity.operation.sessionId &&
      parent.originalRequestId === identity.operation.originalRequestId &&
      nativeSourceHash(parent.toolOccurrence) === nativeSourceHash(identity.occurrence),
    'parent-mismatch',
  );
  const { step, binding, conversationId } = readAtlasStepInTx(tx, identity.operation, deps.actor);
  requireAtlasOperation(
    parent.conversationId === conversationId &&
      producer.conversationId === conversationId &&
      producer.toolId === identity.call.toolId &&
      producer.paramsHash === nativeSourceHash(identity.call.acceptedInput) &&
      producer.role === step.role &&
      step.enablingAcceptedInputHash === producer.paramsHash,
    'step-accepted-call-mismatch',
  );
  const own = readAtlasAcceptedProducer(tx, {
    projectPath: deps.projectPath,
    conversationId,
    originalRequestId: identity.operation.originalRequestId,
    occurrence: identity.occurrence,
    paramsHash: producer.paramsHash,
  });
  requireAtlasOperation(
    own.taskId === parent.taskId &&
      own.toolTaskId === parent.toolTaskId &&
      own.submissionId === parent.submissionId,
    'accepted-task-mismatch',
  );
  readAtlasAcceptedProducer(tx, {
    projectPath: deps.projectPath,
    conversationId: step.enablingConversationId,
    originalRequestId: step.enablingRequestId,
    occurrence: step.enablingOccurrence,
    paramsHash: step.enablingAcceptedInputHash,
  });
  const business = readAtlasBusinessApproval(
    tx,
    deps,
    identity.operation,
    conversationId,
    identity.call.toolId,
  );
  const enclosing = currentNativeToolOccurrence();
  requireAtlasOperation(
    enclosing &&
      enclosing.toolId === producer.toolId &&
      enclosing.paramsHash === producer.paramsHash,
    'purpose-required',
  );
  return atlasPreIOParentSchema.parse({
    kind: 'native-atlas-tool-parent',
    version: 1,
    ...identity.call,
    step,
    operation: identity.operation,
    occurrence: identity.occurrence,
    acceptedInputHash: producer.paramsHash,
    projectId: deps.projectId,
    workId: deps.workId,
    actor: deps.actor,
    conversationId,
    submissionId: own.submissionId,
    inputEntryId: parent.inputEntryId,
    generationTaskId: own.taskId,
    toolTaskId: own.toolTaskId,
    parentBindingHash: nativeSourceHash(binding),
    enclosing: {
      occurrenceKey: enclosing.occurrenceKey,
      producerHash: nativeSourceHash(producer),
      manifestRevision: producer.manifestRevision,
    },
    ...business,
  });
}
export function armAtlasOperationGate(
  tx: BetterSqliteTransactionContext,
  deps: AtlasAgentDependencies,
  ctx: AtlasAgentToolContext,
  original: NativeOriginalRequestBookend,
  producer: NativeToolProducer,
) {
  const current = currentNativeToolOccurrence();
  requireAtlasOperation(current, 'purpose-required');
  const proof = proveParent(tx, deps, ctx, original, producer);
  rootGates.set(current, { proof, producer });
  return proof;
}
export function readCurrentRootAtlasGate(ctx: AtlasAgentToolContext) {
  const current = currentNativeToolOccurrence(),
    gate = current && rootGates.get(current);
  if (!gate) return undefined;
  const identity = atlasOperationIdentity(ctx, gate.proof.operation.projectPath);
  requireAtlasOperation(
    nativeSourceHash(identity.operation) === nativeSourceHash(gate.proof.operation) &&
      nativeSourceHash(identity.occurrence) === nativeSourceHash(gate.proof.occurrence) &&
      nativeSourceHash(identity.call.acceptedInput) === gate.proof.acceptedInputHash,
    'gate-call-mismatch',
  );
  return gate;
}
export const hasCurrentRootAtlasStep = (ctx: AtlasAgentToolContext) =>
  readCurrentRootAtlasGate(ctx) !== undefined;
export function readCurrentAtlasOperationGate() {
  const current = currentNativeToolOccurrence(),
    gate = current && rootGates.get(current);
  requireAtlasOperation(current && gate, 'purpose-required');
  return { current, ...gate };
}
export function readAtlasOperationParentProof(
  tx: BetterSqliteTransactionContext,
  deps: AtlasAgentDependencies,
  ctx: AtlasAgentToolContext,
  original: NativeOriginalRequestBookend,
) {
  const gate = readCurrentRootAtlasGate(ctx);
  requireAtlasOperation(gate, 'purpose-required');
  const proof = proveParent(tx, deps, ctx, original, gate.producer);
  requireAtlasOperation(
    nativeSourceHash(proof) === nativeSourceHash(gate.proof),
    'parent-proof-changed',
  );
  return proof;
}
export const atlasEnablingScope = new AsyncLocalStorage<AtlasStepIdentity>();
export function validateAtlasAgentOperationAction(
  action: {
    packet: { operationId: string; registryId: string; workId: string };
    event: {
      kind: string;
      request?: unknown;
      input?: unknown;
      atlas?: unknown;
      nextSha256?: string;
      plannedReceipt?: unknown;
      agentOperation?: AtlasAgentOperationProof;
      agent?: unknown;
      managedImage?: unknown;
      generationCandidateId?: string;
    };
  },
  context: z.RefinementCtx,
) {
  const proof = action.event.agentOperation;
  if (!proof) return;
  const fail = () =>
    context.addIssue({
      code: 'custom',
      message: 'Native Atlas operation requires its exclusive actual producer and exact target.',
    });
  if (
    action.event.agent !== undefined ||
    action.event.managedImage !== undefined ||
    action.packet.registryId !== proof.parent.projectId ||
    action.packet.workId !== proof.parent.workId
  )
    return fail();
  const expectedId = `atlas-ai-op:${nativeSourceHash({ childOperation: proof.parent.operation, childLiveOccurrence: proof.parent.occurrence })}`;
  if (
    action.packet.operationId !== expectedId ||
    nativeSourceHash(proof.target.request) !== nativeSourceHash(action.event.request) ||
    proof.target.rawPreimageHash !== nativeSourceHash(action.event.atlas)
  )
    return fail();
  if (action.event.kind === 'generation') {
    if (
      proof.target.kind !== 'generation' ||
      nativeSourceHash(action.event.input) !== nativeSourceHash(proof.parent.acceptedInput)
    )
      fail();
  } else {
    if (!isRecord(action.event.request) || proof.target.kind === 'generation') return fail();
    const request = action.event.request,
      identity = request.kind === 'edit' ? request.command : request.identity;
    if (
      !isRecord(identity) ||
      !isRecord(identity.actor) ||
      identity.projectId !== proof.parent.projectId ||
      identity.operationId !== expectedId ||
      identity.actor.id !== proof.parent.actor ||
      identity.actor.kind !== 'ai' ||
      !('baseRevision' in proof.parent.acceptedInput) ||
      identity.baseRevision !== proof.parent.acceptedInput.baseRevision ||
      proof.target.nextSha256 !== action.event.nextSha256 ||
      proof.target.plannedReceiptHash !== nativeSourceHash(action.event.plannedReceipt) ||
      (proof.target.kind === 'adopt'
        ? action.event.generationCandidateId !== proof.target.candidateId
        : action.event.generationCandidateId !== undefined)
    )
      return fail();
    if (request.kind === 'edit') {
      const isDesign =
        identity.intent === 'design_revision' &&
        identity.eventRef === undefined &&
        identity.qualificationRef === undefined &&
        identity.sourceScope === undefined &&
        identity.storyPatches === undefined;
      const isStoryChange =
        identity.intent === 'story_change' &&
        identity.eventRef !== undefined &&
        identity.qualificationRef !== undefined &&
        Array.isArray(identity.storyPatches) &&
        identity.storyPatches.length > 0;
      if (!isDesign && !isStoryChange) fail();
    }
  }
}
export function readAtlasBusinessApproval(
  tx: BetterSqliteTransactionContext,
  deps: AtlasAgentDependencies,
  operation: PiNativeOperationRef,
  conversationId: string,
  toolId: 'atlas_edit' | 'atlas_operation',
) {
  assertWorkbenchInheritedEffect(tx, deps.runtime.authority, {
    ...operation,
    conversationId,
    workId: deps.workId,
    actor: deps.actor,
    effect: {
      taskId: operation.originalRequestId,
      toolId: toolId,
      targets: [{ domain: 'file', id: 'maps/atlas.json' }],
    },
  });
  const ancestry: unknown[] = [];
  let owner = {
    sessionId: operation.sessionId,
    conversationId,
    originalRequestId: operation.originalRequestId,
  };
  const seen = new Set<string>();
  for (let depth = 0; depth < 32; depth++) {
    requireAtlasOperation(!seen.has(owner.sessionId), 'business-parent-cycle');
    seen.add(owner.sessionId);
    const rows = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
      "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      deps.projectPath,
      owner.sessionId,
    );
    requireAtlasOperation(
      rows.length === 1 && rows[0].conversation_id === owner.conversationId,
      'business-parent-mismatch',
    );
    const state = deps.runtime.authority.readWorkbenchInTx(tx, owner.conversationId);
    ancestry.push({ owner, state, parent: rows[0].parent_business_id });
    if (state?.grant) break;
    requireAtlasOperation(rows[0].parent_business_id, 'explicit-author-approval-required');
    const parents = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      deps.projectPath,
      rows[0].parent_business_id,
    );
    requireAtlasOperation(parents.length === 1, 'business-parent-mismatch');
    const verdict = deps.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      parents[0].conversation_id,
      { actor: deps.actor, expectedProjectPath: deps.projectPath },
    );
    requireAtlasOperation(verdict.ok, 'business-authority-unavailable');
    const originalRequestId = readNativeWorkbenchTaskOrigin(
      tx,
      parents[0].conversation_id,
      verdict.binding,
    );
    requireAtlasOperation(
      typeof originalRequestId === 'string' && originalRequestId.length > 0,
      'business-authority-unavailable',
    );
    owner = {
      sessionId: rows[0].parent_business_id,
      conversationId: parents[0].conversation_id,
      originalRequestId,
    };
  }
  const state = deps.runtime.authority.readWorkbenchInTx(tx, owner.conversationId);
  requireAtlasOperation(
    state?.state === 'execution' &&
      state.grant &&
      state.grant.revokedAtMs === undefined &&
      state.workId === deps.workId &&
      state.sessionId === owner.sessionId,
    'explicit-author-approval-required',
  );
  const grant = state.grant;
  const question = authorEntry(
    tx,
    owner.conversationId,
    grant.questionEntryId,
    WORKBENCH_QUESTION_KIND,
    'workbench-question',
  );
  const answer = authorEntry(
    tx,
    owner.conversationId,
    grant.answerEntryId,
    WORKBENCH_ANSWER_KIND,
    'workbench-answer',
  );
  requireAtlasOperation(
    question.data.workId === deps.workId &&
      answer.data.workId === deps.workId &&
      question.data.sessionId === owner.sessionId &&
      answer.data.sessionId === owner.sessionId &&
      question.data.requestId === grant.questionId &&
      answer.data.questionId === grant.questionId &&
      answer.id > question.id &&
      answer.data.allow === true &&
      answer.data.text === grant.answerText &&
      nativeSourceHash(answer.data.scope) === nativeSourceHash(grant.scope),
    'author-answer-mismatch',
  );
  return {
    grantOwner: owner,
    approval: {
      revision: state.revision,
      questionEntryId: grant.questionEntryId,
      answerEntryId: grant.answerEntryId,
      stateHash: nativeSourceHash(state),
      questionHash: nativeSourceHash(question),
      answerHash: nativeSourceHash(answer),
    },
    ancestryHash: nativeSourceHash(ancestry),
  };
}
// biome-ignore format: keep compact port registration within god-file line budget
registerPiDurableHostPorts({ atlas: { requireAtlasOperation: requireAtlasOperation as never, readCurrentRootAtlasGate: readCurrentRootAtlasGate as never, readAtlasBusinessApproval: readAtlasBusinessApproval as never, atlasEnablingScope: atlasEnablingScope as never, readAtlasAcceptedProducer: readAtlasAcceptedProducer as never, readAtlasStepInTx: readAtlasStepInTx as never, atlasAcceptedCall: atlasAcceptedCall as never, armAtlasOperationGate: armAtlasOperationGate as never, atlasStepKeys: atlasStepKeys as never, isAtlasBootstrapOperationInput: isAtlasBootstrapOperationInput as never, atlasStepSchema } });
