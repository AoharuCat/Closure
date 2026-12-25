import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from './runBudget';
import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  type NativeOperationSnapshot,
} from './nativeOperation';

// Accounting facts only. Generation preparation and effect authority must not consume these.
const KIND = 'research-summary-accounting-origin';
export const RESEARCH_SUMMARY_MEMO = 'closure.research-summary-coverage';
const MAX_CANDIDATES = 256;
const id = z.string().regex(/^[1-9][0-9]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const originalSchema = z
  .object({
    version: z.literal(1),
    conversationId: id,
    taskId: id,
    requestId: z.string().min(1),
    submissionId: z.number().int().positive(),
    inputEntryId: z.number().int().positive(),
    bindingHash: digest,
    inputEntryHash: digest,
  })
  .strict();
const candidateSchema = z
  .object({
    version: z.literal(1),
    conversationId: id,
    summaryTaskId: id,
    original: originalSchema,
    projectPath: z.string().min(1),
    actor: z.string().min(1),
    researchRunId: z.string().min(1),
    cardRunId: z.string().min(1),
    cardId: z.string().min(1),
    cardVersion: z.number().int().positive(),
    commandId: z.string().min(1),
    researchTaskId: id,
    cardPayloadHash: digest,
    model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).strict(),
    qualification: z
      .object({
        inputRevision: z.number().int().nonnegative(),
        basisEpoch: z.number().int().nonnegative(),
        cancelGeneration: z.number().int().nonnegative(),
      })
      .strict(),
    budgetRef: z.string().min(1),
    ceilingTokens: z.unknown().optional(),
    createdAtMs: z.number().finite().nonnegative(),
    creator: z
      .object({
        kind: z.enum(['blocking', 'background']),
        commitSeq: z.number().int().positive(),
        priorGenerationHash: digest,
        creationGenerationHash: digest,
        priorLiveHash: digest,
        creationLiveHash: digest,
      })
      .strict(),
  })
  .strict();
const coverageSchema = z
  .object({
    version: z.literal(1),
    conversationId: id,
    summaryTaskId: id,
    firstKept: id,
    entryIds: z.array(id).min(1).max(10000),
    entriesHash: digest,
  })
  .strict();
const factSchema = z
  .object({
    version: z.literal(1),
    candidate: candidateSchema,
    candidateHash: digest,
    coverage: coverageSchema,
    ordinal: z.number().int().positive(),
    firstKept: id,
    tail: z.number().int().positive(),
    model: candidateSchema.shape.model,
    // Historical holdHash is billing telemetry, never source or admission proof.
    anchorHash: digest,
    tailHash: digest,
    holdHash: z.unknown().optional(),
  })
  .strict();
type Candidate = z.infer<typeof candidateSchema>;
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
type Card = {
  run_id: string;
  research_run_id: string;
  card_id: string;
  card_version: number;
  project_path: string;
  conversation_id: string;
  command_id: string;
  submission_request_id: string;
  native_task_id: string | null;
  payload_hash: string;
  native_admitted_revision: number;
  budgets_json: string;
  cancel_generation: number;
  status: string;
  created_at_ms: number;
  updated_at_ms: number;
};
export type ResearchSummaryAttempt = {
  attempt_id: string;
  conversation_id: string;
  task_id: string;
  phase: string;
  carrier_attempt: number | null;
  first_kept: string | null;
  actor: string;
  model_provider: string;
  model_id: string;
  status: string;
  admitted_at_ms: number;
  outcome_json: string | null;
};
const hash = (value: unknown) => canonicalJsonHash(value as never);

