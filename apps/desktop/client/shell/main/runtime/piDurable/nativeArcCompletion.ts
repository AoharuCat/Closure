import type { NativeHttpPreparedInput } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { readNativeArcOwnerSourcesInTx } from './dialogueHost/readSelectors/detachedOwnerReaders';
import { ARC_RECIPE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { registerL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
export { ARC_RECIPE_REVISION };
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  arcBeatSchema,
  deriveArcSpan,
  resolveChapterIdForEpisode,
  nativeCompletedArcAuditLocatorSchema,
  type ArcAuditResult,
  type RecordArcAuditRequest,
  type PiNativeArcAuditRequest,
  type PiNativeCompletedArcAuditLocator,
  type PiNativeOperationRef,
  type PiNativePreparationWitness,
} from '@closure/shared-contracts';
import { parseArcAuditOutput } from '@closure/desktop-agent';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  nativeConsumedFileStateSchema,
  readNativeChapterProjectDocumentWithSha,
  nativeChapterSourceReadSchema,
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../nativeChapterSourceReceipt';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  parseNativeToolProducer,
  nativeToolSessionId,
  NATIVE_TOOL_PRODUCER_REVISION,
} from './nativeOperationTool';
import { adjudicateNativeAuthorityInTx } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  isBoundedReadonlyToolId,
  isChapterReadToolId,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  hasWholeChapterReadMetadata,
  queryRoleChapterReadOccurrences,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterReadHelpers';
import { readNativeBranchOrigin } from '@closure/pi-runtime-host/runtime/piDurable/nativeBranchOrigin';
import {
  qualifyNativeOriginalAnswer,
  qualifyNativeOriginalConsumedSystem,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  sourceRefSchema,
  type SourceRef,
} from '@closure/shared-contracts/contracts/source-lifecycle';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
const bytesHash = (value: string) => createHash('sha256').update(value).digest('hex');
const refuse = (reason: string): never => {
  throw new Error(`native-arc-${reason}`);
};
const operationSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    originalRequestId: z.string().min(1),
  })
  .strict();
