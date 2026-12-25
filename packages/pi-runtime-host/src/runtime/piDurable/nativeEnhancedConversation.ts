import type { Context } from '@earendil-works/chord/context';
import { createHash } from 'node:crypto';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { ContextView, Conversation, EntryRecord } from '@earendil-works/pi-durable';
import type { PiNativeEnhancedGoalRef, PiNativeOperationRef } from '@closure/shared-contracts';
import type { Json } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { currentCommitSeq } from './hostFacts';
import { qualifyNativeOriginalAnswer } from './nativeOriginalRequestWitness';
import { isPlainObject } from './runBudget';

export type NativeEnhancedConversationData = { readonly content: string };

/** Returned only by the original host's synchronous exact-operation adjudication.
 * rootOperation is the actual persisted lineage root, not a caller's grant. */
export type NativeEnhancedConversationQualification = {
  readonly conversationId: string;
  readonly rootOperation: PiNativeOperationRef;
};
export type NativeEnhancedConversationDependencies = {
  readonly transactionSyncQueued: <T>(
    read: (tx: BetterSqliteTransactionContext) => T,
  ) => Promise<T>;
  readonly appendBeforeCommitHook: (
    hook: (tx: BetterSqliteTransactionContext) => void,
  ) => () => void;
  readonly qualifyInTx: (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
  ) => NativeEnhancedConversationQualification;
  /** Reads the actual host goal's completed=true, confirmed current candidate.
   * A committed Pi write alone must never release an answer to the next turn/UI. */
  readonly releasedCandidateInTx: (
    tx: BetterSqliteTransactionContext,
    ref: PiNativeEnhancedGoalRef,
  ) => string | undefined;
};
export type NativeEnhancedConversationReceipt = {
  readonly kind: 'native-enhanced-conversation-publication';
  readonly version: 1;
  readonly ref: PiNativeEnhancedGoalRef;
  readonly candidateSha256: string;
  readonly conversationId: string;
  readonly requestId: string;
  readonly submissionId: number;
  readonly entryId: number;
  readonly entrySha256: string;
};
export type NativeEnhancedConversationReadback =
  | { readonly status: 'confirmed'; readonly receipt: NativeEnhancedConversationReceipt }
  | { readonly status: 'unknown'; readonly cause?: unknown };
export type NativeEnhancedConversationPublishInput = {
  readonly ref: PiNativeEnhancedGoalRef;
  readonly data: NativeEnhancedConversationData;
  readonly candidateSha256: string;
  readonly previousReceipt?: NativeEnhancedConversationReceipt;
} /** Actual product assistant metadata; only text is allowed in the formal sink. */ & (
  | { readonly message: AssistantMessage; readonly publication?: never }
  /** An aggregate tool report has no provider assistant message. Its data-only
   * Pi write can settle while the original parent is awaiting the tool. */
  | { readonly publication: 'tool-report'; readonly message?: never }
);
export type NativeEnhancedConversationStaged = {
  readonly data: NativeEnhancedConversationData;
  readonly candidateSha256: string;
  readonly conversationId: string;
  readonly answerEntryId: number;
  /** The original answer's metadata with only its final text content. */
  readonly message: AssistantMessage;
};
export type NativeEnhancedConversationPrivateEntry = {
  readonly entryId: number;
  readonly kind: 'pi.assistant' | 'closure.enhanced-answer';
  readonly entrySha256: string;
  readonly modelSha256: string;
};
export type NativeEnhancedConversationVisibility = {
  readonly conversationId: string;
  readonly privateEntries: readonly NativeEnhancedConversationPrivateEntry[];
  readonly scopes: readonly NativeEnhancedConversationScope[];
  readonly publications: readonly {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly candidateSha256: string;
    readonly entryId?: number;
    readonly status: 'pending' | 'confirmed' | 'released';
  }[];
};
export type NativeEnhancedConversationScope = {
  readonly ref: PiNativeEnhancedGoalRef;
  readonly operation: PiNativeOperationRef;
  readonly conversationId: string;
  readonly requestId: string;
  readonly submissionId: number;
  readonly inputEntryId?: number;
  readonly taskIds: readonly number[];
  readonly entryIds: readonly number[];
  readonly status: 'pending' | 'confirmed';
};
export interface NativeEnhancedConversation {
  /** Invoke in the original input's native commit, after its actual submission
   * exists. A missing submission is never manufactured into an admission. */
  admitInTx(
    tx: BetterSqliteTransactionContext,
    input: { readonly ref: PiNativeEnhancedGoalRef; readonly operation: PiNativeOperationRef },
  ): NativeEnhancedConversationScope;
  /** The actual oneShot/child operation, not the goal's root locator. */
  stage(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly operation: PiNativeOperationRef;
  }): Promise<NativeEnhancedConversationStaged>;
  publish(
    input: NativeEnhancedConversationPublishInput,
    conversation: Conversation,
    context: Context,
  ): Promise<NativeEnhancedConversationReadback>;
  readPublication(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly candidateSha256: string;
    readonly receipt?: NativeEnhancedConversationReceipt;
  }): Promise<NativeEnhancedConversationReadback>;
  preparePublishedRevision(input: {
    readonly ref: PiNativeEnhancedGoalRef;
    readonly candidateSha256: string;
    readonly receipt: NativeEnhancedConversationReceipt;
  }): Promise<boolean>;
  readVisibility(input: {
    readonly operation: PiNativeOperationRef;
  }): Promise<NativeEnhancedConversationVisibility>;
  /** Original host view readers already hold the real conversation locator. Each
   * persisted scope is still requalified against its original native operation. */
  readConversationVisibility(conversationId: string): Promise<NativeEnhancedConversationVisibility>;
  /** Call only after draining the original Pi runtime's queued submissions. */
  release(): void;
}