/** Immutable membership only; current admission and physical usage retain their existing owners. */
export function readEnhancedResearchBudgetMember(
  tx: Reader,
  input: {
    actor: string;
    projectPath: string;
    researchRunId: string;
    conversationId: string;
    requestId: string;
  },
): { snapshot: NativeOperationSnapshot; card: Card } {
  const { actor, projectPath, researchRunId } = input;
  let { conversationId, requestId } = input;
  const visited = new Set<string>();
  let member: NativeOperationSnapshot | undefined;
  let expectedRole: string | undefined;
  let budget:
    | Extract<ReturnType<typeof readRunBudgetFromBindingJson>, { kind: 'block' }>['block']
    | undefined;
  for (;;) {
    const key = `${conversationId}\0${requestId}`;
    if (visited.has(key) || visited.size >= 64)
      throw new Error('research-budget-member-lineage-invalid');
    visited.add(key);
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const binding = JSON.parse(row?.binding_json ?? 'null') as unknown;
    const block = readRunBudgetFromBindingJson(row?.binding_json);
    if (
      !isPlainObject(binding) ||
      binding.conversationId !== conversationId ||
      binding.requestId !== requestId ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(binding.authority.revisions) ||
      block.kind !== 'block' ||
      block.block.source !== 'research-maxTotalTokens' ||
      block.block.sourceRef !== researchRunId ||
      block.block.budgetRef !== `research-run:${researchRunId}` ||
      (budget && !sameRunBudgetBindingBlock(budget, block.block))
    )
      throw new Error('research-budget-member-binding-mismatch');
    budget ??= block.block;
    const snapshot = parseNativeOperationSnapshot(binding.authority.revisions[OPERATION_REVISION]);
    member ??= snapshot;
    const maps = tx.allSync<{ business_id: string; map_kind: string }>(
      "SELECT business_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot','card')",
      projectPath,
      conversationId,
    );
    if (
      maps.length !== 1 ||
      snapshot.projectPath !== projectPath ||
      snapshot.sessionId !== maps[0].business_id ||
      snapshot.originalRequestId !== requestId ||
      snapshot.planId !== researchRunId ||
      !snapshot.enhancedGeneration ||
      (expectedRole && !Object.hasOwn(snapshot.roles, expectedRole))
    )
      throw new Error('research-budget-member-operation-mismatch');
    if (snapshot.rootKind === 'research-card') {
      const cards = tx.allSync<Card>(
        'SELECT * FROM closure_research_card_runs WHERE research_run_id=? AND project_path=? AND conversation_id=? AND submission_request_id=? LIMIT 2',
        researchRunId,
        projectPath,
        conversationId,
        requestId,
      );
      if (
        maps[0].map_kind !== 'card' ||
        cards.length !== 1 ||
        snapshot.rootRole !== 'activity-report' ||
        snapshot.sessionId !== `research:${cards[0].card_id}` ||
        snapshot.parentOperation !== undefined ||
        binding.authority.inputRevision !== cards[0].native_admitted_revision ||
        block.block.ceilingTokens !== JSON.parse(cards[0].budgets_json).maxTotalTokens
      )
        throw new Error('research-budget-member-card-mismatch');
      return { snapshot: member, card: cards[0] };
    }
    const parent = snapshot.parentOperation;
    if (!parent || parent.operation.projectPath !== projectPath)
      throw new Error('research-budget-member-parent-missing');
    const parents = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
      projectPath,
      parent.operation.sessionId,
    );
    if (parents.length !== 1) throw new Error('research-budget-member-parent-mismatch');
    conversationId = parents[0].conversation_id;
    requestId = parent.operation.originalRequestId;
    expectedRole = parent.role;
  }
}

