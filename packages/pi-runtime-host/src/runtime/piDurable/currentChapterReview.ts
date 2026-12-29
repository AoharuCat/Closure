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
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from './nativeSessionPresentationWitness';

const object = z.record(z.string(), z.unknown());
const operationSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    originalRequestId: z.string().min(1),
  })
  .strict();
const snapshotSchema = z.object({
  runId: z.string().min(1),
  projectPath: z.string().min(1),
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
  episode_outlines: z.array(z.object({ id: z.string().min(1), index: z.number() })),
  novel: z.object({
    chapters: z.array(z.object({ id: z.string().min(1), sort_order: z.number().optional() })),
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
const canRead = (permissions: readonly string[]) =>
  permissions.some((permission) =>
    ['*', 'discussion', 'execution', 'readonly', 'suggest', 'auto'].includes(permission),
  );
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
  role: z.string().min(1),
  toolOccurrence: z.unknown().optional(),
});
const positiveId = z.number().int().positive().safe();
const chapterOriginSchema = z.object({
  version: z.literal(1),
  executionKey: z.string().min(1),
  parent: operationSchema,
  parentBindingHash: z.string().regex(/^[0-9a-f]{64}$/),
  conversationId: z.string().regex(/^[1-9][0-9]*$/),
  occurrence: z.unknown(),
  submissionId: positiveId,
  inputEntryId: positiveId,
  taskId: positiveId,
  toolTaskId: positiveId,
  paramsHash: z.string().regex(/^[0-9a-f]{64}$/),
  callArgumentsHash: z.string().regex(/^[0-9a-f]{64}$/),
  preparedOrigin: z.unknown(),
  child: z.object({
    sessionId: z.string(),
    requestId: z.string(),
    invocationKey: z.string(),
    role: z.string(),
    attempt: positiveId,
  }),
});

class LiveInFlightSourceError extends Error {
  constructor() {
    super('chapter-review-source-live-in-flight');
  }
}

class SessionAbortedSourceError extends Error {
  constructor() {
    super('chapter-review-source-session-aborted');
  }
}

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
  const record = (
    table: 'entries' | 'tasks' | 'submissions',
    id: unknown,
    conversationId: string,
  ) => {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw new Error('chapter-review-source-record-invalid');
    const row = db
      .prepare(`SELECT record FROM ${table} WHERE id=? AND conversation_id=?`)
      .get(id, Number(conversationId)) as { record: string } | undefined;
    const value = object.parse(JSON.parse(row?.record ?? 'null'));
    if (value.id !== id || String(value.conversationId) !== conversationId)
      throw new Error('chapter-review-source-record-mismatch');
    return value;
  };
  while (next) {
    const ref: PiNativeOperationRef = next;
    const key = JSON.stringify([ref.sessionId, ref.originalRequestId]);
    if (ref.projectPath !== projectPath || seen.has(key) || seen.size >= 64)
      throw new Error('chapter-review-source-lineage-invalid');
    seen.add(key);
    const maps = db
      .prepare(
        "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot') LIMIT 2",
      )
      .all(projectPath, ref.sessionId) as {
      conversation_id: string;
      map_kind: string;
      parent_business_id: string | null;
    }[];
    if (
      maps.length !== 1 ||
      !/^[1-9][0-9]*$/.test(maps[0].conversation_id) ||
      (expectedConversation !== undefined && maps[0].conversation_id !== expectedConversation)
    )
      throw new Error('chapter-review-source-map-invalid');
    const map = maps[0];
    const row = db
      .prepare(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      )
      .get(map.conversation_id, ref.originalRequestId) as { binding_json: string } | undefined;
    const binding = object.parse(JSON.parse(row?.binding_json ?? 'null'));
    const frozen = authoritySchema.parse(binding.authority);
    const current = db
      .prepare(
        "SELECT actor,project_path,cancelled,cancel_generation,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      )
      .get(map.conversation_id) as
      | {
          actor: string;
          project_path: string;
          cancelled: number;
          cancel_generation: number;
          permissions_json: string;
        }
      | undefined;
    if (current && current.cancelled !== 0) {
      throw new SessionAbortedSourceError();
    }
    if (
      String(binding.conversationId) !== map.conversation_id ||
      binding.requestId !== ref.originalRequestId ||
      frozen.projectPath !== projectPath ||
      (expectedHash !== undefined && canonicalJsonHash(binding as Json) !== expectedHash) ||
      current?.actor !== frozen.actor ||
      current.project_path !== projectPath ||
      current.cancelled !== 0 ||
      current.cancel_generation !== frozen.cancelGeneration ||
      !canRead(frozen.permissions) ||
      !canRead(z.array(z.string()).parse(JSON.parse(current.permissions_json)))
    )
      throw new Error('chapter-review-source-cancelled-or-unreadable');
    const submissions = db
      .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=? LIMIT 2')
      .all(Number(map.conversation_id), ref.originalRequestId) as {
      record: string;
    }[];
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
    const hasActiveUnabortedGeneration = () => {
      const taskRows = db
        .prepare(
          "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.generation' LIMIT 64",
        )
        .all(Number(map.conversation_id)) as { record: string }[];
      return taskRows.some((r) => {
        const t = object.parse(JSON.parse(r.record));
        const st = object.parse(t.state);
        return (
          t.abortRequested === false &&
          (st.status === 'running' || st.status === 'waiting') &&
          !Object.hasOwn(st, 'outcome')
        );
      });
    };
    const isPausedUnansweredChapterRoot = () => {
      if (lineage.length !== 0) return false;
      if (
        submission.type !== 'input' ||
        submission.status !== 'unanswered' ||
        submission.answer !== undefined
      )
        return false;
      if (submission.reason !== 'domain-wait') return false;
      if (
        String(submission.conversationId) !== map.conversation_id ||
        submission.requestId !== ref.originalRequestId
      )
        return false;
      if (
        snapshot.rootSource !== 'chapter-chain' ||
        !UNANSWERED_PAUSED_CHAPTER_ROOT_ROLES.has(snapshot.rootRole)
      )
        return false;
      const taskRows = db
        .prepare('SELECT record FROM tasks WHERE conversation_id=? LIMIT 257')
        .all(Number(map.conversation_id)) as { record: string }[];
      if (taskRows.length > 256) return false;
      return taskRows.every((r) => {
        const t = object.parse(JSON.parse(r.record));
        return String(t.conversationId) === map.conversation_id && t.abortRequested === false;
      });
    };
    // Reuse the native read-only request/producer proof, including abortRequested
    // and terminal outcome. A missing/unfinished source cannot restore controls.
    if (liveInFlightParentKey === key) {
      if (
        submission.type !== 'input' ||
        (submission.status !== 'placed' && submission.status !== 'done') ||
        String(submission.conversationId) !== map.conversation_id ||
        submission.requestId !== ref.originalRequestId
      ) {
        throw new Error('chapter-review-source-in-flight-mismatch');
      }
      if (submission.answer !== undefined) {
        const answer = record('entries', submission.answer, map.conversation_id);
        const answerTask = record('tasks', answer.byTaskId, map.conversation_id);
        const answerState = object.parse(answerTask.state);
        if (
          answerTask.abortRequested !== false ||
          (answerState.status !== 'running' && answerState.status !== 'waiting') ||
          Object.hasOwn(answerState, 'outcome')
        )
          throw new Error('chapter-review-source-in-flight-mismatch');
      } else if (submission.status !== 'placed' || !hasActiveUnabortedGeneration()) {
        throw new Error('chapter-review-source-in-flight-mismatch');
      }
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
      // P2-2: Valid paused director / plan-review child root whose submission is
      // legitimately unanswered due to domain-wait (e.g., author-waiting pause).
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
        canonicalJsonHash(parent as Json) !==
        canonicalJsonHash({
          operation: origin.operation,
          role: origin.role,
          ...(origin.toolOccurrence === undefined ? {} : { toolOccurrence: origin.toolOccurrence }),
        } as Json)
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
          canonicalJsonHash(proof.parent) !== canonicalJsonHash(parent.operation) ||
          canonicalJsonHash(proof.occurrence as Json) !==
            canonicalJsonHash(parent.toolOccurrence as Json) ||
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
        const generationState = object.parse(generation.state);
        if (
          lineage.length === 1 &&
          tool.abortRequested === false &&
          toolState.status === 'running' &&
          !Object.hasOwn(toolState, 'outcome') &&
          generation.abortRequested === false &&
          (generationState.status === 'running' || generationState.status === 'waiting') &&
          !Object.hasOwn(generationState, 'outcome')
        ) {
          liveInFlightParentKey = JSON.stringify([
            parent.operation.sessionId,
            parent.operation.originalRequestId,
          ]);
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
          if (lineage.length === 1) {
            acceptedToolParentKey = JSON.stringify([
              parent.operation.sessionId,
              parent.operation.originalRequestId,
            ]);
          }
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
      expectedConversation = z
        .string()
        .regex(/^[1-9][0-9]*$/)
        .parse(frozen.revisions['origin-parent-conversation']);
      expectedHash = z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .parse(frozen.revisions['origin-original-binding-hash']);
      if (frozen.revisions['origin-tool-occurrence'] !== undefined)
        parseNativeLiveToolOccurrence(JSON.parse(frozen.revisions['origin-tool-occurrence']));
    }
    if ((next?.sessionId ?? null) !== map.parent_business_id)
      throw new Error('chapter-review-source-required-parent-unproven');
  }
  for (let index = 0; index < lineage.length; index++) {
    if (
      lineage[index].parents !== undefined &&
      canonicalJsonHash(lineage[index].parents as unknown as Json) !==
        canonicalJsonHash(lineage.slice(index + 1).map((node) => node.ref) as unknown as Json)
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
      } // A stale foreign row cannot invalidate a valid scoped row.
    };
    const mappings = db
      .prepare(
        "SELECT project_path,conversation_id FROM closure_pi_session_map WHERE map_kind='session' AND business_id=?",
      )
      .all(input.sessionId) as { project_path: string; conversation_id: string }[];
    const scoped = mappings.filter((row) => sameProject(row.project_path));
    if (scoped.length !== 1 || !/^[1-9][0-9]*$/.test(scoped[0].conversation_id)) return absent();
    const parentAuthority = db
      .prepare(
        "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      )
      .get(scoped[0].conversation_id) as { cancelled: number } | undefined;
    const parentSessionCancelled = parentAuthority?.cancelled === 1;
    const rows = db
      .prepare(
        'SELECT c.*,v.snapshot_hash AS version_hash,v.snapshot_json,v.operation_json,v.binding_hash,v.actor AS version_actor,v.created_at_ms FROM closure_pi_chapter_current c LEFT JOIN closure_pi_chapter_checkpoints v ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision WHERE c.parent_session_id=?',
      )
      .all(input.sessionId) as {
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
    }[];
    const current = rows.filter((row) => sameProject(row.project_path));
    if (current.length !== 1) return absent();
    const row = current[0];
    // Absence of a native pointer is a lawful direct/legacy stub. Only a proven
    // scoped paused pointer may mark this exact run's display unavailable.
    if (row.status === 'paused') {
      unavailable = currentChapterReviewUnavailableSchema.parse({
        projectPath: input.projectPath,
        sessionId: input.sessionId,
        runId: row.run_id,
        unavailableReason: parentSessionCancelled ? 'session-aborted' : 'checkpoint-unavailable',
      });
      if (Number.isSafeInteger(row.created_at_ms) && row.created_at_ms >= 0)
        unavailable = { ...unavailable, at: row.created_at_ms };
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
    if (canonicalJsonHash(raw as Json) !== row.snapshot_hash) return absent();
    const rawObj =
      raw !== null && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : null;
    const isRowRaw = rawObj?.runId === row.run_id && rawObj?.projectPath === row.project_path;
    // Resumable error/aborted checkpoints reuse pointerStatus='paused' for durable recovery,
    // not as a corrupted human-review pause. Return clean absence without unavailable flag.
    if (
      isRowRaw &&
      (rawObj?.status === 'error' || rawObj?.status === 'aborted') &&
      rawObj?.resumable === true
    ) {
      unavailable = null;
      return absent();
    }
    if (isRowRaw && rawObj?.status === 'aborted') {
      if (unavailable) {
        unavailable = currentChapterReviewUnavailableSchema.parse({
          ...unavailable,
          unavailableReason: 'session-aborted',
        });
      }
      return absent();
    }
    if (parentSessionCancelled) return absent();
    if (!existsSync(projectFile)) return absent();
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
      canonicalJsonHash(saved.operation) !== canonicalJsonHash(operation) ||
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
    if (
      !stage ||
      (!snapshot.escalatePause &&
        stage === 'final' &&
        Object.hasOwn(snapshot.artifacts, 'chapter_accept'))
    )
      return absent();
    if (stage === 'brief') {
      const brief = chapterBriefSchema.safeParse(snapshot.artifacts.chapter_brief);
      if (
        !brief.success ||
        !Object.entries(brief.data).some(
          ([key, value]) => key !== 'readiness' && hasBriefContent(value),
        )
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
      .object({ episodeId: z.string().min(1) })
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
    const summary = summarizeRunSnapshot(snapshot, { pausedStage: stage });
    if (
      snapshot.escalatePause &&
      !(
        (stage === 'brief' && summary.planEscalate) ||
        (stage === 'final' &&
          summary.routeDecision?.decision === 'escalate_user' &&
          summary.escalateFindings)
      )
    )
      return absent();
    const isPreChapterStage =
      stage === 'brief' || Boolean(snapshot.escalatePause && summary.planEscalate);
    if (!chapterId && !isPreChapterStage) return absent();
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
        ? summary.planEscalate
          ? { runId: row.run_id, escalatePause: true, planEscalate: summary.planEscalate }
          : {
              runId: row.run_id,
              escalatePause: true,
              routeDecision: summary.routeDecision,
              escalateFindings: summary.escalateFindings,
            }
        : {
            runId: row.run_id,
            pausedStage: stage,
            incompleteOutput: summary.incompleteOutput,
            draftContent: summary.draftContent,
            briefContent: summary.briefContent,
            revisionGuard: summary.revisionGuard,
            researchSuspension: summary.researchSuspension,
            reviewSummary: summary.reviewSummary,
            lintReport: summary.lintReport,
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
    else if (error instanceof SessionAbortedSourceError && unavailable) {
      unavailable = currentChapterReviewUnavailableSchema.parse({
        ...unavailable,
        unavailableReason: 'session-aborted',
      });
    }
    return absent(); // A proven paused pointer retains its unavailable identity on projection failure.
  } finally {
    db?.close();
  }
}
