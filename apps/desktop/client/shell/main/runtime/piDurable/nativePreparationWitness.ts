import {
  externalTargetMatchesSelection,
  isRetiredExternalInvocation,
} from './externalInvocationFacts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  PiInvocationCarrier,
  PiNativePreparationWitness,
  ModelRef,
  PiAttemptRunBudgetResolution,
  GenerationUsage,
} from '@closure/shared-contracts';
import { cliObservedBudgetSchema } from '@closure/shared-contracts';
import { isPlainObject, readRunBudgetFromBindingJson } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { ClosurePiAuthority } from './authority';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { PiNativePhysicalModelOperands } from '@closure/shared-contracts';
import type { NativeToolImageCarrierDelivery } from './nativeToolImageDelivery';
import { realKeyIdOf } from './providerIdentity';
import {
  collectQualifiedLocationUnsupportedRetryPriors,
  verifyStockHttpRetryRows,
} from './modelsLocationRetry';
import { dispatchGenerationCallRecord, type GenerationCallRecord } from '@closure/model-protocols';
import {
  nativeModelBillableUsage,
  nativeModelBudgetActual,
  prepareNativeModelPriceSettlement,
  type NativeModelBudgetReceipt,
} from './nativeModelBudget';
import type { ModelAttemptSettlement } from './gatewayServices';

/** The existing physical owner holds this receipt until its original settle.
 * It neither admits calls nor resolves prices or credentials. */
export function createNativePhysicalCallAccounting(
  attemptId: string,
  receipt?: NativeModelBudgetReceipt,
) {
  let dispatchedAt: number | undefined;
  let record: GenerationCallRecord | undefined;
  let observed: GenerationUsage | undefined;
  let finalized: GenerationUsage | undefined;
  let flushed = false;
  return {
    claimDispatch(target: Pick<GenerationCallRecord, 'protocol' | 'keyId' | 'modelId'>): void {
      if (dispatchedAt !== undefined)
        throw new Error('native-model-budget: physical-attempt-reuse');
      if (
        receipt &&
        (target.protocol !== receipt.snapshot.protocol ||
          target.keyId !== receipt.snapshot.modelRef.keyId ||
          target.modelId !== receipt.snapshot.modelRef.modelId)
      )
        throw new Error('native-model-budget: frozen-target-mismatch');
      dispatchedAt = Date.now();
    },
    /** finalUsage contains only counters certified by a terminal provider receipt. */
    record(
      value: GenerationCallRecord,
      usage: GenerationUsage | undefined,
      finalUsage?: GenerationUsage,
    ): void {
      if (dispatchedAt === undefined) return; // Admission/preparation failures perform no physical I/O.
      if (record !== undefined) throw new Error('native-model-budget: physical-record-reuse');
      observed = usage;
      finalized = finalUsage;
      record = {
        ...value,
        ts: dispatchedAt,
        latencyMs: Math.max(0, Date.now() - dispatchedAt),
        budgetAttemptId: attemptId,
        ...(value.success ? {} : { errorMessage: 'Native model attempt failed.' }),
      };
    },
    settlementFields(): Pick<
      ModelAttemptSettlement,
      'budgetActual' | 'priceCalculated' | 'usageFinal'
    > {
      if (!receipt || dispatchedAt === undefined) return {};
      // Cumulative stream observations remain raw usage. Only a provider's final
      // receipt may consume the held cost; presence of counters is insufficient.
      const actual = nativeModelBudgetActual(finalized, receipt.facts);
      const usage = nativeModelBillableUsage(receipt.snapshot, finalized);
      const price =
        actual?.tokens === undefined
          ? undefined
          : prepareNativeModelPriceSettlement(receipt.snapshot, usage, receipt.facts);
      return {
        ...(actual ? { budgetActual: actual } : {}),
        ...(price ? { priceCalculated: price } : {}),
        usageFinal: actual?.tokens !== undefined,
      };
    },
    flush(): void {
      if (flushed || record === undefined) return;
      flushed = true;
      const billableUsage = nativeModelBillableUsage(receipt?.snapshot ?? {}, observed);
      dispatchGenerationCallRecord({ ...record, ...(billableUsage ? { billableUsage } : {}) });
    },
  };
}
export type NativePhysicalCallAccounting = ReturnType<typeof createNativePhysicalCallAccounting>;