/** Requires the actual Pi ContextView, including entry-aligned contributions.
 * A flat list of text-equal messages cannot establish private message identity. */
export type NativeEnhancedConversationContext = ContextView;
export type NativeEnhancedConversationMessages = readonly Message[];
export type NativeEnhancedConversationHistory = readonly EntryRecord[];

const STAGES = 'closure_pi_enhanced_conversation_stages';
const PUBLICATIONS = 'closure_pi_enhanced_conversation_publications';
const KIND = 'closure.enhanced-answer';
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const hash = (value: unknown): string => canonicalJsonHash(json(value));
const same = (a: unknown, b: unknown): boolean => hash(a) === hash(b);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const refuse = (reason: string): never => {
  throw new Error(`native-enhanced-conversation:${reason}`);
};
const goalKey = (ref: PiNativeEnhancedGoalRef) => hash(ref);
const operationKey = (operation: PiNativeOperationRef) => hash(operation);

type Stage = {
  version: 1;
  ref: PiNativeEnhancedGoalRef;
  operation: PiNativeOperationRef;
  conversationId: string;
  bindingSha256: string;
  submissionId: number;
  status: 'pending' | 'confirmed';
  generations: { taskId: number; identitySha256: string; origin: Json }[];
  witness?: {
    submissionSha256: string;
    inputSha256: string;
    taskSha256: string;
    entries: NativeEnhancedConversationPrivateEntry[];
  };
};
type Intent = NativeEnhancedConversationPublishInput & {
  conversationId: string;
  requestId: string;
  minCommitSeq: number;
};
type PublicationRow = {
  goal_key: string;
  candidate_sha256: string;
  conversation_id: string;
  request_id: string;
  intent_json: string;
  status: 'dispatching' | 'confirmed';
  receipt_json: string | null;
};

/** Host-private tables only; no SourceRef, model dispatch, budget, or effect executor. */
export function installNativeEnhancedConversationSchema(tx: BetterSqliteTransactionContext): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS ${STAGES} (
    goal_key TEXT NOT NULL, operation_key TEXT NOT NULL, conversation_id TEXT NOT NULL,
    submission_id INTEGER NOT NULL, stage_json TEXT NOT NULL,
    PRIMARY KEY(goal_key,operation_key), UNIQUE(conversation_id,submission_id));
    CREATE INDEX IF NOT EXISTS closure_pi_enhanced_conversation_stage_scope ON ${STAGES}(conversation_id);
    CREATE TABLE IF NOT EXISTS ${PUBLICATIONS} (
      goal_key TEXT NOT NULL, candidate_sha256 TEXT NOT NULL, conversation_id TEXT NOT NULL,
      request_id TEXT NOT NULL, intent_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('dispatching','confirmed')), receipt_json TEXT,
      PRIMARY KEY(goal_key,candidate_sha256), UNIQUE(conversation_id,request_id));`);
}

function record(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: unknown,
  conversationId: string,
): Record<string, unknown> {
  if (!positive(id)) return refuse(`${table}-identity-unavailable`);
  const value: unknown = JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );
  if (!isPlainObject(value) || value.id !== id || String(value.conversationId) !== conversationId)
    return refuse(`${table}-unavailable`);
  return value;
}
function submission(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  requestId: string,
): Record<string, unknown> | undefined {
  const row = tx.getSync<{ id: number; record: string }>(
    'SELECT id,record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(conversationId),
    requestId,
  );
  if (!row) return undefined;
  const value: unknown = JSON.parse(row.record);
  if (
    !isPlainObject(value) ||
    value.id !== row.id ||
    String(value.conversationId) !== conversationId ||
    value.requestId !== requestId
  )
    return refuse('submission-corrupt');
  return value;
}
const bindingHashCache = new Map<
  string,
  { conversationId: string; requestId: string; projectPath: string; hash: string }
>();
function bindingHash(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  operation: PiNativeOperationRef,
): string {
  const raw = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    conversationId,
    operation.originalRequestId,
  )?.binding_json;
  if (typeof raw !== 'string') return refuse('original-binding-unavailable');
  const rawKey = `${raw.length}:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
  const cached = bindingHashCache.get(rawKey);
  if (
    cached &&
    cached.requestId === operation.originalRequestId &&
    cached.conversationId === conversationId &&
    cached.projectPath === operation.projectPath
  ) {
    return cached.hash;
  }
  const value: unknown = JSON.parse(raw);
  if (
    !isPlainObject(value) ||
    value.requestId !== operation.originalRequestId ||
    String(value.conversationId) !== conversationId ||
    !isPlainObject(value.authority) ||
    value.authority.projectPath !== operation.projectPath
  )
    return refuse('original-binding-unavailable');
  const digest = canonicalJsonHash(value as Json);
  if (bindingHashCache.size >= 128) bindingHashCache.delete(bindingHashCache.keys().next().value!);
  bindingHashCache.set(rawKey, {
    conversationId,
    requestId: operation.originalRequestId,
    projectPath: operation.projectPath,
    hash: digest,
  });
  return digest;
}
function qualified(
  deps: NativeEnhancedConversationDependencies,
  tx: BetterSqliteTransactionContext,
  ref: PiNativeEnhancedGoalRef,
  operation = ref.operation,
) {
  const goal = deps.qualifyInTx(tx, ref.operation),
    actual = same(operation, ref.operation) ? goal : deps.qualifyInTx(tx, operation);
  if (
    !same(goal.rootOperation, actual.rootOperation) ||
    !/^[1-9][0-9]*$/.test(actual.conversationId) ||
    !/^[1-9][0-9]*$/.test(goal.conversationId)
  )
    return refuse('original-root-mismatch');
  return { goal, actual };
}
function readStage(
  tx: BetterSqliteTransactionContext,
  ref: PiNativeEnhancedGoalRef,
  operation: PiNativeOperationRef,
): Stage | undefined {
  const row = tx.getSync<{ stage_json: string }>(
    `SELECT stage_json FROM ${STAGES} WHERE goal_key=? AND operation_key=?`,
    goalKey(ref),
    operationKey(operation),
  );
  if (!row) return undefined;
  const stage = JSON.parse(row.stage_json) as Stage;
  if (
    stage.version !== 1 ||
    !same(stage.ref, ref) ||
    !same(stage.operation, operation) ||
    !['pending', 'confirmed'].includes(stage.status) ||
    !Array.isArray(stage.generations)
  )
    return refuse('stage-binding-corrupt');
  return stage;
}

