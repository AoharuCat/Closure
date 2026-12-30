import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CHAPTER_CHECKPOINT_STAGES, summarizeRunSnapshot } from '@closure/desktop-agent';
import {
  AUTHENTICITY_FLAG_VALUES,
  FINDING_BASIS_VALUES,
  REVIEW_ATTRIBUTION_VALUES,
  WORKSPACE_DIRECTORY_NAME,
  currentChapterReviewSchema,
  currentChapterReviewUnavailableSchema,
  researchSuspensionSchema,
  resolveChapterIdForEpisode,
  type CurrentChapterReviewRead,
  type CurrentChapterReviewUnavailable,
  type Json,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
} from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  OPERATION_CALL_KEY_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from './nativeOperation';
import { sqliteDbAsReadTx } from './nativeChapterPreparedOrigin';
import {
  parseNativeLiveToolOccurrence,
  qualifyNativeAcceptedToolProducer,
  qualifyNativeOriginalAnswer,
} from './nativeOriginalRequestWitness';
import { isArchivedEnhancedGoalState } from './enhancedGoalLifecycle';
import { nativeEnhancedGoalId, type NativeEnhancedGoalState } from './nativeEnhancedGoalStore';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from './nativeSessionPresentationWitness';

const object = z.record(z.string(), z.unknown());
const nonEmpty = z.string().min(1);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const posIntStr = z.string().regex(/^[1-9][0-9]*$/);
const hash = (value: unknown) => canonicalJsonHash(value as Json);
const queryOne = <T>(db: Database.Database, sql: string, ...params: unknown[]) =>
  db.prepare(sql).get(...params) as T | undefined;
const queryAll = <T>(db: Database.Database, sql: string, ...params: unknown[]) =>
  db.prepare(sql).all(...params) as T[];
const operationSchema = z
  .object({ projectPath: nonEmpty, sessionId: nonEmpty, originalRequestId: nonEmpty })
  .strict();
const snapshotSchema = z.object({
  runId: nonEmpty,
  projectPath: nonEmpty,
  status: z.literal('paused'),
  currentNodeId: z.string(),
  completedNodes: z.array(z.string()),
  pendingNodes: z.array(z.string()),
  artifacts: object,
  review: z
    .object({
      verdict: z.string().optional(),
      summary: z.string().optional(),
      reasons: z.array(z.string()).optional(),
    })
    .nullable(),
  archive: z
    .object({
      versionId: z.string(),
      archivedAt: z.string().optional(),
      promptFiles: z.array(z.string()).optional(),
    })
    .nullable(),
  delivery: z.object({ deliveryId: z.string() }).nullable(),
  feedback: z.object({ feedbackId: z.string() }).nullable(),
  errors: z.array(z.string()).optional(),
  revisionCount: z.number().int().nonnegative().safe().optional(),
  escalatePause: z.literal(true).optional(),
});
const projectSchema = z.object({
  episode_outlines: z.array(z.object({ id: nonEmpty, index: z.number() })),
  novel: z.object({
    chapters: z.array(z.object({ id: nonEmpty, sort_order: z.number().optional() })),
  }),
});
// Persisted Reader-Audit output has already passed the producer's defaults and
// enum normalization. Require those typed facts, rather than a synthesized summary.
const auditSchema = z.object({
  verdict: z.string().refine((value) => value.trim().length > 0),
  summary: z.string(),
  dimensions: z.array(
    z.object({
      name: z.string(),
      findings: z.array(
        z.object({
          severity: z.enum(['block', 'warn', 'info']),
          quote: z.string().min(1),
          location: z.string().min(1),
          explanation: z.string(),
          subClass: z.string().optional(),
          attribution: z.enum(REVIEW_ATTRIBUTION_VALUES).optional(),
          source: z.enum(['lint', 'agent']).optional(),
          flag: z.enum(AUTHENTICITY_FLAG_VALUES).optional(),
          basis: z.enum(FINDING_BASIS_VALUES).optional(),
        }),
      ),
    }),
  ),
  reasons: z.array(z.string()),
});
const authoritySchema = z.object({
  actor: z.literal(DEFAULT_NATIVE_DIALOGUE_ACTOR),
  projectPath: z.string(),
  cancelGeneration: z.number().int().nonnegative().safe(),
  permissions: z.array(z.string()),
  revisions: z.record(z.string(), z.string()),
});
const canRead = (p: readonly string[]) =>
  p.some((x) => ['*', 'discussion', 'execution', 'readonly', 'suggest', 'auto'].includes(x));