interface PreparationAttempt {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  phase: string;
  carrier_attempt: number;
  actor: string;
  model_provider: string;
  model_id: string;
  status: string;
  cutoff: string | null;
  admitted_at_ms: number;
  settled_at_ms: number | null;
  usage_json: string | null;
  outcome_json: string;
}

export const PREPARATION_ORIGIN_MEMO = 'closure.preparation-origin';
const refuse = (reason: string): never => {
  throw new Error(`native-preparation-${reason}`);
};

/** A positively non-single-input native frame grants only its original model request.
 * It never chooses one of the queued inputs as a paid image-child parent. */
export function readNativeGenericPreparationFacts(
  tx: BetterSqliteTransactionContext,
  input: {
    witness: PiNativePreparationWitness;
    authority: ClosurePiAuthority;
    actor: string;
    projectPath: string;
    domain: PiAttemptRunBudgetResolution;
  },
): boolean {
  const witness = input.witness;
  const task = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(witness.taskId))
      ?.record ?? '',
  ) as unknown;
  const memo =
    isPlainObject(task) && isPlainObject(task.memos)
      ? task.memos[PREPARATION_ORIGIN_MEMO]
      : undefined;
  if (!isPlainObject(memo) || memo.kind !== 'generic') return false;
  if (
    witness.kind !== 'model-preparation' ||
    witness.projectPath !== input.projectPath ||
    witness.phase !== 'generation' ||
    !isPlainObject(task) ||
    task.kind !== 'pi.generation' ||
    String(task.id) !== witness.taskId ||
    String(task.conversationId) !== witness.conversationId ||
    task.abortRequested !== false ||
    !isPlainObject(task.state) ||
    task.state.status !== 'running' ||
    !isPlainObject(task.state.checkpoint) ||
    task.state.checkpoint.phase !== 'request' ||
    task.state.checkpoint.attempt !== witness.ordinal ||
    memo.version !== 1 ||
    String(memo.conversationId) !== witness.conversationId ||
    String(memo.taskId) !== witness.taskId ||
    !isPlainObject(memo.authority) ||
    !isPlainObject(memo.authority.revisions)
  )
    return refuse('generic-task-or-authority-unsupported');
  const current = input.authority.adjudicateInTx(tx, 'conversation', witness.conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
  });
  if (!current.ok) return refuse(current.code);
  const frozen = memo.authority;
  const revisions = frozen.revisions as Record<string, unknown>;
  if (
    frozen.scopeId !== witness.conversationId ||
    frozen.actor !== input.actor ||
    frozen.projectPath !== input.projectPath ||
    frozen.inputRevision !== current.binding.inputRevision ||
    frozen.cancelGeneration !== current.binding.cancelGeneration ||
    frozen.role !== current.binding.role ||
    JSON.stringify(frozen.model) !== JSON.stringify(current.binding.model) ||
    JSON.stringify(frozen.media) !== JSON.stringify(current.binding.media)
  )
    return refuse('generic-authority-drift');
  for (const [key, revision] of Object.entries(revisions))
    if (typeof revision !== 'string' || current.binding.revisions[key] !== revision)
      return refuse('generic-source-drift');
  const attempt = tx.getSync<{
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    status: string;
    actor: string;
    model_provider: string;
    model_id: string;
    outcome_json: string | null;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', witness.attemptId);
  if (
    attempt?.conversation_id !== witness.conversationId ||
    attempt.task_id !== witness.taskId ||
    attempt.phase !== witness.phase ||
    attempt.carrier_attempt !== witness.ordinal ||
    attempt.actor !== input.actor ||
    attempt.status !== 'dispatching' ||
    attempt.model_provider !== current.binding.model?.provider ||
    attempt.model_id !== current.binding.model?.modelId
  )
    return refuse('generic-attempt-unavailable');
  if (input.domain.kind === 'refused') return refuse(input.domain.reason);
  return true;
}
export function readNativePreparationFacts(
  tx: BetterSqliteTransactionContext,
  input: {
    witness: PiNativePreparationWitness;
    authority: ClosurePiAuthority;
    actor: string;
    projectPath: string;
    allowStandalone?: true;
  },
) {
  const { witness } = input;
  if (
    witness.kind !== 'model-preparation' ||
    witness.projectPath !== input.projectPath ||
    witness.phase !== 'generation' ||
    !/^[1-9][0-9]*$/.test(witness.conversationId) ||
    !/^[1-9][0-9]*$/.test(witness.taskId) ||
    !Number.isSafeInteger(witness.ordinal) ||
    witness.ordinal < 1 ||
    !/^[0-9a-f-]{36}$/i.test(witness.attemptId)
  )
    return refuse('reference-invalid');
  const verdict = input.authority.adjudicateInTx(tx, 'conversation', witness.conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
  });
  if (!verdict.ok) return refuse(verdict.code);
  let task: Record<string, unknown>;
  let submission: Record<string, unknown>;
  let binding: Record<string, unknown>;
  try {
    task = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id = ?',
        Number(witness.taskId),
      )?.record ?? '',
    );
    if (
      !isPlainObject(task) ||
      task.kind !== 'pi.generation' ||
      String(task.conversationId) !== witness.conversationId ||
      task.id !== Number(witness.taskId) ||
      task.abortRequested !== false ||
      !isPlainObject(task.state) ||
      task.state.status !== 'running' ||
      !isPlainObject(task.state.checkpoint) ||
      task.state.checkpoint.phase !== 'request' ||
      task.state.checkpoint.attempt !== witness.ordinal
    )
      return refuse('task-unavailable');
    const requestCheckpoint = task.state.checkpoint;
    const memo = isPlainObject(task.memos) ? task.memos[PREPARATION_ORIGIN_MEMO] : undefined;
    if (
      !isPlainObject(memo) ||
      memo.version !== 1 ||
      String(memo.conversationId) !== witness.conversationId ||
      String(memo.taskId) !== witness.taskId ||
      typeof memo.requestId !== 'string' ||
      !memo.requestId ||
      typeof memo.submissionId !== 'number' ||
      !Number.isSafeInteger(memo.submissionId) ||
      typeof memo.inputEntryId !== 'number' ||
      !Number.isSafeInteger(memo.inputEntryId)
    )
      return refuse('origin-unavailable');
    submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id = ?',
        memo.submissionId,
      )?.record ?? '',
    );
    if (
      !isPlainObject(submission) ||
      submission.type !== 'input' ||
      submission.status !== 'placed' ||
      submission.answer !== undefined ||
      String(submission.conversationId) !== witness.conversationId ||
      submission.entry !== memo.inputEntryId ||
      submission.requestId !== memo.requestId
    )
      return refuse('submission-unavailable');
    const user = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id = ?', memo.inputEntryId)
        ?.record ?? '',
    );
    if (
      !isPlainObject(user) ||
      user.kind !== 'pi.user' ||
      String(user.conversationId) !== witness.conversationId
    )
      return refuse('input-unavailable');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      witness.conversationId,
      memo.requestId,
    );
    binding = JSON.parse(row?.binding_json ?? '');
    const budget = readRunBudgetFromBindingJson(row?.binding_json);
    if (
      !isPlainObject(binding) ||
      String(binding.conversationId) !== witness.conversationId ||
      binding.requestId !== memo.requestId ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions)
    )
      return refuse('binding-unavailable');
    const block = budget.kind === 'block' ? budget.block : undefined;
    const frozen = binding.authority;
    const frozenRevisions = frozen.revisions as Record<string, unknown>;
    const currentBinding = verdict.binding;
    if (
      frozen.actor !== input.actor ||
      frozen.projectPath !== input.projectPath ||
      frozen.cancelGeneration !== currentBinding.cancelGeneration ||
      frozen.inputRevision !== currentBinding.inputRevision ||
      frozen.role !== currentBinding.role ||
      JSON.stringify(frozen.model) !== JSON.stringify(currentBinding.model) ||
      JSON.stringify(frozen.media) !== JSON.stringify(currentBinding.media)
    )
      return refuse('authority-drift');
    for (const [key, revision] of Object.entries(frozenRevisions))
      if (typeof revision !== 'string' || currentBinding.revisions[key] !== revision)
        return refuse('source-drift');
    const controls = JSON.parse(String(frozenRevisions['closure.turn-controls']));
    const cliBudget =
      isPlainObject(controls) && controls.cliBudget !== undefined
        ? cliObservedBudgetSchema.parse(controls.cliBudget)
        : undefined;
    if (!isPlainObject(controls) || controls.version !== 1) return refuse('controls-unavailable');
    const attempt = tx.getSync<{
      conversation_id: string;
      task_id: string;
      phase: string;
      carrier_attempt: number;
      status: string;
      actor: string;
      model_provider: string;
      model_id: string;
      outcome_json: string;
    }>('SELECT * FROM closure_pi_attempts WHERE attempt_id = ?', witness.attemptId);
    if (
      !attempt ||
      attempt.conversation_id !== witness.conversationId ||
      attempt.task_id !== witness.taskId ||
      attempt.phase !== witness.phase ||
      attempt.carrier_attempt !== witness.ordinal ||
      attempt.status !== 'dispatching' ||
      attempt.actor !== input.actor ||
      attempt.model_provider !== currentBinding.model?.provider ||
      attempt.model_id !== currentBinding.model?.modelId
    )
      return refuse('attempt-unavailable');
    const outcome = attempt.outcome_json === null ? undefined : JSON.parse(attempt.outcome_json);
    if (
      cliBudget !== undefined &&
      (!isPlainObject(outcome) ||
        !isPlainObject(outcome.cliInvocation) ||
        outcome.cliInvocation.version !== 1 ||
        outcome.cliInvocation.originalRequestId !== memo.requestId ||
        outcome.cliInvocation.taskId !== witness.taskId)
    )
      return refuse('cli-invocation-unavailable');
    const concurrent = tx.allSync<PreparationAttempt>(
      "SELECT * FROM closure_pi_attempts WHERE conversation_id = ? AND task_id = ? AND status != 'denied' ORDER BY carrier_attempt, admitted_at_ms, rowid LIMIT 129",
      witness.conversationId,
      witness.taskId,
    );
    if (concurrent.length > 128) return refuse('hold-window-exhausted');
    const expectedOrigin = {
      version: 1,
      conversationId: witness.conversationId,
      taskId: witness.taskId,
      requestId: memo.requestId,
      submissionId: memo.submissionId,
      inputEntryId: memo.inputEntryId,
      bindingHash: canonicalJsonHash(binding as never),
      inputEntryHash: canonicalJsonHash(user as never),
    };
    const expectedOriginHash = canonicalJsonHash(expectedOrigin as never);
    const qualifiedLocationPriors = collectQualifiedLocationUnsupportedRetryPriors({
      rows: concurrent,
      currentAttemptId: witness.attemptId,
      current: {
        ...attempt,
        attempt_id: witness.attemptId,
        cutoff: String(requestCheckpoint.cutoff),
        admitted_at_ms: 0,
        settled_at_ms: null,
        usage_json: null,
      },
      actor: input.actor,
      cliBudgetPresent: cliBudget !== undefined,
      expectedOriginHash,
      hashJson: (v) => canonicalJsonHash(v as never),
    });
    const stockConcurrent = concurrent.filter(
      (row) => !qualifiedLocationPriors.has(row.attempt_id),
    );
    const stockHttpRetry = (): boolean => {
      if (
        cliBudget !== undefined ||
        witness.ordinal < 2 ||
        stockConcurrent.length !== witness.ordinal
      )
        return false;
      const entries = tx.allSync<{ record: string }>(
        "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.byTaskId')=? AND json_extract(record,'$.kind')!='pi.system' ORDER BY id LIMIT 129",
        Number(witness.conversationId),
        Number(witness.taskId),
      );
      if (
        entries.length !== witness.ordinal - 1 ||
        tx.getSync(
          "SELECT id FROM tasks WHERE conversation_id=? AND json_extract(record,'$.owner')=? AND json_extract(record,'$.kind')='pi.tool' LIMIT 1",
          Number(witness.conversationId),
          Number(witness.taskId),
        )
      )
        return false;
      return verifyStockHttpRetryRows({
        rows: stockConcurrent,
        entries,
        witnessAttemptId: witness.attemptId,
        witnessConversationId: witness.conversationId,
        witnessTaskId: witness.taskId,
        witnessOrdinal: witness.ordinal,
        requestCheckpointCutoff: requestCheckpoint.cutoff,
        actor: input.actor,
        modelProvider: attempt.model_provider,
        modelId: attempt.model_id,
        expectedOriginHash,
        hashJson: (v) => canonicalJsonHash(v as never),
        realKeyIdOf,
      });
    };
    const retry =
      stockConcurrent.some(
        (row) => row.attempt_id !== witness.attemptId && row.status === 'unknown',
      ) && stockHttpRetry();
    for (const prior of concurrent) {
      if (prior.attempt_id === witness.attemptId || qualifiedLocationPriors.has(prior.attempt_id))
        continue;
      const priorOutcome = JSON.parse(prior.outcome_json);
      const compacted =
        isPlainObject(priorOutcome) && isPlainObject(priorOutcome.cliCompactionRetired)
          ? priorOutcome.cliCompactionRetired
          : undefined;
      // Only the current stock checkpoint and its committed summary provenance
      // can retire an overflowed CLI. This never settles its unknown charge.
      const nativeCompaction =
        cliBudget !== undefined &&
        prior.status === 'unknown' &&
        compacted?.version === 1 &&
        compacted.generationTaskId === witness.taskId &&
        compacted.compactionTaskId === requestCheckpoint.compacted &&
        compacted.successorCutoff === String(requestCheckpoint.cutoff) &&
        Number.isSafeInteger(compacted.summaryEntryId) &&
        isPlainObject(priorOutcome.cliInvocation) &&
        priorOutcome.cliInvocation.originalRequestId === memo.requestId &&
        externalTargetMatchesSelection(priorOutcome.cliInvocation.target, controls) &&
        tx.getSync(
          `SELECT c.attempt_id FROM closure_pi_compaction c JOIN closure_pi_attempts a ON a.attempt_id=c.attempt_id
          WHERE c.conversation_id=? AND c.summary_entry_id=? AND c.reason='overflow' AND a.task_id=? AND a.phase='compaction-summary'`,
          witness.conversationId,
          String(compacted.summaryEntryId),
          String(compacted.compactionTaskId),
        ) !== undefined;
      const retired =
        cliBudget !== undefined &&
        (nativeCompaction ||
          isRetiredExternalInvocation(priorOutcome, memo.requestId as string, controls));
      if (!retired && !retry && !['settled', 'aborted'].includes(prior.status))
        return refuse('other-attempt-unsettled');
    }
    return {
      originalRequestId: memo.requestId,
      block,
      revisions: frozen.revisions as Record<string, string>,
      carrier: {
        conversationId: witness.conversationId,
        task: witness.taskId,
        phase: witness.phase,
        attempt: witness.ordinal,
        ...(cliBudget === undefined ? {} : { cliBudget }),
        model: { provider: attempt.model_provider, modelId: attempt.model_id },
      } satisfies PiInvocationCarrier,
      current: currentBinding,
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('native-preparation-')) throw error;
    return refuse('records-corrupt');
  }
}