function generationIdentity(task: Record<string, unknown>): string {
  return hash({
    id: task.id,
    conversationId: task.conversationId,
    kind: task.kind,
    version: task.version,
    input: task.input,
    ...(task.owner === undefined ? {} : { owner: task.owner }),
  });
}
function generationOrigin(
  stage: Stage,
  original: Record<string, unknown>,
  taskId: number,
  memo: unknown,
): memo is Json {
  if (
    !isPlainObject(memo) ||
    memo.version !== 1 ||
    String(memo.conversationId) !== stage.conversationId ||
    memo.taskId !== taskId
  )
    return false;
  if (memo.kind === 'generic') {
    if (!Array.isArray(memo.inputs) || !memo.inputs.includes(stage.submissionId)) return false;
    if (memo.inputs.length !== 1) return refuse('combined-input-unsupported');
    return true;
  }
  return (
    memo.requestId === stage.operation.originalRequestId &&
    memo.submissionId === stage.submissionId &&
    memo.inputEntryId === original.entry
  );
}
function stageFacts(tx: BetterSqliteTransactionContext, stage: Stage) {
  if (bindingHash(tx, stage.conversationId, stage.operation) !== stage.bindingSha256)
    return refuse('original-binding-changed');
  const original = submission(tx, stage.conversationId, stage.operation.originalRequestId);
  if (!original || original.type !== 'input' || original.id !== stage.submissionId)
    return refuse('original-submission-changed');
  const input =
    original.entry === undefined
      ? undefined
      : record(tx, 'entries', original.entry, stage.conversationId);
  const tasks = tx
    .allSync<{ record: string }>(
      'SELECT record FROM tasks WHERE conversation_id=?',
      Number(stage.conversationId),
    )
    .map((row) => JSON.parse(row.record) as Record<string, unknown>);
  const generations = new Map(stage.generations.map((witness) => [witness.taskId, witness]));
  for (const task of tasks) {
    if (task.kind !== 'pi.generation' || !positive(task.id) || !isPlainObject(task.memos)) continue;
    const origin = task.memos['closure.preparation-origin'];
    if (!generationOrigin(stage, original, task.id, origin)) continue;
    const witness = {
      taskId: task.id,
      identitySha256: generationIdentity(task),
      origin: clone(origin),
    };
    const prior = generations.get(task.id);
    if (prior && !same(prior, witness)) return refuse('stage-generation-changed');
    generations.set(task.id, witness);
  }
  if (
    positive(original.entry) &&
    tasks.some(
      (task) => task.kind === 'pi.generation' && positive(task.id) && !generations.has(task.id),
    ) &&
    tx.getSync("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_attempts'")
  ) {
    const attemptRows = tx.allSync<{ task_id: string | null; outcome_json: string | null }>(
      "SELECT task_id,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status!='denied'",
      stage.conversationId,
    );
    for (const row of attemptRows) {
      const taskId = Number(row.task_id);
      if (!positive(taskId) || generations.has(taskId)) continue;
      const task = tasks.find((item) => item.id === taskId);
      if (!task || task.kind !== 'pi.generation') continue;
      const facts: unknown = JSON.parse(row.outcome_json ?? 'null');
      if (!isPlainObject(facts)) continue;
      const nativeOrigin = isPlainObject(facts.nativeInputOrigin)
        ? facts.nativeInputOrigin
        : undefined;
      const workbenchOrigin = isPlainObject(facts.workbenchInputOrigin)
        ? facts.workbenchInputOrigin
        : undefined;
      const cliOrigin = isPlainObject(facts.cliInvocation) ? facts.cliInvocation : undefined;
      if (
        workbenchOrigin &&
        workbenchOrigin.originalRequestId === stage.operation.originalRequestId &&
        Array.isArray(workbenchOrigin.inputs) &&
        workbenchOrigin.inputs.length > 1
      ) {
        return refuse('combined-input-unsupported');
      }
      const matched = Boolean(
        (nativeOrigin &&
          String(nativeOrigin.conversationId) === stage.conversationId &&
          String(nativeOrigin.taskId) === String(taskId) &&
          nativeOrigin.requestId === stage.operation.originalRequestId &&
          Number(nativeOrigin.submissionId) === stage.submissionId &&
          Number(nativeOrigin.inputEntryId) === Number(original.entry)) ||
          (cliOrigin &&
            String(cliOrigin.taskId) === String(taskId) &&
            cliOrigin.originalRequestId === stage.operation.originalRequestId) ||
          (workbenchOrigin &&
            String(workbenchOrigin.conversationId) === stage.conversationId &&
            String(workbenchOrigin.taskId) === String(taskId) &&
            workbenchOrigin.originalRequestId === stage.operation.originalRequestId &&
            Array.isArray(workbenchOrigin.inputs) &&
            workbenchOrigin.inputs.length === 1 &&
            Number(
              (workbenchOrigin.inputs[0] as { submissionId?: unknown } | undefined)?.submissionId,
            ) === stage.submissionId),
      );
      if (!matched) continue;
      const fallbackOrigin: Json = {
        version: 1,
        conversationId: Number(stage.conversationId),
        taskId,
        submissionId: stage.submissionId,
        requestId: stage.operation.originalRequestId,
        inputEntryId: Number(original.entry),
      };
      if (generationOrigin(stage, original, taskId, fallbackOrigin)) {
        generations.set(taskId, {
          taskId,
          identitySha256: generationIdentity(task),
          origin: fallbackOrigin,
        });
      }
    }
  }
  const taskIds = new Set<number>();
  for (const witness of generations.values()) {
    const task = tasks.find((task) => task.id === witness.taskId);
    if (
      !task ||
      task.kind !== 'pi.generation' ||
      String(task.conversationId) !== stage.conversationId ||
      generationIdentity(task) !== witness.identitySha256 ||
      !generationOrigin(stage, original, witness.taskId, witness.origin)
    )
      return refuse('stage-generation-changed');
    taskIds.add(witness.taskId);
  }
  let answer: Record<string, unknown> | undefined, task: Record<string, unknown> | undefined;
  if (original.status === 'done') {
    answer = record(tx, 'entries', original.answer, stage.conversationId);
    task = record(tx, 'tasks', answer.byTaskId, stage.conversationId);
    qualifyNativeOriginalAnswer({
      conversationId: stage.conversationId,
      originalRequestId: stage.operation.originalRequestId,
      submission: original,
      answer,
      task,
    });
    if (task.kind !== 'pi.generation' || answer.kind !== 'pi.assistant')
      return refuse('original-generation-unavailable');
    // A combined steering run cannot be attributed to one independently staged answer.
    const siblings = tx
      .allSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=?',
        Number(stage.conversationId),
      )
      .map((row) => JSON.parse(row.record) as Record<string, unknown>)
      .filter((item) => item.type === 'input' && item.answer === answer!.id);
    if (siblings.length !== 1) return refuse('combined-input-unsupported');
    taskIds.add(task.id as number);
  }
  const entries =
    input === undefined
      ? []
      : tx
          .allSync<{ record: string }>(
            'SELECT record FROM entries WHERE conversation_id=? AND id>? ORDER BY id',
            Number(stage.conversationId),
            Number(input.id),
          )
          .map((row) => JSON.parse(row.record) as EntryRecord)
          .filter(
            (entry) =>
              entry.kind === 'pi.assistant' &&
              taskIds.has(Number(entry.byTaskId)) &&
              (answer === undefined || Number(entry.id) <= Number(answer.id)),
          );
  const privateEntries: NativeEnhancedConversationPrivateEntry[] = entries.map((entry) => ({
    entryId: Number(entry.id),
    kind: 'pi.assistant',
    entrySha256: hash(entry),
    modelSha256: hash(entry.model ?? []),
  }));
  const scope: NativeEnhancedConversationScope = {
    ref: stage.ref,
    operation: stage.operation,
    conversationId: stage.conversationId,
    requestId: stage.operation.originalRequestId,
    submissionId: stage.submissionId,
    ...(input === undefined ? {} : { inputEntryId: Number(input.id) }),
    taskIds: [...taskIds].sort((a, b) => a - b),
    entryIds: privateEntries.map((entry) => entry.entryId),
    status: stage.status,
  };
  if (stage.status === 'confirmed') {
    if (
      !answer ||
      !task ||
      !input ||
      !stage.witness ||
      !same(stage.witness, {
        submissionSha256: hash(original),
        inputSha256: hash(input),
        taskSha256: hash(task),
        entries: privateEntries,
      })
    )
      return refuse('stage-witness-changed');
  }
  return {
    original,
    input,
    answer,
    task,
    privateEntries,
    scope,
    generations: [...generations.values()].sort((a, b) => a.taskId - b.taskId),
  };
}
function finalAnswer(answer: Record<string, unknown>): AssistantMessage {
  if (!Array.isArray(answer.model) || answer.model.length !== 1)
    return refuse('answer-model-unavailable');
  const message = answer.model[0] as AssistantMessage;
  if (
    message.role !== 'assistant' ||
    !['stop', 'length'].includes(message.stopReason) ||
    !Array.isArray(message.content) ||
    message.content.some((part) => part.type === 'toolCall')
  )
    return refuse('answer-not-final');
  const { errorMessage: _privateError, ...metadata } = message;
  return clone({ ...metadata, content: message.content.filter((part) => part.type === 'text') });
}
function content(message: AssistantMessage): string {
  if (
    message.role !== 'assistant' ||
    !Array.isArray(message.content) ||
    message.content.some((part) => part.type !== 'text')
  )
    return refuse('formal-message-not-text');
  return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}