const hasBriefContent = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.trim().length > 0
    : typeof value === 'number'
      ? Number.isFinite(value)
      : typeof value === 'boolean'
        ? true
        : Array.isArray(value)
          ? value.some(hasBriefContent)
          : value !== null &&
            typeof value === 'object' &&
            Object.values(value).some(hasBriefContent);
const parentSchema = z.object({
  operation: operationSchema,
  role: nonEmpty,
  toolOccurrence: z.unknown().optional(),
});
const positiveId = z.number().int().positive().safe();
const chapterOriginSchema = z.object({
  version: z.literal(1),
  executionKey: nonEmpty,
  parent: operationSchema,
  parentBindingHash: sha,
  conversationId: z.string().regex(/^[1-9][0-9]*$/),
  occurrence: z.unknown(),
  submissionId: positiveId,
  inputEntryId: positiveId,
  taskId: positiveId,
  toolTaskId: positiveId,
  paramsHash: sha,
  callArgumentsHash: sha,
  preparedOrigin: z.unknown(),
  child: z.object({
    sessionId: z.string(),
    requestId: z.string(),
    invocationKey: z.string(),
    role: z.string(),
    attempt: positiveId,
  }),
});

const isEnhancedGoalOwnedPause = (
  db: Database.Database,
  operation: PiNativeOperationRef,
  sessionId: string,
  runId: string,
  artifacts: Record<string, unknown>,
): boolean => {
  const goalKey = `chapter:${JSON.stringify({ sessionId, runId })}`;
  const goalRow = queryOne<{ operation_json: string; goal_key: string; state_json: string }>(
    db,
    'SELECT operation_json,goal_key,state_json FROM closure_pi_enhanced_goals WHERE goal_id=?',
    nativeEnhancedGoalId({ operation, goalKey }),
  );
  const opHash = hash(operation);
  if (
    !goalRow ||
    goalRow.goal_key !== goalKey ||
    hash(JSON.parse(goalRow.operation_json)) !== opHash
  )
    return false;
  const st = JSON.parse(goalRow.state_json) as NativeEnhancedGoalState;
  if (
    ['cancelled', 'unverified'].includes(st.stage) ||
    (st.publication?.status === 'confirmed' &&
      st.processingReason === 'original-goal-incomplete-after-effects') ||
    isArchivedEnhancedGoalState(st) ||
    (st.family !== 'write' && st.family !== 'revise') ||
    st.ref?.goalKey !== goalKey ||
    hash(st.ref.operation) !== opHash
  )
    return false;
  if (!st.completed) return true;
  const desc = artifacts.native_enhanced_chapter as
    | { deliveryMode?: unknown; input?: unknown }
    | undefined;
  const cand = artifacts.native_enhanced_discussion_candidate;
  return (
    st.publication?.status === 'confirmed' &&
    desc?.deliveryMode === 'final-review-candidate' &&
    (st.input === undefined || hash(desc.input) === hash(st.input)) &&
    Boolean(cand && typeof cand === 'object' && !Array.isArray(cand)) &&
    hash(cand) === hash(st.publication.receipt)
  );
};

const isLiveTask = (
  t: Record<string, unknown>,
  st: Record<string, unknown>,
  statuses = ['running', 'waiting'],
) =>
  t.abortRequested === false &&
  statuses.includes(String(st.status)) &&
  !Object.hasOwn(st, 'outcome');

class LiveInFlightSourceError extends Error {}
class SessionAbortedSourceError extends Error {}
const UNANSWERED_PAUSED_CHAPTER_ROOT_ROLES = new Set([
  'director',
  'plan-review',
  'brief-reviewer-node',
  'brief-reviewer-agent',
]);