function fail(reason: string): never {
  throw new Error(`research-summary-origin-${reason}`);
}
function object(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return fail('corrupt');
  return value;
}
function parse(text: string | undefined | null): Record<string, unknown> {
  return object(JSON.parse(text ?? 'null'));
}
function task(tx: Reader, taskId: string): Record<string, unknown> {
  const value = parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(taskId))?.record,
  );
  if (String(value.id) !== taskId) fail('task-mismatch');
  return value;
}
function live(tx: Reader, conversationId: string): Record<string, unknown> {
  const docs = tx.allSync<{ id: number; record: string }>(
    `SELECT id,record FROM documents WHERE kind='pi.live' AND scope_kind='conversation' AND owner_id=? AND retired_at IS NULL LIMIT 2`,
    Number(conversationId),
  );
  if (docs.length !== 1) return fail('live-incarnation-unavailable');
  const record = parse(docs[0].record);
  if (
    record.kind !== 'pi.live' ||
    record.history !== 'latest' ||
    record.fork !== 'initial' ||
    object(record.scope).conversationId !== Number(conversationId)
  )
    fail('live-scope-mismatch');
  // Stock latest-only documents retain one complete base, not a historical delta chain.
  const revisions = tx.allSync<{ kind: string; version: number; content: string }>(
    'SELECT kind,version,content FROM document_revisions WHERE document_id=? LIMIT 2',
    docs[0].id,
  );
  if (revisions.length !== 1 || revisions[0].kind !== 'base' || revisions[0].version !== 1)
    return fail('live-codec-unavailable');
  return parse(revisions[0].content);
}
function originalFacts(
  tx: Reader,
  original: z.infer<typeof originalSchema>,
  actor: string,
  projectPath: string,
) {
  const bindingText = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    original.conversationId,
    original.requestId,
  )?.binding_json;
  const binding = parse(bindingText),
    authority = object(binding.authority);
  const submission = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE id=?',
      original.submissionId,
    )?.record,
  );
  const input = parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE id=? AND conversation_id=?',
      original.inputEntryId,
      Number(original.conversationId),
    )?.record,
  );
  if (
    binding.conversationId !== original.conversationId ||
    binding.requestId !== original.requestId ||
    authority.actor !== actor ||
    authority.projectPath !== projectPath ||
    hash(binding) !== original.bindingHash ||
    submission.id !== original.submissionId ||
    submission.type !== 'input' ||
    String(submission.conversationId) !== original.conversationId ||
    submission.requestId !== original.requestId ||
    submission.entry !== original.inputEntryId ||
    input.id !== original.inputEntryId ||
    input.kind !== 'pi.user' ||
    String(input.conversationId) !== original.conversationId ||
    hash(input) !== original.inputEntryHash
  )
    fail('original-mismatch');
  return { binding, authority };
}
function cardFor(
  tx: Reader,
  conversationId: string,
  requestId: string,
  actor: string,
  projectPath: string,
): {
  card: Card;
  run: { budgets_json: string; status: string; cancel_generation: number; created_at_ms: number };
  enhanced: boolean;
} {
  const cards = tx.allSync<Card>(
    'SELECT * FROM closure_research_card_runs WHERE conversation_id=? AND submission_request_id=? AND project_path=? LIMIT 2',
    conversationId,
    requestId,
    projectPath,
  );
  if (!cards.length) {
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const budget = readRunBudgetFromBindingJson(binding?.binding_json);
    if (budget.kind !== 'block' || budget.block.source !== 'research-maxTotalTokens')
      return fail('card-unavailable');
    const member = readEnhancedResearchBudgetMember(tx, {
      actor,
      projectPath,
      researchRunId: budget.block.sourceRef,
      conversationId,
      requestId,
    });
    const root = cardFor(
      tx,
      member.card.conversation_id,
      member.card.submission_request_id,
      actor,
      projectPath,
    );
    return { ...root, enhanced: true };
  }
  if (cards.length !== 1 || !cards[0].native_task_id) return fail('card-unavailable');
  const card = cards[0],
    research = task(tx, card.native_task_id!),
    input = object(research.input);
  if (
    research.kind !== 'closure.researchCardRun' ||
    String(research.conversationId) !== conversationId ||
    input.cardRunId !== card.run_id ||
    input.researchRunId !== card.research_run_id ||
    input.cardId !== card.card_id ||
    input.cardVersion !== card.card_version ||
    input.commandId !== card.command_id ||
    input.projectPath !== projectPath ||
    input.submissionRequestId !== requestId
  )
    fail('card-task-mismatch');
  const run = tx.getSync<{
    budgets_json: string;
    status: string;
    cancel_generation: number;
    created_at_ms: number;
  }>(
    'SELECT budgets_json,status,cancel_generation,created_at_ms FROM closure_research_runs WHERE research_run_id=? AND project_path=?',
    card.research_run_id,
    projectPath,
  );
  if (!run || !actor) return fail('run-unavailable');
  return { card, run, enhanced: false };
}
function reason(taskId: string) {
  return `native-research-summary-origin:v1:${taskId}`;
}
function qualification(tx: Reader, conversationId: string, actor: string, projectPath: string) {
  const authority = tx.getSync<{
    input_revision: number;
    basis_epoch: number;
    cancel_generation: number;
    actor: string;
    project_path: string;
  }>(
    "SELECT input_revision,basis_epoch,cancel_generation,actor,project_path FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    conversationId,
  );
  if (!authority || authority.actor !== actor || authority.project_path !== projectPath)
    return fail('qualification-unavailable');
  return candidateSchema.shape.qualification.parse({
    inputRevision: authority.input_revision,
    basisEpoch: authority.basis_epoch,
    cancelGeneration: authority.cancel_generation,
  });
}
function entryHash(tx: Reader, conversationId: string, entryId: string | number) {
  return hash(
    parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=? AND id=?',
        Number(conversationId),
        Number(entryId),
      )?.record,
    ),
  );
}
function candidate(tx: Reader, conversationId: string, taskId: string): Candidate | undefined {
  const rows = tx.allSync<{ action: string; detail_json: string | null }>(
    'SELECT action,detail_json FROM closure_pi_boundary WHERE conversation_id=? AND kind=? AND reason=? LIMIT 2',
    conversationId,
    KIND,
    reason(taskId),
  );
  if (!rows.length) return undefined;
  if (rows.length !== 1 || rows[0].action !== 'observe') return fail('candidate-ambiguous');
  const detail = parse(rows[0].detail_json),
    parsed = candidateSchema.parse(detail.candidate);
  if (
    detail.hash !== hash(parsed) ||
    parsed.conversationId !== conversationId ||
    parsed.summaryTaskId !== taskId
  )
    return fail('candidate-mismatch');
  return parsed;
}