export function assertNativePreparationDomain(
  _original: ReturnType<typeof readNativePreparationFacts>,
  current: { kind: string; binding?: import('@closure/shared-contracts').PiRunBudgetBindingBlock },
): void {
  if (current.kind === 'refused') return refuse('source-unavailable');
}

/** Additive producer fact on the existing admitted attempt. It is not ARC v2
 * and grants no read/execution authority. Repeated/unsupported dispatches never
 * become one apparently qualified physical request. */
export function recordNativePhysicalOperandsInTx(
  tx: BetterSqliteTransactionContext,
  witness: PiNativePreparationWitness,
  operands: PiNativePhysicalModelOperands | undefined,
): void {
  const row = tx.getSync<{
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    cutoff: string;
    status: string;
    outcome_json: string | null;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', witness.attemptId);
  const task: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(witness.taskId))
      ?.record ?? 'null',
  );
  if (
    !row ||
    row.status !== 'dispatching' ||
    row.conversation_id !== witness.conversationId ||
    row.task_id !== witness.taskId ||
    row.phase !== witness.phase ||
    row.carrier_attempt !== witness.ordinal ||
    !isPlainObject(task) ||
    task.abortRequested !== false ||
    !isPlainObject(task.state) ||
    task.state.status !== 'running' ||
    !isPlainObject(task.state.checkpoint) ||
    task.state.checkpoint.phase !== 'request' ||
    task.state.checkpoint.attempt !== witness.ordinal ||
    String(task.state.checkpoint.cutoff) !== row.cutoff
  )
    return refuse('physical-attempt-unavailable');
  const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
  if (!isPlainObject(outcome) || !isPlainObject(outcome.nativeInputOrigin)) return;
  const prior = outcome.physicalOperands;
  const fact =
    prior === undefined
      ? {
          version: 1,
          attemptId: witness.attemptId,
          conversationId: witness.conversationId,
          taskId: witness.taskId,
          ordinal: witness.ordinal,
          cutoff: row.cutoff,
          originSha256: canonicalJsonHash(outcome.nativeInputOrigin as never),
          ...(operands === undefined ? { eligible: false } : { eligible: true, operands }),
        }
      : { ...(isPlainObject(prior) ? prior : {}), ambiguous: true };
  tx.runSync(
    'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
    JSON.stringify({ ...outcome, physicalOperands: fact }),
    witness.attemptId,
  );
}
/** Read facts from the original attempt only, never resolve historical config. */
export function readNativePhysicalOperandsInTx(
  tx: BetterSqliteTransactionContext,
  attemptId: string,
): PiNativePhysicalModelOperands | undefined {
  const row = tx.getSync<{
    conversation_id: string;
    task_id: string;
    phase: string;
    carrier_attempt: number;
    cutoff: string;
    status: string;
    outcome_json: string | null;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', attemptId);
  const outcome: unknown = JSON.parse(row?.outcome_json ?? 'null');
  const fact = isPlainObject(outcome) ? outcome.physicalOperands : undefined;
  // Missing/unsupported/unknown facts do not prevent a legitimate native phase
  // from finishing. The projection explicitly marks them ineligible for reuse.
  if (
    !row ||
    row.phase !== 'generation' ||
    row.status !== 'settled' ||
    !isPlainObject(outcome) ||
    !isPlainObject(outcome.nativeInputOrigin) ||
    fact === undefined
  )
    return undefined;
  if (isPlainObject(fact) && (fact.eligible === false || fact.ambiguous === true)) return undefined;
  if (
    !isPlainObject(fact) ||
    fact.version !== 1 ||
    fact.eligible !== true ||
    fact.ambiguous !== undefined ||
    fact.attemptId !== attemptId ||
    fact.conversationId !== row.conversation_id ||
    fact.taskId !== row.task_id ||
    fact.ordinal !== row.carrier_attempt ||
    fact.cutoff !== row.cutoff ||
    fact.originSha256 !== canonicalJsonHash(outcome.nativeInputOrigin as never) ||
    !isPlainObject(fact.operands) ||
    fact.operands.version !== 1 ||
    !isPlainObject(fact.operands.target) ||
    !isPlainObject(fact.operands.generation) ||
    !Array.isArray(fact.operands.tools)
  )
    return refuse('physical-operands-unavailable');
  const target = fact.operands.target;
  if (
    typeof target.provider !== 'string' ||
    !target.provider ||
    typeof target.modelId !== 'string' ||
    !target.modelId ||
    !['openai-compatible', 'anthropic-compatible'].includes(String(target.protocol)) ||
    typeof target.endpoint !== 'string'
  )
    return refuse('physical-operands-invalid');
  const url = new URL(target.endpoint);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return refuse('physical-operands-invalid');
  if (
    fact.operands.tools.some(
      (tool) =>
        !isPlainObject(tool) ||
        typeof tool.name !== 'string' ||
        typeof tool.description !== 'string' ||
        !isPlainObject(tool.parameters),
    )
  )
    return refuse('physical-operands-invalid');
  return structuredClone(fact.operands) as unknown as PiNativePhysicalModelOperands;
}

export interface NativeHttpPreparedInput {
  readonly physicalOperands?: PiNativePhysicalModelOperands;
  readonly messages: readonly import('@earendil-works/pi-ai').Message[];
  readonly serializedMessages: readonly unknown[];
}
export interface NativePreparationContext {
  readonly physicalAccounting?: NativePhysicalCallAccounting;
  readonly plan?: {
    readonly turn?: import('./chatgptPlanNative').PlanTurn;
    readonly historyBinding?: import('../chatgptPlan').PlanBinding;
    readonly assertAdmitted: () => Promise<void>;
  };
  readonly onPlanUsage?: (usage: import('../chatgptPlan').PlanUsage) => void;
  readonly kind?: 'generation';
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly directVision: boolean;
  readonly supportsImagePreparation: boolean;
  readonly directVisionModel?: ModelRef;
  readonly witness: PiNativePreparationWitness;
  readonly recordHttpInput?: (
    protocol: string,
    body: string,
    prepared: NativeHttpPreparedInput,
  ) => Promise<void>;
  readonly recordToolImageDeliveries?: (
    deliveries: readonly NativeToolImageCarrierDelivery[],
  ) => Promise<void>;
  readonly assertCurrent: () => Promise<void>;
  /** Main-owned observation callback for this admitted physical attempt; never an authority. */
  readonly onUsage?: (usage: GenerationUsage) => void;
}
/** Text summary dispatch has no generation/image witness and cannot create an image child. */
export interface NativeCompactionPreparationContext {
  readonly physicalAccounting?: NativePhysicalCallAccounting;
  readonly plan?: {
    readonly turn?: import('./chatgptPlanNative').PlanTurn;
    readonly historyBinding?: import('../chatgptPlan').PlanBinding;
    readonly assertAdmitted: () => Promise<void>;
  };
  readonly onPlanUsage?: (usage: import('../chatgptPlan').PlanUsage) => void;
  readonly kind: 'compaction-summary';
  readonly projectPath: string;
  readonly supportsImagePreparation: false;
  readonly directVision: false;
  readonly directVisionModel?: never;
  readonly assertCurrent: () => Promise<void>;
  readonly onUsage?: (usage: GenerationUsage) => void;
}
export type NativeCarrierPreparationContext =
  NativePreparationContext | NativeCompactionPreparationContext;
const current = new AsyncLocalStorage<NativeCarrierPreparationContext | undefined>();

export function currentNativePreparationWitness(): PiNativePreparationWitness | undefined {
  return currentNativePreparationContext()?.witness;
}
export function currentNativePreparationContext(): NativePreparationContext | undefined {
  const context = current.getStore();
  return context?.kind === 'compaction-summary' ? undefined : context;
}
/** Only physical model dispatch consumes the summary variant. Generation consumers keep their old accessor. */
export function currentNativeCarrierPreparationContext():
  | NativeCarrierPreparationContext
  | undefined {
  return current.getStore();
}
export async function assertNativePreparationCurrent(
  witness: PiNativePreparationWitness,
): Promise<void> {
  const context = currentNativePreparationContext();
  if (context === undefined || context.witness !== witness)
    throw new Error('native-preparation-context-unavailable');
  await context.assertCurrent();
}
export function runWithNativeCompactionPreparationContext<T>(
  input: {
    projectPath: string;
    assertCurrent: () => Promise<void>;
    onUsage: (usage: GenerationUsage) => void;
    plan?: NativePreparationContext['plan'];
    onPlanUsage?: NativePreparationContext['onPlanUsage'];
    physicalAccounting?: NativePhysicalCallAccounting;
  },
  prepare: () => T,
): T {
  return current.run(
    Object.freeze({
      ...input,
      kind: 'compaction-summary',
      supportsImagePreparation: false,
      directVision: false,
    }),
    prepare,
  );
}
/** Context starts only after the real host attempt was admitted and marked dispatching. */
export function runWithNativePreparationContext<T>(
  input: {
    projectPath: string;
    targetChapterId?: string;
    carrier: PiInvocationCarrier;
    attemptId: string;
    supportsImagePreparation: boolean;
    directVisionModel?: ModelRef;
    assertCurrent: (witness: PiNativePreparationWitness) => Promise<void>;
    onUsage?: (usage: GenerationUsage) => void;
    recordHttpInput?: (
      witness: PiNativePreparationWitness,
      protocol: string,
      body: string,
      prepared: NativeHttpPreparedInput,
    ) => Promise<void>;
    recordToolImageDeliveries?: (
      witness: PiNativePreparationWitness,
      deliveries: readonly NativeToolImageCarrierDelivery[],
    ) => Promise<void>;
    plan?: NativePreparationContext['plan'];
    onPlanUsage?: NativePreparationContext['onPlanUsage'];
    physicalAccounting?: NativePhysicalCallAccounting;
  },
  prepare: () => T,
): T {
  if (
    input.carrier.phase !== 'generation' ||
    !Number.isSafeInteger(input.carrier.attempt) ||
    input.carrier.attempt! < 1
  )
    return current.run(undefined, prepare);
  const witness: PiNativePreparationWitness = Object.freeze({
    kind: 'model-preparation',
    projectPath: input.projectPath,
    conversationId: input.carrier.conversationId,
    taskId: input.carrier.task,
    phase: 'generation',
    ordinal: input.carrier.attempt!,
    attemptId: input.attemptId,
  });
  const dvm = input.directVisionModel;
  const rh = input.recordHttpInput;
  const rt = input.recordToolImageDeliveries;
  return current.run(
    {
      projectPath: input.projectPath,
      ...(input.targetChapterId ? { targetChapterId: input.targetChapterId } : {}),
      witness,
      supportsImagePreparation: input.supportsImagePreparation,
      directVision: dvm !== undefined,
      ...(dvm ? { directVisionModel: Object.freeze({ ...dvm }) } : {}),
      assertCurrent: () => input.assertCurrent(witness),
      ...(input.onUsage ? { onUsage: input.onUsage } : {}),
      ...(input.physicalAccounting ? { physicalAccounting: input.physicalAccounting } : {}),
      ...(input.plan ? { plan: input.plan, onPlanUsage: input.onPlanUsage } : {}),
      ...(rh ? { recordHttpInput: (p, b, pr) => rh(witness, p, b, pr) } : {}),
      ...(rt ? { recordToolImageDeliveries: (d) => rt(witness, d) } : {}),
    },
    prepare,
  );
}