/** Exact original requests only; this read neither requires nor renews an execution lease. */
function qualifySourceLineage(
  db: Database.Database,
  projectPath: string,
  operation: PiNativeOperationRef,
  bindingHash: string,
  invocationKey: string,
): void {
  const seen = new Set<string>();
  const lineage: { ref: PiNativeOperationRef; parents?: readonly PiNativeOperationRef[] }[] = [];
  let next: PiNativeOperationRef | undefined = operation;
  let expectedHash: string | undefined = bindingHash;
  let expectedConversation: string | undefined;
  let liveInFlightParentKey: string | undefined;
  let acceptedToolParentKey: string | undefined;
  const record = (table: 'entries' | 'tasks' | 'submissions', id: unknown, cid: string) => {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new Error('chapter-review-source-record-invalid');
    const row = queryOne<{ record: string }>(
      db,
      `SELECT record FROM ${table} WHERE id=? AND conversation_id=?`,
      id,
      Number(cid),
    );
    const value = object.parse(JSON.parse(row?.record ?? 'null'));
    if (value.id !== id || String(value.conversationId) !== cid)
      throw new Error('chapter-review-source-record-mismatch');
    return value;
  };
  while (next) {
    const ref: PiNativeOperationRef = next;
    const key = JSON.stringify([ref.sessionId, ref.originalRequestId]);
    if (ref.projectPath !== projectPath || seen.has(key) || seen.size >= 64)
      throw new Error('chapter-review-source-lineage-invalid');
    seen.add(key);
    const maps = queryAll<{
      conversation_id: string;
      map_kind: string;
      parent_business_id: string | null;
    }>(
      db,
      "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot') LIMIT 2",
      projectPath,
      ref.sessionId,
    );
    if (
      maps.length !== 1 ||
      !/^[1-9][0-9]*$/.test(maps[0].conversation_id) ||
      (expectedConversation !== undefined && maps[0].conversation_id !== expectedConversation)
    )
      throw new Error('chapter-review-source-map-invalid');
    const map = maps[0];
    const row = queryOne<{ binding_json: string }>(
      db,
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      map.conversation_id,
      ref.originalRequestId,
    );
    const binding = object.parse(JSON.parse(row?.binding_json ?? 'null'));
    const frozen = authoritySchema.parse(binding.authority);
    const current = queryOne<{
      actor: string;
      project_path: string;
      cancelled: number;
      cancel_generation: number;
      permissions_json: string;
    }>(
      db,
      "SELECT actor,project_path,cancelled,cancel_generation,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      map.conversation_id,
    );
    if (current && current.cancelled !== 0) throw new SessionAbortedSourceError();
    if (
      String(binding.conversationId) !== map.conversation_id ||
      binding.requestId !== ref.originalRequestId ||
      frozen.projectPath !== projectPath ||
      (expectedHash !== undefined && hash(binding) !== expectedHash) ||
      current?.actor !== frozen.actor ||
      current.project_path !== projectPath ||
      current.cancelled !== 0 ||
      current.cancel_generation !== frozen.cancelGeneration ||
      !canRead(frozen.permissions) ||
      !canRead(z.array(z.string()).parse(JSON.parse(current.permissions_json)))
    )
      throw new Error('chapter-review-source-cancelled-or-unreadable');
    const submissions = queryAll<{ record: string }>(
      db,
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=? LIMIT 2',
      Number(map.conversation_id),
      ref.originalRequestId,
    );
    if (submissions.length !== 1) throw new Error('chapter-review-source-request-unavailable');
    const submission = object.parse(JSON.parse(submissions[0].record));
    const input = record('entries', submission.entry, map.conversation_id);
    if (input.kind !== 'pi.user') throw new Error('chapter-review-source-input-invalid');
    const snapshot = parseNativeOperationSnapshot(frozen.revisions[OPERATION_REVISION]);
    if (
      snapshot.projectPath !== projectPath ||
      snapshot.sessionId !== ref.sessionId ||
      snapshot.originalRequestId !== ref.originalRequestId ||
      (snapshot.rootKind ?? 'oneshot') !== map.map_kind ||
      (lineage.length === 0 && snapshot.rootSource !== 'chapter-chain')
    )
      throw new Error('chapter-review-source-operation-mismatch');
    const hasActiveUnabortedGeneration = () =>
      queryAll<{ record: string }>(
        db,
        "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.generation' LIMIT 64",
        Number(map.conversation_id),
      ).some((r) => {
        const t = object.parse(JSON.parse(r.record));
        return isLiveTask(t, object.parse(t.state));
      });
    const isPausedUnansweredChapterRoot = () => {
      if (
        lineage.length !== 0 ||
        submission.type !== 'input' ||
        submission.status !== 'unanswered' ||
        submission.answer !== undefined ||
        submission.reason !== 'domain-wait' ||
        String(submission.conversationId) !== map.conversation_id ||
        submission.requestId !== ref.originalRequestId ||
        snapshot.rootSource !== 'chapter-chain' ||
        !UNANSWERED_PAUSED_CHAPTER_ROOT_ROLES.has(snapshot.rootRole)
      )
        return false;
      const taskRows = queryAll<{ record: string }>(
        db,
        'SELECT record FROM tasks WHERE conversation_id=? LIMIT 257',
        Number(map.conversation_id),
      );
      return (
        taskRows.length <= 256 &&
        taskRows.every((r) => {
          const t = object.parse(JSON.parse(r.record));
          return String(t.conversationId) === map.conversation_id && t.abortRequested === false;
        })
      );
    };
    // Reuse the native read-only request/producer proof, including abortRequested
    // and terminal outcome. A missing/unfinished source cannot restore controls.
    if (liveInFlightParentKey === key) {
      if (
        submission.type !== 'input' ||
        (submission.status !== 'placed' && submission.status !== 'done') ||
        String(submission.conversationId) !== map.conversation_id ||
        submission.requestId !== ref.originalRequestId
      )
        throw new Error('chapter-review-source-in-flight-mismatch');
      if (submission.answer !== undefined) {
        const answer = record('entries', submission.answer, map.conversation_id);
        const answerTask = record('tasks', answer.byTaskId, map.conversation_id);
        if (!isLiveTask(answerTask, object.parse(answerTask.state)))
          throw new Error('chapter-review-source-in-flight-mismatch');
      } else if (submission.status !== 'placed' || !hasActiveUnabortedGeneration())
        throw new Error('chapter-review-source-in-flight-mismatch');
    } else if (
      acceptedToolParentKey === key &&
      submission.type === 'input' &&
      submission.status === 'placed' &&
      submission.answer === undefined &&
      String(submission.conversationId) === map.conversation_id &&
      submission.requestId === ref.originalRequestId &&
      hasActiveUnabortedGeneration()
    ) {
      liveInFlightParentKey = key;
    } else if (isPausedUnansweredChapterRoot()) {
      // Valid paused director / plan-review child root unanswered due to domain-wait.
    } else {
      const answer = record('entries', submission.answer, map.conversation_id);
      const answerTask = record('tasks', answer.byTaskId, map.conversation_id);
      qualifyNativeOriginalAnswer({
        conversationId: map.conversation_id,
        originalRequestId: ref.originalRequestId,
        submission,
        answer,
        task: answerTask,
      });
    }
    lineage.push({ ref, parents: snapshot.parentLineage });
    next = undefined;
    expectedHash = undefined;
    expectedConversation = undefined;
    if (snapshot.parentOperation !== undefined) {
      const parent = parentSchema.parse(snapshot.parentOperation);
      const origin = z
        .object({
          kind: z.literal('operation'),
          operation: operationSchema,
          role: z.string(),
          toolOccurrence: z.unknown().optional(),
        })
        .parse(JSON.parse(frozen.revisions[OPERATION_ORIGIN_REVISION] ?? 'null'));
      if (
        hash(parent) !==
        hash({
          operation: origin.operation,
          role: origin.role,
          ...(origin.toolOccurrence === undefined ? {} : { toolOccurrence: origin.toolOccurrence }),
        })
      )
        throw new Error('chapter-review-source-parent-mismatch');
      if (parent.toolOccurrence !== undefined) parseNativeLiveToolOccurrence(parent.toolOccurrence);
      next = parent.operation;
      expectedConversation = frozen.revisions['origin-parent-conversation'];
      expectedHash = frozen.revisions['origin-original-binding-hash'];
      if (parent.toolOccurrence !== undefined && snapshot.rootSource === 'chapter-chain') {
        const proof = chapterOriginSchema.parse(
          JSON.parse(frozen.revisions['closure.chapter-execution'] ?? 'null'),
        );
        const occurrence = parseNativeLiveToolOccurrence(proof.occurrence);
        if (
          hash(proof.parent) !== hash(parent.operation) ||
          hash(proof.occurrence) !== hash(parent.toolOccurrence) ||
          proof.child.sessionId !== ref.sessionId ||
          proof.child.requestId !== ref.originalRequestId ||
          proof.child.invocationKey !== snapshot.rootInvocationKey ||
          proof.child.role !== snapshot.rootRole ||
          proof.child.attempt !== snapshot.rootAttempt ||
          occurrence.toolName !== 'write_chapter' ||
          snapshot.rootCallKey !== `${proof.child.invocationKey}#${proof.child.attempt}` ||
          frozen.revisions[OPERATION_CALL_KEY_REVISION] !== proof.child.invocationKey ||
          proof.executionKey !==
            `chapter:${parent.operation.sessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}` ||
          (lineage.length === 1 && proof.executionKey !== invocationKey)
        )
          throw new Error('chapter-review-source-producer-mismatch');
        const tool = record('tasks', proof.toolTaskId, proof.conversationId);
        const generation = record('tasks', proof.taskId, proof.conversationId);
        const toolState = object.parse(tool.state);
        const parentKey = JSON.stringify([
          parent.operation.sessionId,
          parent.operation.originalRequestId,
        ]);
        if (
          lineage.length === 1 &&
          isLiveTask(tool, toolState, ['running']) &&
          isLiveTask(generation, object.parse(generation.state))
        ) {
          liveInFlightParentKey = parentKey;
        } else {
          const outcome = object.parse(toolState.outcome);
          const resultId = object.parse(outcome.result).entryId;
          const assistantId = Number(occurrence.sourceMessageId.slice(3));
          qualifyNativeAcceptedToolProducer(
            {
              ...proof,
              originalRequestId: parent.operation.originalRequestId,
              occurrence,
              submission: record('submissions', proof.submissionId, proof.conversationId),
              inputEntry: record('entries', proof.inputEntryId, proof.conversationId),
              assistant: record('entries', assistantId, proof.conversationId),
              generation,
              tool,
              result: record('entries', resultId, proof.conversationId),
            },
            { tx: sqliteDbAsReadTx(db), projectPath },
          );
          if (lineage.length === 1) acceptedToolParentKey = parentKey;
        }
        if (
          (expectedConversation !== undefined && expectedConversation !== proof.conversationId) ||
          (expectedHash !== undefined && expectedHash !== proof.parentBindingHash)
        )
          throw new Error('chapter-review-source-parent-binding-mismatch');
        expectedConversation = proof.conversationId;
        expectedHash = proof.parentBindingHash;
      }
    } else if (frozen.revisions['origin-original-request'] !== undefined) {
      // Ordinary native child requests capture these exact references at intake.
      next = operationSchema.parse({
        projectPath,
        sessionId: frozen.revisions['origin-session'],
        originalRequestId: frozen.revisions['origin-original-request'],
      });
      expectedConversation = posIntStr.parse(frozen.revisions['origin-parent-conversation']);
      expectedHash = sha.parse(frozen.revisions['origin-original-binding-hash']);
      if (frozen.revisions['origin-tool-occurrence'] !== undefined)
        parseNativeLiveToolOccurrence(JSON.parse(frozen.revisions['origin-tool-occurrence']));
    }
    if ((next?.sessionId ?? null) !== map.parent_business_id)
      throw new Error('chapter-review-source-required-parent-unproven');
  }
  for (let index = 0; index < lineage.length; index++) {
    if (
      lineage[index].parents !== undefined &&
      hash(lineage[index].parents) !== hash(lineage.slice(index + 1).map((node) => node.ref))
    )
      throw new Error('chapter-review-source-lineage-mismatch');
  }
  if (liveInFlightParentKey !== undefined) throw new LiveInFlightSourceError();
}