/** The side connection sees the exact prior committed frame while the primary owns its write transaction. */
export function createResearchSummaryOriginObserver(
  dbPath: string,
  actor: string,
  projectPath: string,
) {
  const priorDb = openManagedSqliteDatabase(dbPath, { readonly: true });
  try {
    priorDb.pragma('query_only = ON');
    if (priorDb.pragma('journal_mode', { simple: true }) !== 'wal') fail('wal-required');
  } catch (error) {
    priorDb.close();
    throw error;
  }
  const prior: Reader = {
    getSync: <T extends object>(sql: string, ...args: unknown[]) =>
      priorDb.prepare(sql).get(...args) as T | undefined,
    allSync: <T extends object>(sql: string, ...args: unknown[]) =>
      priorDb.prepare(sql).all(...args) as T[],
  };
  return {
    close: () => {
      if (priorDb.open) priorDb.close();
    },
    observe(tx: BetterSqliteTransactionContext, nowMs: number) {
      if (
        !tx.getSync(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_research_card_runs'",
        )
      )
        return;
      const rows = tx.allSync<{ id: number; conversation_id: number; record: string }>(
        `SELECT t.id,t.conversation_id,t.record FROM tasks t WHERE t.kind='pi.compaction'
         AND (t.status='pending' OR (t.status='running' AND json_extract(t.record,'$.state.checkpoint.phase')='select'))
         AND (EXISTS(SELECT 1 FROM closure_research_card_runs c WHERE c.conversation_id=CAST(t.conversation_id AS TEXT) AND c.project_path=?)
           OR EXISTS(SELECT 1 FROM closure_pi_bindings b WHERE b.conversation_id=CAST(t.conversation_id AS TEXT)
             AND json_extract(b.binding_json,'$.authority.actor')=? AND json_extract(b.binding_json,'$.authority.projectPath')=?
             AND json_extract(b.binding_json,'$.runBudget.source')='research-maxTotalTokens'
             AND json_type(json_extract(b.binding_json,'$.authority.revisions."closure.operation"'),'$.enhancedGeneration')='object')) LIMIT ?`,
        projectPath,
        actor,
        projectPath,
        MAX_CANDIDATES + 1,
      );
      if (!rows.length) return;
      if (rows.length > MAX_CANDIDATES) fail('scan-exhausted');
      priorDb.exec('BEGIN');
      try {
        const created = rows.filter(
          (row) => !prior.getSync('SELECT 1 FROM record_ids WHERE id=?', row.id),
        );
        for (const row of created) {
          const cid = String(row.conversation_id),
            summaryId = String(row.id),
            summary = parse(row.record);
          if (created.filter((other) => other.conversation_id === row.conversation_id).length !== 1)
            fail('creator-ambiguous');
          if (object(summary.input).reason !== 'threshold') continue; // Manual compaction has its own maintenance origin.
          const beforeLive = live(prior, cid),
            afterLive = live(tx, cid),
            run = object(beforeLive.run);
          const inputs = z.array(z.number().int().positive()).length(1).parse(run.inputs);
          if (
            hash(run) !== hash(afterLive.run) ||
            !Array.isArray(run.inputs) ||
            run.inputs.length !== 1 ||
            !Number.isSafeInteger(run.taskId) ||
            !Number.isSafeInteger(run.inputs[0])
          )
            fail('creator-input-unavailable');
          const generationId = String(run.taskId),
            before = task(prior, generationId),
            after = task(tx, generationId);
          const beforeState = object(before.state),
            afterState = object(after.state);
          const beforeCheckpoint = object(beforeState.checkpoint),
            afterCheckpoint = object(afterState.checkpoint);
          if (
            before.kind !== 'pi.generation' ||
            after.kind !== 'pi.generation' ||
            before.abortRequested !== false ||
            after.abortRequested !== false ||
            String(before.conversationId) !== cid ||
            String(after.conversationId) !== cid ||
            beforeState.status !== 'running' ||
            beforeCheckpoint.phase !== 'prepare' ||
            beforeCheckpoint.attempt !== afterCheckpoint.attempt
          )
            fail('creator-transition-mismatch');
          const blocking = summary.owner === Number(generationId);
          if (
            blocking
              ? summary.background !== false ||
                afterState.status !== 'waiting' ||
                afterCheckpoint.phase !== 'prepare' ||
                afterCheckpoint.compacted !== row.id ||
                hash(afterState.on) !== hash([row.id]) ||
                afterState.policy !== 'allSettled'
              : summary.owner !== undefined ||
                summary.background !== true ||
                afterState.status !== 'running' ||
                afterCheckpoint.phase !== 'request'
          )
            fail('creator-transition-mismatch');
          const submission = parse(
            prior.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id=?',
              inputs[0],
            )?.record,
          );
          if (typeof submission.requestId !== 'string' || !Number.isSafeInteger(submission.entry))
            fail('creator-submission-unavailable');
          const binding = parse(
            prior.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              cid,
              submission.requestId,
            )?.binding_json,
          );
          const inputEntryId = z.number().int().positive().parse(submission.entry);
          const user = parse(
            prior.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', inputEntryId)
              ?.record,
          );
          const original = originalSchema.parse({
            version: 1,
            conversationId: cid,
            taskId: generationId,
            requestId: submission.requestId,
            submissionId: inputs[0],
            inputEntryId,
            bindingHash: hash(binding),
            inputEntryHash: hash(user),
          });
          const facts = originalFacts(tx, original, actor, projectPath),
            oldFacts = originalFacts(prior, original, actor, projectPath);
          const source = qualification(tx, cid, actor, projectPath);
          const {
            card,
            run: researchRun,
            enhanced,
          } = cardFor(tx, cid, original.requestId, actor, projectPath);
          if (
            (!enhanced && card.status !== 'running') ||
            researchRun.status !== 'active' ||
            card.cancel_generation !== researchRun.cancel_generation ||
            hash(facts) !== hash(oldFacts) ||
            source.inputRevision !== facts.authority.inputRevision ||
            source.cancelGeneration !== facts.authority.cancelGeneration ||
            (afterCheckpoint.phase === 'request' &&
              hash(afterCheckpoint.model) !== hash(facts.authority.model))
          )
            fail('creator-source-mismatch');
          const existing = candidate(tx, cid, summaryId);
          const value = candidateSchema.parse({
            version: 1,
            conversationId: cid,
            summaryTaskId: summaryId,
            original,
            projectPath,
            actor,
            researchRunId: card.research_run_id,
            cardRunId: card.run_id,
            cardId: card.card_id,
            cardVersion: card.card_version,
            commandId: card.command_id,
            researchTaskId: card.native_task_id,
            cardPayloadHash: card.payload_hash,
            model: facts.authority.model,
            qualification: source,
            budgetRef: `research-run:${card.research_run_id}`,
            ...(isPlainObject(facts.binding.runBudget) &&
            facts.binding.runBudget.ceilingTokens !== undefined
              ? { ceilingTokens: facts.binding.runBudget.ceilingTokens }
              : {}),
            createdAtMs: existing?.createdAtMs ?? nowMs,
            creator: {
              kind: blocking ? 'blocking' : 'background',
              commitSeq:
                tx.getSync<{ next_seq: number }>(
                  'SELECT next_seq FROM durable_metadata WHERE singleton=1',
                )!.next_seq - 1,
              priorGenerationHash: hash(before),
              creationGenerationHash: hash(after),
              priorLiveHash: hash(beforeLive),
              creationLiveHash: hash(afterLive),
            },
          });
          if (existing) {
            if (hash(existing) !== hash(value)) fail('candidate-conflict');
            continue;
          }
          tx.runSync(
            'INSERT INTO closure_pi_boundary(conversation_id,kind,action,reason,detail_json,decided_at_ms) VALUES (?,?,?,?,?,?)',
            cid,
            KIND,
            'observe',
            reason(summaryId),
            JSON.stringify({ candidate: value, hash: hash(value) }),
            nowMs,
          );
        }
      } finally {
        priorDb.exec('ROLLBACK');
      }
    },
  };
}