function draft(intent: Intent) {
  return {
    type: 'write' as const,
    requestId: intent.requestId,
    entry: {
      kind: KIND,
      ...(intent.publication === 'tool-report' ? {} : { model: [intent.message] }),
      data: json({
        version: 1,
        ref: intent.ref,
        candidateSha256: intent.candidateSha256,
        ...(intent.publication === 'tool-report'
          ? { publication: 'tool-report', content: intent.data.content }
          : {}),
        ...(intent.previousReceipt === undefined
          ? {}
          : { previousReceipt: intent.previousReceipt }),
      }),
    },
  };
}
function publicationRow(
  tx: BetterSqliteTransactionContext,
  ref: PiNativeEnhancedGoalRef,
  candidateSha256: string,
) {
  return tx.getSync<PublicationRow>(
    `SELECT * FROM ${PUBLICATIONS} WHERE goal_key=? AND candidate_sha256=?`,
    goalKey(ref),
    candidateSha256,
  );
}
function intentOf(row: PublicationRow): Intent {
  const intent = JSON.parse(row.intent_json) as Intent;
  if (
    goalKey(intent.ref) !== row.goal_key ||
    intent.candidateSha256 !== row.candidate_sha256 ||
    intent.conversationId !== row.conversation_id ||
    intent.requestId !== row.request_id ||
    !positive(intent.minCommitSeq) ||
    hash(intent.data) !== intent.candidateSha256 ||
    (intent.publication === 'tool-report'
      ? intent.message !== undefined
      : content(intent.message) !== intent.data.content)
  )
    return refuse('publication-intent-corrupt');
  return intent;
}
function nativeWrite(tx: BetterSqliteTransactionContext, intent: Intent) {
  const original = submission(tx, intent.conversationId, intent.requestId);
  if (!original || original.type !== 'write' || original.status !== 'done') return undefined;
  const entry = record(tx, 'entries', original.entry, intent.conversationId);
  const expected = draft(intent).entry;
  if (
    entry.kind !== KIND ||
    !same(entry.data, expected.data) ||
    !same(entry.model ?? [], expected.model ?? []) ||
    entry.edits !== undefined ||
    entry.head !== undefined
  )
    return refuse('formal-entry-conflict');
  const commit = tx.getSync<{ commit_seq: number }>(
    'SELECT commit_seq FROM entries WHERE id=?',
    Number(entry.id),
  );
  if (!commit || commit.commit_seq < intent.minCommitSeq) return refuse('formal-entry-not-new');
  const receipt: NativeEnhancedConversationReceipt = {
    kind: 'native-enhanced-conversation-publication',
    version: 1,
    ref: intent.ref,
    candidateSha256: intent.candidateSha256,
    conversationId: intent.conversationId,
    requestId: intent.requestId,
    submissionId: Number(original.id),
    entryId: Number(entry.id),
    entrySha256: hash(entry),
  };
  return { receipt, entry, commitSeq: commit.commit_seq };
}
function confirmed(
  tx: BetterSqliteTransactionContext,
  row: PublicationRow,
): NativeEnhancedConversationReceipt | undefined {
  const intent = intentOf(row);
  if (row.status !== 'confirmed' || row.receipt_json === null) return undefined;
  const actual = nativeWrite(tx, intent),
    receipt: unknown = JSON.parse(row.receipt_json);
  if (!actual || !same(actual.receipt, receipt)) return refuse('formal-receipt-changed');
  return actual.receipt;
}
function latest(tx: BetterSqliteTransactionContext, ref: PiNativeEnhancedGoalRef) {
  return tx.getSync<PublicationRow>(
    `SELECT * FROM ${PUBLICATIONS} WHERE goal_key=? ORDER BY rowid DESC LIMIT 1`,
    goalKey(ref),
  );
}
function previous(
  tx: BetterSqliteTransactionContext,
  intent: NativeEnhancedConversationPublishInput,
): void {
  const last = latest(tx, intent.ref);
  if (!last) {
    if (intent.previousReceipt !== undefined) return refuse('previous-receipt-unavailable');
    return;
  }
  const receipt = confirmed(tx, last);
  if (!receipt || intent.previousReceipt === undefined || !same(receipt, intent.previousReceipt))
    return refuse('previous-publication-mismatch');
}