export const arcLocatorSchema = nativeCompletedArcAuditLocatorSchema;
const requestSchema = z
  .object({
    auditKind: z.enum(['closure', 'stagnation']),
    arcRef: z.string().min(1),
    arcKind: z.enum(['volume', 'line', 'growth', 'unit']),
    span: z
      .object({
        fromEpisodeIndex: z.number().int().nonnegative(),
        toEpisodeIndex: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
const recipeSchema = z
  .object({
    version: z.literal(1),
    operation: operationSchema,
    request: requestSchema,
    work: z
      .object({
        namespace: z.literal('project'),
        workId: z.string().min(1),
        registryId: z.string().regex(/^\d{5,}$/),
      })
      .strict(),
    projectSource: z.lazy(() => nativeConsumedFileStateSchema),
    systemSha256: z.string(),
    taskSha256: z.string(),
    chapters: z
      .array(
        z
          .object({
            episodeId: z.string(),
            episodeIndex: z.number().int(),
            chapterId: z.string(),
            relativePath: z.string(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export type NativeArcRecipe = z.infer<typeof recipeSchema>;
export function captureNativeArcRecipe(input: {
  projectPath: string;
  operation: PiNativeOperationRef;
  role: string;
  request: PiNativeArcAuditRequest;
  systemPrompt: string;
  taskPrompt: string;
}): NativeArcRecipe {
  const request = requestSchema.parse(input.request);
  if (
    input.role !== 'review-judge' ||
    path.resolve(input.operation.projectPath) !== path.resolve(input.projectPath) ||
    (request.auditKind === 'closure') !==
      (request.arcKind === 'volume' || request.arcKind === 'unit')
  )
    return refuse('recipe-purpose');
  const identity = resolveProjectWorkIdentity(input.projectPath);
  if (!identity.ok) return refuse('work-unavailable');
  const original = readNativeChapterProjectDocumentWithSha(input.projectPath);
  const doc = original.doc;
  if (
    !isPlainObject(doc.meta) ||
    doc.meta.id !== identity.identity.workId ||
    !isPlainObject(doc.arc_registry)
  )
    return refuse('recipe-work');
  const beats = z.array(arcBeatSchema).parse(doc.arc_registry.beats);
  const own = beats.filter((beat) => beat.arcRef === request.arcRef);
  const span = deriveArcSpan(own, request.arcRef);
  if (
    !span ||
    hash(span) !== hash(request.span) ||
    own.some((beat) => beat.arcKind !== request.arcKind)
  )
    return refuse('recipe-span');
  const allEpisodes = z
    .array(z.object({ id: z.string(), index: z.number().int() }).passthrough())
    .parse(doc.episode_outlines);
  const episodes = allEpisodes
    .filter(
      (episode) => episode.index >= span.fromEpisodeIndex && episode.index <= span.toEpisodeIndex,
    )
    .sort((a, b) => a.index - b.index);
  if (
    !episodes.length ||
    episodes[0].index !== span.fromEpisodeIndex ||
    episodes.at(-1)!.index !== span.toEpisodeIndex ||
    new Set(episodes.map((episode) => episode.index)).size !== episodes.length
  )
    return refuse('recipe-chapter-span');
  const chapters = episodes.map((episode) => {
    const chapterId = resolveChapterIdForEpisode(
      allEpisodes,
      z
        .array(z.object({ id: z.string(), sort_order: z.number().optional() }).passthrough())
        .parse(isPlainObject(doc.novel) ? doc.novel.chapters : undefined),
      episode.id,
    );
    if (!chapterId) return refuse('recipe-chapter-mapping');
    return {
      episodeId: episode.id,
      episodeIndex: episode.index,
      chapterId,
      relativePath: `chapters/${chapterId}.md`,
    };
  });
  if (new Set(chapters.map((chapter) => chapter.chapterId)).size !== chapters.length)
    return refuse('recipe-chapter-ambiguous');
  return recipeSchema.parse({
    version: 1,
    operation: input.operation,
    request,
    work: identity.identity,
    projectSource: original.source,
    systemSha256: bytesHash(input.systemPrompt),
    taskSha256: bytesHash(input.taskPrompt),
    chapters,
  });
}
export function assertNativeArcRecipeCurrent(recipe: NativeArcRecipe): void {
  const identity = resolveProjectWorkIdentity(recipe.operation.projectPath);
  const current = readNativeChapterProjectDocumentWithSha(recipe.operation.projectPath);
  if (
    !identity.ok ||
    hash(identity.identity) !== hash(recipe.work) ||
    hash(current.source) !== hash(recipe.projectSource)
  )
    return refuse('recipe-source-changed');
}

interface Entry {
  id: number;
  conversationId: number;
  kind: string;
  byTaskId?: number;
  model?: Record<string, unknown>[];
}
interface Task {
  id: number;
  input?: { kind?: string; assistant?: number; callId?: string };
  owner?: number;
  conversationId: number;
  kind: string;
  abortRequested: boolean;
  state: {
    status: string;
    outcome?: { status: string; result?: { entryId?: number } };
    checkpoint?: { cutoff?: number };
  };
}
interface Binding {
  conversationId: string;
  requestId: string;
  authority: {
    actor: string;
    projectPath: string;
    role: string;
    inputRevision: number;
    cancelGeneration: number;
    revisions: Record<string, string>;
  };
}
function record<T>(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks' | 'submissions',
  id: number,
): T {
  const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id);
  if (!row) return refuse(`${table}-unavailable`);
  return JSON.parse(row.record) as T;
}
const entryText = (model: Record<string, unknown>) =>
  Array.isArray(model.content) &&
  model.content.every(
    (part) => isPlainObject(part) && part.type === 'text' && typeof part.text === 'string',
  )
    ? model.content.map((part) => (part as { text: string }).text).join('')
    : undefined;
const sourceMemberSchema = z
  .object({
    entryId: z.number().int().positive(),
    entrySha256: z.string(),
    toolTaskId: z.number().int().positive(),
    sourceMessageId: z.string(),
    callIndex: z.number().int().nonnegative(),
    callId: z.string(),
    occurrenceKey: z.string(),
    occurrenceSha256: z.string(),
    wireIndex: z.number().int().nonnegative(),
    outputSha256: z.string(),
    read: z.lazy(() => nativeChapterSourceReadSchema),
  })
  .strict();
const physicalSchema = z
  .object({
    version: z.literal(2),
    protocol: z.literal('openai-compatible'),
    bodySha256: z.string(),
    bodyBytes: z.number().int().nonnegative(),
    preparedInputSha256: z.string(),
    serializedMessagesSha256: z.string(),
    recipeSha256: z.string(),
    inputEntryId: z.number().int().positive(),
    members: z.array(sourceMemberSchema),
    completeMapping: z.boolean(),
  })
  .strict();
type PhysicalInput = z.infer<typeof physicalSchema>;

function arcSourceReader(
  tx: BetterSqliteTransactionContext,
  recipe: NativeArcRecipe,
  conversationId: string,
  requestId: string,
) {
  const rows = queryRoleChapterReadOccurrences(tx, conversationId, requestId, 'review-judge');
  const byTask = new Map<number | undefined, NativeChapterSourceOccurrenceRow[]>();
  for (const row of rows) {
    const authority = JSON.parse(row.authority_json ?? 'null');
    const producer = parseNativeToolProducer(authority?.revisions?.[NATIVE_TOOL_PRODUCER_REVISION]);
    byTask.set(producer.toolTaskId, [...(byTask.get(producer.toolTaskId) ?? []), row]);
  }
  type Source = {
    row: NativeChapterSourceOccurrenceRow;
    producer: ReturnType<typeof parseNativeToolProducer>;
    occurrence: NonNullable<ReturnType<typeof parseNativeToolProducer>['toolOccurrence']>;
    receipt: Extract<
      import('@closure/shared-contracts').PiNativeChapterSourceReceipt,
      { kind: 'native-chapter-source-read' }
    > & { read: z.infer<typeof nativeChapterSourceReadSchema> };
  };
  const cache = new Map<number, Source>();
  function read(entry: Entry): Source {
    const previous = cache.get(entry.id);
    if (previous) return previous;
    const selected = byTask.get(entry.byTaskId) ?? [];
    if (selected.length !== 1) return refuse('source-occurrence-ambiguous');
    const row = selected[0];
    const authority = JSON.parse(row.authority_json!);
    const producer = parseNativeToolProducer(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]);
    const task = record<Task>(tx, 'tasks', entry.byTaskId!);
    const occurrence = producer.toolOccurrence;
    if (
      !occurrence ||
      producer.role !== 'review-judge' ||
      !isChapterReadToolId(producer.toolId) ||
      producer.paramsHash !== row.params_hash ||
      producer.manifestRevision !== row.manifest_revision ||
      producer.conversationId !== conversationId ||
      producer.requestId !== requestId ||
      producer.toolTaskId !== task.id ||
      producer.generationTaskId !== task.owner ||
      String(task.conversationId) !== conversationId ||
      task.kind !== 'pi.tool' ||
      task.abortRequested ||
      task.state.status !== 'terminal' ||
      task.state.outcome?.status !== 'completed' ||
      task.state.outcome.result?.entryId !== entry.id ||
      nativeToolSessionId(producer) !== row.session_id ||
      hash(producer.operation) !== hash(recipe.operation)
    )
      return refuse('source-producer');
    const source = record<Entry>(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
    const assistant = source.model?.[0];
    const calls =
      assistant && Array.isArray(assistant.content)
        ? assistant.content.filter((item) => isPlainObject(item) && item.type === 'toolCall')
        : [];
    const call = calls[occurrence.callIndex];
    if (
      task.input?.kind !== 'model' ||
      task.input.assistant !== source.id ||
      task.input.callId !== occurrence.callId ||
      String(source.conversationId) !== conversationId ||
      source.byTaskId !== producer.generationTaskId ||
      !isPlainObject(call) ||
      call.id !== occurrence.callId ||
      call.name !== producer.toolId ||
      hash(call.arguments) !== producer.paramsHash
    )
      return refuse('source-call');
    const receipt = readNativeChapterSourceReceiptsInTx(tx, {
      operation: recipe.operation,
      actor: authority.actor,
      projectPath: recipe.operation.projectPath,
      sessionIds: [row.session_id],
      qualifyOccurrence: (candidate) => candidate.occurrence_key === row.occurrence_key,
    });
    if (
      receipt.length !== 1 ||
      receipt[0].kind !== 'native-chapter-source-read' ||
      receipt[0].read.version !== 2
    )
      return refuse('source-read-identity-unavailable');
    const value = {
      row,
      producer,
      occurrence,
      receipt: { ...receipt[0], read: nativeChapterSourceReadSchema.parse(receipt[0].read) },
    };
    cache.set(entry.id, value);
    return value;
  }
  return read;
}

function preparedMessagesInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  cutoff: number,
) {
  const rows = tx.allSync<{ id: number; record: string }>(
    'SELECT id,record FROM entries WHERE conversation_id=? AND id<=? ORDER BY id LIMIT 129',
    Number(conversationId),
    cutoff,
  );
  if (rows.length > 128) return refuse('physical-prepared-window');
  const entries = rows.map((row) => {
    const entry = JSON.parse(row.record) as Entry & { head?: unknown; edits?: unknown[] };
    if (
      entry.id !== row.id ||
      String(entry.conversationId) !== conversationId ||
      entry.head !== undefined ||
      (entry.edits !== undefined && (!Array.isArray(entry.edits) || entry.edits.length !== 0))
    )
      return refuse('physical-prepared-context-unsupported');
    return entry;
  });
  // The admitted native harness/context deriveRange contract, restricted to Arc's
  // existing no-head/no-edit input: exclude failed assistants, order each call's
  // results, then lead with the original baseline SYSTEM (not entry chronology).
  const messages = entries.flatMap((entry) =>
    (entry.model ?? []).filter(
      (message) =>
        message.role !== 'assistant' ||
        !['aborted', 'error', 'deferred'].includes(String(message.stopReason)),
    ),
  );
  const ordered: Record<string, unknown>[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === 'toolResult') continue;
    ordered.push(message);
    if (message.role !== 'assistant') continue;
    const calls = Array.isArray(message.content)
      ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
      : [];
    const results = new Map<unknown, Record<string, unknown>>();
    for (
      let next = index + 1;
      next < messages.length && messages[next].role !== 'assistant';
      next++
    ) {
      const candidate = messages[next];
      if (candidate.role === 'toolResult' && !results.has(candidate.toolCallId))
        results.set(candidate.toolCallId, candidate);
    }
    for (const call of calls) {
      const result = results.get(call.id);
      // Native synthesizes an error for a missing result. That is not a delivered
      // original chapter member, so this Arc-only qualification stays unavailable.
      if (!result) return refuse('physical-prepared-result-unavailable');
      ordered.push(result);
    }
  }
  const baseline = entries
    .find((entry) => entry.kind === 'pi.system')
    ?.model?.find((message) => message.role === 'system');
  const systemIndex = ordered.findIndex((message) => message.role === 'system');
  if (systemIndex <= 0) return ordered;
  const system = ordered[systemIndex];
  if (
    system !== baseline &&
    ordered.slice(0, systemIndex).some((message) => message.role !== 'user')
  )
    return ordered;
  return [system, ...ordered.slice(0, systemIndex), ...ordered.slice(systemIndex + 1)];
}

/** Only the final real HTTP transport invokes this in its original admitted attempt. */
export function recordArcHttpInputInTx(
  tx: BetterSqliteTransactionContext,
  witness: PiNativePreparationWitness,
  protocol: string,
  body: string,
  prepared: NativeHttpPreparedInput,
): void {
  const attempt = tx.getSync<{
    status: string;
    conversation_id: string;
    task_id: string;
    cutoff: string;
    outcome_json: string;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', witness.attemptId);
  if (
    !attempt ||
    attempt.status !== 'dispatching' ||
    attempt.conversation_id !== witness.conversationId ||
    attempt.task_id !== witness.taskId
  )
    return refuse('physical-attempt');
  const outcome = JSON.parse(attempt.outcome_json);
  const origin = outcome.nativeInputOrigin;
  if (!origin) return;
  const bindingRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    witness.conversationId,
    origin.requestId,
  );
  const binding = bindingRow ? (JSON.parse(bindingRow.binding_json) as Binding) : undefined;
  const text = binding?.authority.revisions[ARC_RECIPE_REVISION];
  if (!text || protocol !== 'openai-compatible') return;
  const recipe = recipeSchema.parse(JSON.parse(text));
  assertNativeArcRecipeCurrent(recipe);
  const request = z
    .object({ model: z.string(), messages: z.array(z.record(z.string(), z.unknown())) })
    .parse(JSON.parse(body));
  const generation = record<Task>(tx, 'tasks', Number(witness.taskId));
  const cutoff = generation.state.checkpoint?.cutoff;
  if (!Number.isSafeInteger(cutoff)) return refuse('physical-cutoff');
  const originalMessages = preparedMessagesInTx(tx, witness.conversationId, cutoff!);
  if (hash(originalMessages) !== hash(prepared.messages))
    return refuse('physical-native-prepared-input-mismatch');
  if (hash(request.messages) !== hash(prepared.serializedMessages))
    return refuse('physical-transmitted-input-mismatch');
  const readSource = arcSourceReader(tx, recipe, witness.conversationId, origin.requestId);
  const entries = tx.allSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id=? AND id>? AND id<=? ORDER BY id',
    Number(witness.conversationId),
    origin.inputEntryId,
    cutoff!,
  );
  const inputEntries = entries.map((row) => JSON.parse(row.record) as Entry);
  const members: PhysicalInput['members'] = [];
  let completeMapping = true;
  for (const [wireIndex, wire] of request.messages.entries()) {
    if (wire.role !== 'tool') continue;
    const matches = inputEntries.filter(
      (entry) =>
        entry.kind === 'pi.tool-result' &&
        entry.model?.length === 1 &&
        entry.model[0].role === 'toolResult' &&
        entry.model[0].toolCallId === wire.tool_call_id,
    );
    if (matches.length !== 1 || typeof wire.content !== 'string') {
      completeMapping = false;
      continue;
    }
    const entry = matches[0];
    const model = entry.model![0];
    if (model.isError !== false || entryText(model) !== wire.content) {
      completeMapping = false;
      continue;
    }
    if (typeof model.toolName !== 'string' || !isChapterReadToolId(model.toolName)) {
      if (typeof model.toolName !== 'string' || !isBoundedReadonlyToolId(model.toolName))
        completeMapping = false;
      continue;
    }
    const source = readSource(entry);
    if (
      source.receipt.read.range !== undefined ||
      !hasWholeChapterReadMetadata(source.row.result_json) ||
      source.receipt.delivered.sha256 !== bytesHash(wire.content)
    ) {
      completeMapping = false;
      continue;
    }
    members.push({
      entryId: entry.id,
      entrySha256: hash(entry),
      toolTaskId: entry.byTaskId!,
      sourceMessageId: source.occurrence.sourceMessageId,
      callIndex: source.occurrence.callIndex,
      callId: source.occurrence.callId,
      occurrenceKey: source.row.occurrence_key,
      occurrenceSha256: hash(source.row),
      wireIndex,
      outputSha256: bytesHash(wire.content),
      read: source.receipt.read,
    });
  }
  if (new Set(members.map((member) => member.callId)).size !== members.length)
    completeMapping = false;
  const physical: PhysicalInput = {
    version: 2,
    protocol: 'openai-compatible',
    bodySha256: bytesHash(body),
    bodyBytes: Buffer.byteLength(body),
    preparedInputSha256: hash(originalMessages),
    serializedMessagesSha256: hash(request.messages),
    recipeSha256: hash(recipe),
    inputEntryId: origin.inputEntryId,
    members,
    completeMapping,
  };
  // A second physical request cannot replace the first fact under the same attempt.
  if (outcome.arcPhysicalInput !== undefined) return refuse('physical-attempt-reused');
  tx.runSync(
    'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
    JSON.stringify({ ...outcome, arcPhysicalInput: physical }),
    witness.attemptId,
  );
}

interface Submission {
  id: number;
  type: string;
  status: string;
  conversationId: number;
  requestId: string;
  entry: number;
  answer?: number;
}
interface AuthorityRow {
  actor: string;
  project_path: string;
  role: string;
  cancelled: number;
  cancel_generation: number;
  input_revision: number;
  revisions_json: string;
}
function assertBoundAuthority(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  binding: Binding,
  work: NativeArcRecipe['work'],
): void {
  const verdict = adjudicateNativeAuthorityInTx(tx, 'conversation', conversationId, {
    actor: binding.authority.actor,
    expectedProjectPath: binding.authority.projectPath,
    expectedInputRevision: binding.authority.inputRevision,
    expectedOwnerScope: {
      kind: 'project',
      projectPath: binding.authority.projectPath,
      workId: work.workId,
      registryId: work.registryId,
    },
  });
  if (!verdict.ok) return refuse(`authority-${verdict.code}`);
  const row = tx.getSync<AuthorityRow>(
    "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    conversationId,
  );
  const frozen = binding.authority;
  if (
    !row ||
    row.cancelled ||
    row.actor !== frozen.actor ||
    row.project_path !== frozen.projectPath ||
    (row.role ?? undefined) !== frozen.role ||
    row.cancel_generation !== frozen.cancelGeneration ||
    row.input_revision !== frozen.inputRevision
  )
    return refuse('authority-changed');
  const revisions = JSON.parse(row.revisions_json);
  for (const [key, value] of Object.entries(frozen.revisions))
    if (revisions[key] !== value) return refuse('authority-recipe-changed');
}

export function readNativeCompletedArcAuditInTx(
  tx: BetterSqliteTransactionContext,
  raw: PiNativeCompletedArcAuditLocator,
) {
  const locator = arcLocatorSchema.parse(raw);
  const maps = tx.allSync<{ conversation_id: string; project_path: string; business_id: string }>(
    "SELECT * FROM closure_pi_session_map WHERE conversation_id=? AND map_kind='child'",
    locator.conversationId,
  );
  if (maps.length !== 1 || maps[0].project_path !== locator.operation.projectPath)
    return refuse('child-map');
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    locator.conversationId,
    locator.requestId,
  );
  if (!row) return refuse('binding-unavailable');
  const binding = JSON.parse(row.binding_json) as Binding;
  const recipe = recipeSchema.parse(
    JSON.parse(binding.authority.revisions[ARC_RECIPE_REVISION] ?? 'null'),
  );
  if (
    hash(recipe.operation) !== hash(locator.operation) ||
    binding.authority.role !== 'arc-audit-agent'
  )
    return refuse('operation-role');
  assertBoundAuthority(tx, locator.conversationId, binding, recipe.work);
  const origin = JSON.parse(binding.authority.revisions['closure.operation-origin'] ?? 'null');
  if (
    origin?.kind !== 'operation' ||
    origin.role !== 'review-judge' ||
    hash(origin.operation) !== hash(locator.operation)
  )
    return refuse('operation-origin');
  const roots = tx.allSync<{ conversation_id: string }>(
    'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
    locator.operation.projectPath,
    locator.operation.sessionId,
  );
  if (roots.length !== 1) return refuse('operation-map');
  const rootRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    roots[0].conversation_id,
    locator.operation.originalRequestId,
  );
  if (!rootRow) return refuse('operation-binding');
  const root = JSON.parse(rootRow.binding_json) as Binding;
  assertBoundAuthority(tx, roots[0].conversation_id, root, recipe.work);
  const operation = parseNativeOperationSnapshot(root.authority.revisions['closure.operation']);
  const seenParents = new Set<string>();
  let parent = operation.parentOperation?.operation;
  while (parent) {
    const key = hash(parent);
    if (seenParents.has(key) || seenParents.size >= 64)
      return refuse('retained-ancestry-ambiguous');
    seenParents.add(key);
    const maps = tx.allSync<{ conversation_id: string }>(
      'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
      parent.projectPath,
      parent.sessionId,
    );
    if (maps.length !== 1 || parent.projectPath !== locator.operation.projectPath)
      return refuse('retained-ancestry-map');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      parent.originalRequestId,
    );
    if (!row) return refuse('retained-ancestry-binding');
    const binding = JSON.parse(row.binding_json) as Binding;
    assertBoundAuthority(tx, maps[0].conversation_id, binding, recipe.work);
    parent = parseNativeOperationSnapshot(binding.authority.revisions['closure.operation'])
      .parentOperation?.operation;
  }
  if (
    operation.sessionId !== locator.operation.sessionId ||
    operation.originalRequestId !== locator.operation.originalRequestId ||
    !operation.roles?.['review-judge']
  )
    return refuse('operation-snapshot');
  const submissionRow = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(locator.conversationId),
    locator.requestId,
  );
  if (!submissionRow) return refuse('submission-unavailable');
  const submission = JSON.parse(submissionRow.record) as Submission;
  const answer = record<Entry>(tx, 'entries', Number(locator.answerEntryId));
  const task = record<Task>(tx, 'tasks', answer.byTaskId!);
  qualifyNativeOriginalAnswer({
    conversationId: locator.conversationId,
    originalRequestId: locator.requestId,
    submission,
    answer,
    task,
  });
  if (
    answer.kind !== 'pi.assistant' ||
    answer.model?.length !== 1 ||
    answer.model[0].stopReason !== 'stop'
  )
    return refuse('answer-incomplete');
  readNativeBranchOrigin(tx, {
    projectPath: locator.operation.projectPath,
    actor: binding.authority.actor,
    conversationId: locator.conversationId,
    entryId: locator.answerEntryId,
  });
  const input = record<Entry>(tx, 'entries', submission.entry);
  if (
    input.model?.length !== 1 ||
    input.model[0].role !== 'user' ||
    typeof input.model[0].content !== 'string' ||
    bytesHash(input.model[0].content) !== recipe.taskSha256
  )
    return refuse('original-task-changed');
  const attempts = tx.allSync<{
    attempt_id: string;
    status: string;
    outcome_json: string;
    phase: string;
    task_id: string;
    cutoff: string | null;
  }>(
    "SELECT * FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status!='denied' ORDER BY rowid",
    locator.conversationId,
  );
  if (!attempts.length || attempts.length > 128) return refuse('attempt-window');
  qualifyNativeOriginalConsumedSystem(tx, {
    conversationId: locator.conversationId,
    submission,
    answer,
    attempts,
    systemSha256: recipe.systemSha256,
    toolContext: true,
  });
  const readSource = arcSourceReader(tx, recipe, locator.conversationId, locator.requestId);
  const members: PhysicalInput['members'] = [];
  for (const attempt of attempts) {
    const generation = record<Task>(tx, 'tasks', Number(attempt.task_id));
    if (
      generation.kind !== 'pi.generation' ||
      generation.abortRequested ||
      generation.state.status !== 'terminal' ||
      generation.state.outcome?.status !== 'completed' ||
      !generation.state.outcome.result?.entryId
    )
      return refuse('attempt-generation-unsettled');
    const produced = record<Entry>(tx, 'entries', generation.state.outcome.result.entryId);
    if (
      produced.kind !== 'pi.assistant' ||
      produced.byTaskId !== generation.id ||
      String(produced.conversationId) !== locator.conversationId ||
      produced.id > answer.id
    )
      return refuse('attempt-generation-foreign');
    readNativeBranchOrigin(tx, {
      projectPath: locator.operation.projectPath,
      actor: binding.authority.actor,
      conversationId: locator.conversationId,
      entryId: String(produced.id),
    });
    const outcome = JSON.parse(attempt.outcome_json);
    const physical = physicalSchema.parse(outcome.arcPhysicalInput);
    if (
      attempt.status !== 'settled' ||
      !physical.completeMapping ||
      physical.preparedInputSha256 !==
        hash(preparedMessagesInTx(tx, locator.conversationId, Number(attempt.cutoff))) ||
      physical.recipeSha256 !== hash(recipe) ||
      physical.inputEntryId !== input.id ||
      outcome.nativeInputOrigin?.bindingHash !== hash(binding) ||
      outcome.nativeInputOrigin?.inputEntryHash !== hash(input)
    )
      return refuse('physical-input-unqualified');
    for (const member of physical.members) {
      const entry = record<Entry>(tx, 'entries', member.entryId);
      if (
        entry.id <= input.id ||
        entry.id >= answer.id ||
        String(entry.conversationId) !== locator.conversationId ||
        hash(entry) !== member.entrySha256
      )
        return refuse('member-entry-changed');
      readNativeBranchOrigin(tx, {
        projectPath: locator.operation.projectPath,
        actor: binding.authority.actor,
        conversationId: locator.conversationId,
        entryId: String(entry.id),
      });
      const source = readSource(entry);
      if (
        hash(source.row) !== member.occurrenceSha256 ||
        source.occurrence.callId !== member.callId ||
        hash(source.receipt.read) !== hash(member.read)
      )
        return refuse('member-replaced');
      members.push(member);
    }
  }
  const sourceRefs: SourceRef[] = [];
  for (const chapter of recipe.chapters) {
    if (
      !members.some(
        (member) =>
          member.read.chapterId === chapter.chapterId &&
          member.read.relativePath === chapter.relativePath &&
          member.read.range === undefined,
      )
    )
      return refuse('whole-span-incomplete');
  }
  // Revalidate every actually delivered member, including any read outside the requested span.
  const reads = new Map<string, PhysicalInput['members'][number]['read']>();
  for (const member of members) {
    const read = member.read;
    if (read.version !== 2 || read.range !== undefined)
      return refuse('source-identity-unavailable');
    const previous = reads.get(read.relativePath);
    if (previous && hash(previous) !== hash(read)) return refuse('member-source-inconsistent');
    const current = readNativeConsumedFile(
      path.join(locator.operation.projectPath, read.relativePath),
      locator.operation.projectPath,
    );
    if (hash(current.source) !== hash(read.source)) return refuse('chapter-source-changed');
    reads.set(read.relativePath, read);
  }
  for (const read of reads.values())
    sourceRefs.push(
      sourceRefSchema.parse({
        work: recipe.work,
        domain: 'chapter-file',
        sourceId: read.chapterId,
        clock: 'chapter-file-sha',
        revision: read.sha256,
        contentHash: read.sha256,
      }),
    );
  assertNativeArcRecipeCurrent(recipe);
  readNativeArcOwnerSourcesInTx(
    tx,
    {
      operation: locator.operation,
      conversationId: locator.conversationId,
      requestId: locator.requestId,
      sessionId: maps[0].business_id,
    },
    binding.authority.actor,
  );
  const content = entryText(answer.model[0]);
  if (content === undefined) return refuse('answer-content');
  const result = parseArcAuditOutput(content, recipe.request);
  if (!result || result.degraded) return refuse('answer-parse');
  const witness = {
    version: 1 as const,
    locator,
    recipeSha256: hash(recipe),
    inputSha256: hash(input),
    answerSha256: hash(answer),
    bindingSha256: hash(binding),
    attemptsSha256: hash(attempts),
    sourceRefs,
    recipe,
  };
  return { result, auditKind: recipe.request.auditKind, witness, witnessSha256: hash(witness) };
}

/** A synchronous readonly replay is usable at both registry transaction bookends and after host close. */
export function readNativeCompletedArcAudit(locator: PiNativeCompletedArcAuditLocator) {
  const parsed = arcLocatorSchema.parse(locator);
  return withNativeReadonlySnapshot(parsed.operation.projectPath, (tx, storage) => {
    const completed = readNativeCompletedArcAuditInTx(tx, parsed);
    const witness = { ...completed.witness, storage };
    return { ...completed, witness, witnessSha256: hash(witness) };
  });
}

export interface NativeArcSummaryEnvelope {
  kind: 'native-arc-audit';
  version: 1;
  result: ReturnType<typeof readNativeCompletedArcAudit>['result'];
  witness: ReturnType<typeof readNativeCompletedArcAudit>['witness'];
  witnessSha256: string;
}
export function qualifyNativeArcEnvelope(
  raw: unknown,
): { envelope: NativeArcSummaryEnvelope; current: boolean } | undefined {
  if (
    !isPlainObject(raw) ||
    raw.kind !== 'native-arc-audit' ||
    raw.version !== 1 ||
    !isPlainObject(raw.witness)
  )
    return undefined;
  try {
    const original = readNativeCompletedArcAudit(arcLocatorSchema.parse(raw.witness.locator));
    return {
      envelope: raw as unknown as NativeArcSummaryEnvelope,
      current:
        raw.witnessSha256 === original.witnessSha256 &&
        hash(raw.witness) === original.witnessSha256 &&
        hash(raw.result) === hash(original.result),
    };
  } catch {
    return { envelope: raw as unknown as NativeArcSummaryEnvelope, current: false };
  }
}
export function assertNativeArcPublicationTarget(
  completed: { auditKind: 'closure' | 'stagnation'; result: ArcAuditResult },
  request: Pick<RecordArcAuditRequest, 'auditKind' | 'result'>,
): void {
  if (
    completed.auditKind !== request.auditKind ||
    completed.result.arcRef !== request.result.arcRef ||
    completed.result.arcKind !== request.result.arcKind ||
    hash(completed.result.span) !== hash(request.result.span)
  )
    return refuse('publication-target-mismatch');
}
registerDbRuntimePorts({ qualifyNativeArcEnvelope: qualifyNativeArcEnvelope as never });
registerL3RuntimePorts({
  piDurableHttpInputObservers: {
    recordArcHttpInputInTx: (tx, witness, protocol, body, prepared) =>
      recordArcHttpInputInTx(tx as never, witness, protocol, body, prepared as never),
  },
});