export function researchSummaryCoverage(
  tx: Reader,
  conversationId: string,
  summaryTaskId: string,
  entryIds: readonly string[],
  firstKept: string,
) {
  if (!candidate(tx, conversationId, summaryTaskId)) return undefined;
  if (!entryIds.length || entryIds.length > 10000 || new Set(entryIds).size !== entryIds.length)
    fail('coverage-invalid');
  const entries = entryIds.map((entryId) => ({
    id: entryId,
    record:
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        Number(entryId),
        Number(conversationId),
      )?.record ?? fail('coverage-entry-unavailable'),
  }));
  return coverageSchema.parse({
    version: 1,
    conversationId,
    summaryTaskId,
    firstKept,
    entryIds: [...entryIds],
    entriesHash: hash(entries),
  });
}

/** Called only for a real admitted summary row before physical I/O; never mints a generation witness. */
export function captureResearchSummaryAttempt(
  tx: BetterSqliteTransactionContext,
  row: ResearchSummaryAttempt,
  currentAuthority: () => unknown,
  actor: string,
  projectPath: string,
) {
  const saved = candidate(tx, row.conversation_id, row.task_id);
  if (!saved) return;
  const facts = originalFacts(tx, saved.original, actor, projectPath);
  if (
    row.status !== 'dispatching' ||
    hash(qualification(tx, row.conversation_id, actor, projectPath)) !== hash(saved.qualification)
  )
    fail('dispatch-qualification-changed');
  const current = object(currentAuthority());
  if (Object.entries(facts.authority).some(([key, value]) => hash(current[key]) !== hash(value)))
    fail('dispatch-source-changed');
  const summary = task(tx, row.task_id),
    checkpoint = object(object(summary.state).checkpoint);
  const coverage = coverageSchema.parse(object(summary.memos)[RESEARCH_SUMMARY_MEMO]);
  const actualCoverage = researchSummaryCoverage(
    tx,
    row.conversation_id,
    row.task_id,
    coverage.entryIds,
    row.first_kept ?? '',
  );
  if (
    summary.kind !== 'pi.compaction' ||
    summary.abortRequested !== false ||
    object(summary.state).status !== 'running' ||
    checkpoint.phase !== 'summarize' ||
    checkpoint.attempt !== row.carrier_attempt ||
    String(checkpoint.firstKept) !== row.first_kept ||
    hash(checkpoint.model) !== hash(saved.model) ||
    row.actor !== actor ||
    row.model_provider !== saved.model.provider ||
    row.model_id !== saved.model.modelId ||
    saved.projectPath !== projectPath ||
    saved.actor !== actor ||
    hash(coverage) !== hash(actualCoverage)
  )
    fail('dispatch-mismatch');
  const { card, run, enhanced } = cardFor(
    tx,
    row.conversation_id,
    saved.original.requestId,
    actor,
    projectPath,
  );
  if (
    (enhanced && (run.status !== 'active' || card.cancel_generation !== run.cancel_generation)) ||
    saved.budgetRef !== `research-run:${card.research_run_id}` ||
    saved.researchRunId !== card.research_run_id ||
    saved.cardRunId !== card.run_id ||
    saved.cardId !== card.card_id ||
    saved.cardVersion !== card.card_version ||
    saved.commandId !== card.command_id ||
    saved.researchTaskId !== card.native_task_id ||
    saved.cardPayloadHash !== card.payload_hash
  )
    fail('dispatch-source-mismatch');
  const outcome = parse(row.outcome_json);
  const detail = factSchema.parse({
    version: 1,
    candidate: saved,
    candidateHash: hash(saved),
    coverage,
    ordinal: row.carrier_attempt,
    firstKept: row.first_kept,
    tail: checkpoint.tail,
    model: saved.model,
    anchorHash: entryHash(tx, row.conversation_id, row.first_kept!),
    tailHash: entryHash(tx, row.conversation_id, Number(checkpoint.tail)),
  });
  if (outcome.nativeResearchSummaryOrigin !== undefined) {
    const { holdHash: _holdHash, ...original } = factSchema.parse(
      outcome.nativeResearchSummaryOrigin,
    );
    if (hash(original) !== hash(detail)) fail('attempt-conflict');
    return; // Keep the original observation bytes, including any historical holdHash.
  }
  tx.runSync(
    'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
    JSON.stringify({ ...outcome, nativeResearchSummaryOrigin: detail }),
    row.attempt_id,
  );
}