export async function createNativeEnhancedConversation(
  deps: NativeEnhancedConversationDependencies,
): Promise<NativeEnhancedConversation> {
  const keyOf = (row: Pick<PublicationRow, 'goal_key' | 'candidate_sha256'>) =>
    `${row.goal_key}:${row.candidate_sha256}`;
  // This is an in-flight write observer, not an authorization cache. A cold
  // *done* write without its atomic marker is never armed/adopted by a later
  // unrelated transaction. Only an already queued native write can still commit.
  const armed = new Set(
    await deps.transactionSyncQueued((tx) => {
      installNativeEnhancedConversationSchema(tx);
      return tx
        .allSync<PublicationRow>(`SELECT * FROM ${PUBLICATIONS} WHERE status='dispatching'`)
        .flatMap((row) => {
          const intent = intentOf(row),
            actual = submission(tx, intent.conversationId, intent.requestId);
          return actual?.type === 'write' && actual.status === 'queued' ? [keyOf(row)] : [];
        });
    }),
  );
  let released = false;
  const assertOpen = () => {
    if (released) return refuse('released');
  };
  const detach = deps.appendBeforeCommitHook((tx) => {
    const seq = currentCommitSeq(tx);
    if (seq === undefined) return;
    for (const row of tx.allSync<PublicationRow>(
      `SELECT * FROM ${PUBLICATIONS} WHERE status='dispatching'`,
    )) {
      if (!armed.has(keyOf(row))) continue;
      const intent = intentOf(row),
        actual = nativeWrite(tx, intent);
      if (!actual || actual.commitSeq !== seq) continue;
      const { goal } = qualified(deps, tx, intent.ref);
      if (goal.conversationId !== intent.conversationId)
        return refuse('publication-conversation-changed');
      if (latest(tx, intent.ref)?.candidate_sha256 !== row.candidate_sha256)
        return refuse('publication-writer-changed');
      if (intent.previousReceipt !== undefined) {
        const prior = publicationRow(tx, intent.ref, intent.previousReceipt.candidateSha256);
        if (!prior || !same(confirmed(tx, prior), intent.previousReceipt))
          return refuse('previous-publication-changed');
      }
      // This marker and the real native write commit atomically. No later read
      // adopts a text-equal or formerly unbound native entry as a publication.
      tx.runSync(
        `UPDATE ${PUBLICATIONS} SET status='confirmed',receipt_json=? WHERE goal_key=? AND candidate_sha256=? AND status='dispatching'`,
        JSON.stringify(actual.receipt),
        row.goal_key,
        row.candidate_sha256,
      );
    }
  });
  const admitInTx: NativeEnhancedConversation['admitInTx'] = (tx, input) => {
    assertOpen();
    const { actual } = qualified(deps, tx, input.ref, input.operation);
    const existing = readStage(tx, input.ref, input.operation);
    if (existing) {
      const facts = stageFacts(tx, existing);
      if (existing.status === 'pending' && !same(existing.generations, facts.generations)) {
        existing.generations = facts.generations;
        tx.runSync(
          `UPDATE ${STAGES} SET stage_json=? WHERE goal_key=? AND operation_key=?`,
          JSON.stringify(existing),
          goalKey(input.ref),
          operationKey(input.operation),
        );
      }
      return facts.scope;
    }
    const original = submission(tx, actual.conversationId, input.operation.originalRequestId);
    if (!original || original.type !== 'input') return refuse('native-admission-unavailable');
    const stage: Stage = {
      version: 1,
      ...clone(input),
      conversationId: actual.conversationId,
      submissionId: Number(original.id),
      bindingSha256: bindingHash(tx, actual.conversationId, input.operation),
      status: 'pending',
      generations: [],
    };
    const facts = stageFacts(tx, stage);
    // Pi drops task memos when a generation becomes terminal. Capture the
    // actual qualified task origin while live, before its private text can lose
    // attribution at the following tool round or a cold restore.
    stage.generations = facts.generations;
    tx.runSync(
      `INSERT INTO ${STAGES}(goal_key,operation_key,conversation_id,submission_id,stage_json) VALUES(?,?,?,?,?)`,
      goalKey(input.ref),
      operationKey(input.operation),
      actual.conversationId,
      stage.submissionId,
      JSON.stringify(stage),
    );
    return facts.scope;
  };
  const readPublication: NativeEnhancedConversation['readPublication'] = (input) => {
    assertOpen();
    const frozen = clone(input);
    return deps.transactionSyncQueued((tx) => {
      const { goal } = qualified(deps, tx, frozen.ref);
      const row = publicationRow(tx, frozen.ref, frozen.candidateSha256);
      if (!row) return { status: 'unknown' };
      if (row.conversation_id !== goal.conversationId)
        return refuse('publication-conversation-changed');
      const receipt = confirmed(tx, row);
      if (!receipt) return { status: 'unknown' };
      if (frozen.receipt !== undefined && !same(frozen.receipt, receipt))
        return refuse('receipt-mismatch');
      return { status: 'confirmed', receipt };
    });
  };
  const visibilityInTx = (
    tx: BetterSqliteTransactionContext,
    conversationId: string,
  ): NativeEnhancedConversationVisibility => {
    if (!/^[1-9][0-9]*$/.test(conversationId)) return refuse('visibility-conversation-invalid');
    const entries = new Map<number, NativeEnhancedConversationPrivateEntry>(),
      scopes: NativeEnhancedConversationScope[] = [];
    for (const row of tx.allSync<{ stage_json: string }>(
      `SELECT stage_json FROM ${STAGES} WHERE conversation_id=? ORDER BY rowid`,
      conversationId,
    )) {
      const stage = JSON.parse(row.stage_json) as Stage;
      const { actual } = qualified(deps, tx, stage.ref, stage.operation);
      if (
        stage.conversationId !== conversationId ||
        actual.conversationId !== conversationId ||
        !same(readStage(tx, stage.ref, stage.operation), stage)
      )
        return refuse('visibility-stage-corrupt');
      const facts = stageFacts(tx, stage);
      scopes.push(facts.scope);
      for (const entry of facts.privateEntries) {
        const prior = entries.get(entry.entryId);
        if (prior && !same(prior, entry)) return refuse('visibility-entry-conflict');
        entries.set(entry.entryId, entry);
      }
    }
    const publications: NativeEnhancedConversationVisibility['publications'][number][] = [];
    for (const row of tx.allSync<PublicationRow>(
      `SELECT * FROM ${PUBLICATIONS} WHERE conversation_id=? ORDER BY rowid`,
      conversationId,
    )) {
      const intent = intentOf(row),
        { goal } = qualified(deps, tx, intent.ref);
      if (goal.conversationId !== conversationId) return refuse('publication-conversation-changed');
      const actual = nativeWrite(tx, intent),
        receipt = confirmed(tx, row);
      const released = deps.releasedCandidateInTx(tx, intent.ref);
      const visible = released === intent.candidateSha256;
      if (visible && (!receipt || latest(tx, intent.ref)?.candidate_sha256 !== released))
        return refuse('released-publication-unconfirmed');
      publications.push({
        ref: intent.ref,
        candidateSha256: intent.candidateSha256,
        ...(actual === undefined ? {} : { entryId: actual.receipt.entryId }),
        status: visible ? 'released' : receipt ? 'confirmed' : 'pending',
      });
      if (actual && !visible)
        entries.set(actual.receipt.entryId, {
          entryId: actual.receipt.entryId,
          kind: KIND,
          entrySha256: hash(actual.entry),
          modelSha256: hash(actual.entry.model ?? []),
        });
    }
    return {
      conversationId,
      privateEntries: [...entries.values()].sort((a, b) => a.entryId - b.entryId),
      scopes,
      publications,
    };
  };
  return {
    admitInTx,
    async stage(input) {
      assertOpen();
      const frozen = clone(input);
      return deps.transactionSyncQueued((tx) => {
        admitInTx(tx, frozen);
        const stage = readStage(tx, frozen.ref, frozen.operation)!;
        const facts = stageFacts(tx, stage);
        if (!facts.answer || !facts.task || !facts.input || facts.privateEntries.length === 0)
          return refuse('original-answer-unavailable');
        const message = finalAnswer(facts.answer),
          data = { content: content(message) };
        stage.status = 'confirmed';
        stage.witness = {
          submissionSha256: hash(facts.original),
          inputSha256: hash(facts.input),
          taskSha256: hash(facts.task),
          entries: facts.privateEntries,
        };
        tx.runSync(
          `UPDATE ${STAGES} SET stage_json=? WHERE goal_key=? AND operation_key=?`,
          JSON.stringify(stage),
          goalKey(frozen.ref),
          operationKey(frozen.operation),
        );
        return {
          data,
          candidateSha256: hash(data),
          message,
          conversationId: stage.conversationId,
          answerEntryId: Number(facts.answer.id),
        };
      });
    },
    async publish(input, conversation, context) {
      assertOpen();
      const frozen = clone(input);
      if (
        !isPlainObject(frozen.data) ||
        Object.keys(frozen.data).length !== 1 ||
        typeof frozen.data.content !== 'string' ||
        hash(frozen.data) !== frozen.candidateSha256 ||
        (frozen.publication === 'tool-report'
          ? frozen.message !== undefined
          : content(frozen.message) !== frozen.data.content ||
            !['stop', 'length'].includes(frozen.message.stopReason))
      )
        return refuse('candidate-message-mismatch');
      const prepared = await deps.transactionSyncQueued((tx) => {
        const { goal } = qualified(deps, tx, frozen.ref);
        if (goal.conversationId !== String(conversation.id))
          return refuse('publication-conversation-mismatch');
        const existing = publicationRow(tx, frozen.ref, frozen.candidateSha256);
        if (existing) {
          const intent = intentOf(existing);
          if (
            !same(
              {
                ...frozen,
                conversationId: intent.conversationId,
                requestId: intent.requestId,
                minCommitSeq: intent.minCommitSeq,
              },
              intent,
            )
          )
            return refuse('candidate-publication-conflict');
          const receipt = confirmed(tx, existing);
          return {
            intent,
            result: receipt
              ? { status: 'confirmed' as const, receipt }
              : { status: 'unknown' as const },
          };
        }
        previous(tx, frozen);
        const requestId = `closure-enhanced-answer:${goalKey(frozen.ref)}:${frozen.candidateSha256}`;
        if (submission(tx, goal.conversationId, requestId)) return refuse('unbound-write-exists');
        const minCommitSeq = tx.getSync<{ next_seq: number }>(
          'SELECT next_seq FROM durable_metadata WHERE singleton=1',
        )?.next_seq;
        if (!positive(minCommitSeq)) return refuse('commit-sequence-unavailable');
        const intent: Intent = {
          ...frozen,
          conversationId: goal.conversationId,
          requestId,
          minCommitSeq,
        };
        tx.runSync(
          `INSERT INTO ${PUBLICATIONS}(goal_key,candidate_sha256,conversation_id,request_id,intent_json,status) VALUES(?,?,?,?,?,'dispatching')`,
          goalKey(frozen.ref),
          frozen.candidateSha256,
          goal.conversationId,
          requestId,
          JSON.stringify(intent),
        );
        return { intent };
      });
      if (prepared.result) return prepared.result;
      armed.add(`${goalKey(frozen.ref)}:${frozen.candidateSha256}`);
      try {
        const submitted = await conversation.submit(draft(prepared.intent), context);
        // Model-bearing writes may be queued behind the original generation's
        // final boundary. Await that same submission; never submit another write.
        await submitted.wait(context);
        return await readPublication({ ref: frozen.ref, candidateSha256: frozen.candidateSha256 });
      } catch (cause) {
        // The I/O boundary has been crossed. Keep the durable dispatching row;
        // only an exact committed marker may turn this into a confirmed result.
        try {
          const result = await readPublication({
            ref: frozen.ref,
            candidateSha256: frozen.candidateSha256,
          });
          return result.status === 'confirmed' ? result : { status: 'unknown', cause };
        } catch (readbackCause) {
          return {
            status: 'unknown',
            cause: new AggregateError(
              [cause, readbackCause],
              'native-enhanced-conversation:publication-readback-unavailable',
            ),
          };
        }
      }
    },
    readPublication,
    async preparePublishedRevision(input) {
      assertOpen();
      const frozen = clone(input);
      return deps.transactionSyncQueued((tx) => {
        qualified(deps, tx, frozen.ref);
        const row = latest(tx, frozen.ref);
        if (!row || row.candidate_sha256 !== frozen.candidateSha256) return false;
        const receipt = confirmed(tx, row);
        return receipt !== undefined && same(receipt, frozen.receipt);
      });
    },
    async readVisibility(input) {
      assertOpen();
      const frozen = clone(input);
      return deps.transactionSyncQueued((tx) => {
        const owner = deps.qualifyInTx(tx, frozen.operation);
        return visibilityInTx(tx, owner.conversationId);
      });
    },
    readConversationVisibility(conversationId) {
      assertOpen();
      return deps.transactionSyncQueued((tx) => visibilityInTx(tx, conversationId));
    },
    release() {
      released = true;
      detach();
    },
  };
}