/** Detached presentation only: one readonly snapshot, no host, reconciliation, claim or native admission. */
export function readCurrentChapterReview(input: {
  projectPath: string;
  sessionId: string;
}): CurrentChapterReviewRead {
  let db: Database.Database | undefined;
  let unavailable: CurrentChapterReviewUnavailable | null = null;
  const absent = (): CurrentChapterReviewRead => ({ review: null, unavailable });
  try {
    assertSafePath(input.projectPath);
    const physical = realpathSync.native(path.resolve(input.projectPath));
    const database = path.join(physical, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const projectFile = path.join(physical, 'project.yaml');
    assertWithinProject(physical, database);
    if (!input.sessionId || !existsSync(database)) return absent();
    db = openManagedSqliteDatabase(database, { readonly: true });
    db.exec('BEGIN');
    const sameProject = (saved: string) => {
      try {
        assertSafePath(saved);
        return (
          normalizeProjectKey(realpathSync.native(path.resolve(saved))) ===
          normalizeProjectKey(physical)
        );
      } catch {
        return false;
      }
    };
    const scoped = queryAll<{ project_path: string; conversation_id: string }>(
      db,
      "SELECT project_path,conversation_id FROM closure_pi_session_map WHERE map_kind='session' AND business_id=?",
      input.sessionId,
    ).filter((row) => sameProject(row.project_path));
    if (scoped.length !== 1 || !/^[1-9][0-9]*$/.test(scoped[0].conversation_id)) return absent();
    const parentSessionCancelled =
      queryOne<{ cancelled: number }>(
        db,
        "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        scoped[0].conversation_id,
      )?.cancelled === 1;
    const rows = queryAll<{
      project_path: string;
      run_id: string;
      revision: number;
      snapshot_hash: string;
      version_hash: string;
      status: string;
      claim_id: string | null;
      snapshot_json: string;
      operation_json: string;
      binding_hash: string;
      version_actor: string;
      created_at_ms: number;
    }>(
      db,
      'SELECT c.*,v.snapshot_hash AS version_hash,v.snapshot_json,v.operation_json,v.binding_hash,v.actor AS version_actor,v.created_at_ms FROM closure_pi_chapter_current c LEFT JOIN closure_pi_chapter_checkpoints v ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision WHERE c.parent_session_id=?',
      input.sessionId,
    );
    const current = rows.filter((row) => sameProject(row.project_path));
    if (current.length !== 1) return absent();
    const row = current[0];
    if (row.status === 'paused') {
      unavailable = currentChapterReviewUnavailableSchema.parse({
        projectPath: input.projectPath,
        sessionId: input.sessionId,
        runId: row.run_id,
        unavailableReason: parentSessionCancelled ? 'session-aborted' : 'checkpoint-unavailable',
        ...(Number.isSafeInteger(row.created_at_ms) && row.created_at_ms >= 0
          ? { at: row.created_at_ms }
          : {}),
      });
    }
    assertWithinProject(physical, projectFile);
    if (
      row.status !== 'paused' ||
      row.claim_id !== null ||
      row.snapshot_hash !== row.version_hash ||
      row.version_actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
      Buffer.byteLength(row.snapshot_json) > 32 * 1024 * 1024
    )
      return absent();
    const raw: unknown = JSON.parse(row.snapshot_json);
    if (hash(raw) !== row.snapshot_hash) return absent();
    const rawObj =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
    const isRowRaw = rawObj?.runId === row.run_id && rawObj?.projectPath === row.project_path;
    if (
      isRowRaw &&
      (rawObj?.status === 'error' || rawObj?.status === 'aborted') &&
      rawObj?.resumable === true
    ) {
      unavailable = null;
      return absent();
    }
    if (isRowRaw && rawObj?.status === 'aborted') throw new SessionAbortedSourceError();
    if (parentSessionCancelled || !existsSync(projectFile)) return absent();
    const snapshot = snapshotSchema.parse(raw);
    if (snapshot.runId !== row.run_id || snapshot.projectPath !== row.project_path) return absent();
    const operation = operationSchema.parse(JSON.parse(row.operation_json));
    const saved = z
      .object({
        source: z.literal('chapter-chain'),
        attempt: z.literal(1),
        local: z.literal(true),
        operation: operationSchema,
        invocationKey: z.string(),
      })
      .parse(snapshot.artifacts.native_chapter_operation);
    const execution = z
      .object({
        version: z.literal(1),
        projectPath: z.string(),
        parentSessionId: z.string(),
        executionKey: z.string(),
      })
      .parse(snapshot.artifacts.native_chain_execution);
    if (
      hash(saved.operation) !== hash(operation) ||
      operation.projectPath !== row.project_path ||
      execution.projectPath !== row.project_path ||
      execution.parentSessionId !== input.sessionId ||
      execution.executionKey !== saved.invocationKey ||
      (saved.invocationKey !== `chapter:${input.sessionId}` &&
        !saved.invocationKey.startsWith(`chapter:${input.sessionId}:leaf:`))
    )
      return absent();
    qualifySourceLineage(db, row.project_path, operation, row.binding_hash, saved.invocationKey);
    const stage = Object.hasOwn(CHAPTER_CHECKPOINT_STAGES, snapshot.currentNodeId)
      ? CHAPTER_CHECKPOINT_STAGES[snapshot.currentNodeId as keyof typeof CHAPTER_CHECKPOINT_STAGES]
      : undefined;
    if (!stage) return absent();
    if (
      !snapshot.escalatePause &&
      stage === 'final' &&
      Object.hasOwn(snapshot.artifacts, 'chapter_accept')
    ) {
      if (
        isEnhancedGoalOwnedPause(db, operation, input.sessionId, row.run_id, snapshot.artifacts)
      ) {
        unavailable = null;
        db.exec('COMMIT');
      }
      return absent();
    }
    if (stage === 'brief') {
      const brief = chapterBriefSchema.safeParse(snapshot.artifacts.chapter_brief);
      if (
        !brief.success ||
        !Object.entries(brief.data).some(([k, v]) => k !== 'readiness' && hasBriefContent(v))
      )
        return absent();
    }
    if (stage === 'final' && !auditSchema.safeParse(snapshot.artifacts['review.latest']).success)
      return absent();
    const research = z
      .object({ suspended: z.unknown().optional() })
      .safeParse(snapshot.artifacts.research_brief);
    if (snapshot.artifacts.research_brief !== undefined && !research.success) return absent();
    if (
      research.success &&
      research.data.suspended !== undefined &&
      (stage !== 'draft' || !researchSuspensionSchema.safeParse(research.data.suspended).success)
    )
      return absent();
    const episode = z
      .object({ episodeId: nonEmpty })
      .parse(snapshot.artifacts.chapter_brief_input).episodeId;
    // Unlike loadProject(), this read never quarantines/repairs project files.
    const project = projectSchema.parse(
      readProjectDocumentRecordSync(physical, {
        throwOnError: true,
        throwOnMissing: true,
        assertPath: (fp) => assertWithinProject(physical, fp),
      }),
    );
    const chapterId = resolveChapterIdForEpisode(
      project.episode_outlines,
      project.novel.chapters,
      episode,
    );
    const s = summarizeRunSnapshot(snapshot, { pausedStage: stage });
    if (
      snapshot.escalatePause &&
      !(
        (stage === 'brief' && s.planEscalate) ||
        (stage === 'final' && s.routeDecision?.decision === 'escalate_user' && s.escalateFindings)
      )
    )
      return absent();
    if (!chapterId && !(stage === 'brief' || Boolean(snapshot.escalatePause && s.planEscalate)))
      return absent();
    const result = currentChapterReviewSchema.parse({
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      runId: row.run_id,
      revision: row.revision,
      snapshotHash: row.snapshot_hash,
      at: row.created_at_ms,
      chapterId: chapterId ?? '',
      episodeId: episode,
      summary: snapshot.escalatePause
        ? s.planEscalate
          ? { runId: row.run_id, escalatePause: true, planEscalate: s.planEscalate }
          : {
              runId: row.run_id,
              escalatePause: true,
              routeDecision: s.routeDecision,
              escalateFindings: s.escalateFindings,
            }
        : {
            runId: row.run_id,
            pausedStage: stage,
            incompleteOutput: s.incompleteOutput,
            draftContent: s.draftContent,
            briefContent: s.briefContent,
            revisionGuard: s.revisionGuard,
            researchSuspension: s.researchSuspension,
            reviewSummary: s.reviewSummary,
            lintReport: s.lintReport,
          },
    });
    // A malformed/missing artifact must not become an empty actionable review.
    if (
      'pausedStage' in result.summary &&
      ((stage === 'draft' &&
        !result.summary.researchSuspension &&
        !result.summary.incompleteOutput &&
        !result.summary.draftContent?.trim()) ||
        (stage === 'revision-guard' &&
          result.summary.revisionGuard?.verdict !== 'soft-violation') ||
        (stage === 'final' &&
          (!result.summary.draftContent?.trim() || !result.summary.reviewSummary)))
    )
      return absent();
    db.exec('COMMIT');
    return { review: result, unavailable: null };
  } catch (error) {
    if (error instanceof LiveInFlightSourceError) unavailable = null;
    else if (error instanceof SessionAbortedSourceError && unavailable)
      unavailable = currentChapterReviewUnavailableSchema.parse({
        ...unavailable,
        unavailableReason: 'session-aborted',
      });
    return absent(); // A proven paused pointer retains its unavailable identity on projection failure.
  } finally {
    db?.close();
  }
}