/** Immutable historic accounting; today's cancellation/card version cannot erase this original physical spend. */
export function readResearchSummaryAttempt(
  tx: Reader,
  row: ResearchSummaryAttempt,
  actor: string,
  projectPath: string,
) {
  const outcome = parse(row.outcome_json),
    summary = task(tx, row.task_id);
  if (
    row.phase !== 'compaction-summary' ||
    summary.kind !== 'pi.compaction' ||
    String(summary.conversationId) !== row.conversation_id
  )
    fail('summary-task-mismatch');
  const fact = outcome.nativeResearchSummaryOrigin;
  let saved: Candidate | undefined;
  let original: z.infer<typeof originalSchema>;
  let ownershipAtMs = row.admitted_at_ms;
  if (fact !== undefined) {
    const detail = factSchema.parse(fact);
    saved = detail.candidate;
    const committed = candidate(tx, row.conversation_id, row.task_id);
    if (
      detail.version !== 1 ||
      !committed ||
      hash(committed) !== hash(saved) ||
      detail.candidateHash !== hash(saved) ||
      detail.ordinal !== row.carrier_attempt ||
      detail.firstKept !== row.first_kept ||
      hash(detail.model) !== hash(saved.model) ||
      saved.actor !== actor ||
      saved.projectPath !== projectPath ||
      saved.conversationId !== row.conversation_id ||
      saved.summaryTaskId !== row.task_id
    )
      fail('historic-fact-mismatch');
    if (
      object(summary.input).reason !== 'threshold' ||
      (saved.creator.kind === 'blocking'
        ? summary.owner !== Number(saved.original.taskId) || summary.background !== false
        : summary.owner !== undefined || summary.background !== true)
    )
      fail('historic-creator-mismatch');
    const coverage = detail.coverage;
    if (
      hash(coverage) !==
        hash(
          researchSummaryCoverage(
            tx,
            row.conversation_id,
            row.task_id,
            coverage.entryIds,
            row.first_kept ?? '',
          ),
        ) ||
      entryHash(tx, row.conversation_id, detail.firstKept) !== detail.anchorHash ||
      entryHash(tx, row.conversation_id, detail.tail) !== detail.tailHash
    )
      fail('historic-coverage-mismatch');
    original = saved.original;
    ownershipAtMs = saved.createdAtMs;
  } else {
    if (candidate(tx, row.conversation_id, row.task_id)) return fail('historic-fact-unavailable');
    // Old successful/failed blocking summaries can only use an exact already-durable owner generation origin.
    if (!Number.isSafeInteger(summary.owner)) return fail('historic-creator-unavailable');
    const owners = tx.allSync<{ outcome_json: string | null }>(
      "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status!='denied' LIMIT 257",
      row.conversation_id,
      String(summary.owner),
    );
    if (!owners.length || owners.length > MAX_CANDIDATES) return fail('historic-owner-unavailable');
    const originals = owners.map((owner) =>
      originalSchema.parse(parse(owner.outcome_json).nativeInputOrigin),
    );
    if (new Set(originals.map(hash)).size !== 1) return fail('historic-owner-ambiguous');
    original = originals[0];
    if (original.taskId !== String(summary.owner)) fail('historic-owner-mismatch');
  }
  const facts = originalFacts(tx, original, actor, projectPath),
    generation = task(tx, original.taskId);
  const { card } = cardFor(tx, row.conversation_id, original.requestId, actor, projectPath);
  if (
    generation.kind !== 'pi.generation' ||
    String(generation.conversationId) !== row.conversation_id ||
    original.conversationId !== row.conversation_id ||
    hash(facts.authority.model) !== hash({ provider: row.model_provider, modelId: row.model_id }) ||
    (saved &&
      (saved.budgetRef !== `research-run:${card.research_run_id}` ||
        saved.cardRunId !== card.run_id ||
        saved.researchRunId !== card.research_run_id ||
        saved.cardId !== card.card_id ||
        saved.cardVersion !== card.card_version ||
        saved.commandId !== card.command_id ||
        saved.researchTaskId !== card.native_task_id ||
        saved.cardPayloadHash !== card.payload_hash))
  )
    fail('historic-original-mismatch');
  const state = object(summary.state);
  if (state.status === 'terminal' && object(state.outcome).status === 'completed') {
    const result = object(object(state.outcome).result);
    const placementEntryId =
      result.entryId ??
      (typeof result.submissionId === 'number'
        ? parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id=?',
              result.submissionId,
            )?.record,
          ).entry
        : undefined);
    if (placementEntryId !== undefined) {
      const placements = tx.allSync<{
        attempt_id: string;
        summary_entry_id: string;
        first_kept: string;
        source_entry_ids_json: string;
        summary_sha256: string;
      }>(
        'SELECT * FROM closure_pi_compaction WHERE conversation_id=? AND summary_entry_id=? LIMIT 2',
        row.conversation_id,
        String(placementEntryId),
      );
      if (placements.length !== 1 || placements[0].first_kept !== row.first_kept)
        fail('placement-mismatch');
      const entry = parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=? AND conversation_id=?',
          Number(placementEntryId),
          Number(row.conversation_id),
        )?.record,
      );
      const model = z
        .array(
          z.object({
            role: z.literal('user'),
            content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
          }),
        )
        .length(1)
        .parse(entry.model);
      if (
        entry.kind !== 'pi.compaction' ||
        entry.head !== Number(row.first_kept) ||
        createHash('sha256')
          .update(model[0].content.map((part) => part.text).join(''))
          .digest('hex') !== placements[0].summary_sha256
      )
        fail('placement-entry-mismatch');
      if (placements[0].attempt_id !== row.attempt_id) {
        const winner = tx.getSync<ResearchSummaryAttempt>(
          'SELECT * FROM closure_pi_attempts WHERE attempt_id=?',
          placements[0].attempt_id,
        );
        if (
          !winner ||
          winner.conversation_id !== row.conversation_id ||
          winner.task_id !== row.task_id ||
          winner.phase !== row.phase ||
          row.status === 'settled' ||
          winner.carrier_attempt === null ||
          row.carrier_attempt === null ||
          winner.carrier_attempt <= row.carrier_attempt
        )
          fail('placement-attempt-mismatch');
      }
      if (
        saved &&
        hash(JSON.parse(placements[0].source_entry_ids_json)) !==
          hash(object(object(fact).coverage).entryIds)
      )
        fail('placement-coverage-mismatch');
    } else if (row.status === 'settled') fail('placement-result-unavailable');
  }
  return { original, cardRunId: card.run_id, ownershipAtMs };
}