function privateIndex(visibility: NativeEnhancedConversationVisibility) {
  const entries = new Map<number, NativeEnhancedConversationPrivateEntry>();
  for (const entry of visibility.privateEntries) {
    if (entries.has(entry.entryId)) return refuse('visibility-duplicate-entry');
    entries.set(entry.entryId, entry);
  }
  return entries;
}
function checkPrivate(
  entry: EntryRecord,
  witness: NativeEnhancedConversationPrivateEntry,
  visibility: NativeEnhancedConversationVisibility,
): void {
  if (
    String(entry.conversationId) !== visibility.conversationId ||
    entry.kind !== witness.kind ||
    hash(entry) !== witness.entrySha256 ||
    hash(entry.model ?? []) !== witness.modelSha256
  )
    return refuse('private-entry-mismatch');
}
function toolOnly(message: Message): Message | undefined {
  if (message.role !== 'assistant') return refuse('private-message-not-assistant');
  const calls = message.content.filter((part) => part.type === 'toolCall');
  if (!calls.length) return undefined;
  const { errorMessage: _privateError, ...metadata } = message;
  return { ...metadata, content: calls };
}
function publicToolEntry(entry: EntryRecord): EntryRecord | undefined {
  const model = (entry.model ?? [])
    .map(toolOnly)
    .filter((message): message is Message => message !== undefined);
  if (!model.length) return undefined;
  // Drop the private application data as well as private text/thinking. Keep
  // actual entry/task identity and the original necessary native tool calls.
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    ...(entry.byTaskId === undefined ? {} : { byTaskId: entry.byTaskId }),
    model,
  };
}

/** Exact native entry IDs and canonical witnesses, never body-equality matching.
 * Ordinary entries and the host's completed, current formal write are retained. */
export function filterNativeEnhancedConversationHistory(
  entries: NativeEnhancedConversationHistory,
  visibility: NativeEnhancedConversationVisibility,
): EntryRecord[] {
  const index = privateIndex(visibility),
    result: EntryRecord[] = [];
  for (const entry of entries) {
    const witness = index.get(Number(entry.id));
    if (!witness) {
      result.push(entry);
      continue;
    }
    checkPrivate(entry, witness, visibility);
    const projected = publicToolEntry(entry);
    if (projected) result.push(projected);
  }
  return result;
}

/** Use the original ContextView in the same synchronous projection. The Pi view
 * preserves references from entry-aligned contributions through native tool
 * ordering. A cloned/rewritten flat request has lost that identity and is refused. */
export function filterNativeEnhancedConversationContext(
  view: NativeEnhancedConversationContext,
  visibility: NativeEnhancedConversationVisibility,
): ContextView {
  if (view.entries.length !== view.contributions.length)
    return refuse('context-contributions-misaligned');
  const index = privateIndex(visibility),
    identities = new Set<Message>(),
    replacements = new Map<Message, Message | undefined>();
  const entries: EntryRecord[] = [],
    contributions: (readonly Message[])[] = [];
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i],
      contribution = view.contributions[i],
      witness = index.get(Number(entry.id));
    for (const message of contribution) {
      if (identities.has(message)) return refuse('context-message-identity-ambiguous');
      identities.add(message);
    }
    if (!witness) {
      entries.push(entry);
      contributions.push(contribution);
      continue;
    }
    checkPrivate(entry, witness, visibility);
    if (entry.head !== undefined || entry.edits?.length)
      return refuse('private-context-edit-unsupported');
    for (const message of contribution) {
      if (!entry.model?.includes(message)) return refuse('private-contribution-replaced');
      replacements.set(message, toolOnly(message));
    }
    const projected = publicToolEntry(entry);
    if (projected) {
      entries.push(projected);
      contributions.push(
        contribution.flatMap((message) => {
          const replacement = replacements.get(message);
          return replacement === undefined ? [] : [replacement];
        }),
      );
    }
  }
  const messages: Message[] = [];
  for (let i = 0; i < view.messages.length; i++) {
    const message = view.messages[i];
    if (!identities.has(message)) return refuse('context-message-unattributed');
    if (!replacements.has(message)) {
      messages.push(message);
      continue;
    }
    const replacement = replacements.get(message);
    if (replacement === undefined) continue;
    if (replacement.role !== 'assistant') return refuse('private-message-not-assistant');
    const calls = replacement.content.filter((part) => part.type === 'toolCall');
    for (let j = 0; j < calls.length; j++) {
      const result = view.messages[i + j + 1];
      if (
        result?.role !== 'toolResult' ||
        result.toolCallId !== calls[j].id ||
        result.toolName !== calls[j].name ||
        !identities.has(result)
      )
        return refuse('private-tool-result-unavailable');
    }
    messages.push(replacement);
  }
  return { head: view.head, entries, contributions, messages };
}
