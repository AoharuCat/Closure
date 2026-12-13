import type Database from 'better-sqlite3';
import { openManagedSqliteDatabase } from '../../db';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { compileReportSchema, type Json } from '@closure/shared-contracts';
import {
  workbenchRecallBasisSchema,
  workbenchRecallReadResultSchema,
  type WorkbenchRecallBasis,
  type WorkbenchRecallReadResult,
} from '@closure/shared-contracts';
import { workbenchOperationSchema } from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '../../ipc/pathGuard';
import { canonicalJsonHash } from '../storeRuntimeCore';
import {
  qualifyNativeOriginalAnswer,
  qualifyNativeAcceptedToolProducer,
  parseNativeLiveToolOccurrence,
} from './nativeOriginalRequestWitness';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from './nativeSessionPresentationWitness';
import { OPERATION_REVISION, parseNativeOperationSnapshot } from './nativeOperation';
import {
  parseNativeToolProducer,
  nativeToolSessionId,
  NATIVE_TOOL_PRODUCER_REVISION,
} from './nativeOperationTool';
import {
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../nativeChapterSourceReceipt';
import { readNativeBranchOrigin } from './nativeBranchOrigin';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import type { SqliteValue } from '@earendil-works/pi-durable/storage/sqlite';
import {
  workbenchRecallEvidenceRowSchema,
  workbenchRecallEvidenceInputSchema,
  type WorkbenchRecallIdentity,
  type WorkbenchRecallEvidenceInput,
  type WorkbenchRecallEvidenceResult,
} from '@closure/shared-contracts';
import { estimateTextTokens } from '@closure/shared-contracts';
import { readEvidenceHandleSchema } from '@closure/shared-contracts/agent-tools';
import { createHash } from 'node:crypto';

const object = z.record(z.string(), z.unknown());
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const fail = (reason: string): never => {
  throw new Error(`recall-${reason}`);
};
const recordLimit = 2 * 1024 * 1024;
const operationHash = (ref: import('@closure/shared-contracts').PiNativeOperationRef) =>
  canonicalJsonHash({
    projectPath: ref.projectPath,
    sessionId: ref.sessionId,
    originalRequestId: ref.originalRequestId,
  });
function parseRecord(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text) > recordLimit) return fail('record-budget');
  return object.parse(JSON.parse(text));
}
interface Checkpoint {
  project_path: string;
  parent_session_id: string;
  run_id: string;
  revision: number;
  snapshot_hash: string;
  snapshot_json: string;
  operation_json: string;
  binding_hash: string;
  actor: string;
  created_at_ms: number;
}

/** Existing native proof readers receive an explicitly read-only facade; mutation is impossible. */
function readonlyNativeReader(db: Database.Database): BetterSqliteTransactionContext {
  const getSync = <T extends object>(sql: string, ...args: SqliteValue[]) =>
    db.prepare(sql).get(...args) as T | undefined;
  const allSync = <T extends object>(sql: string, ...args: SqliteValue[]) =>
    db.prepare(sql).all(...args) as T[];
  const refuseWrite = (): never => fail('readonly-proof-mutation-refused');
  return {
    getSync,
    allSync,
    get: async <T extends object>(sql: string, ...args: SqliteValue[]) => getSync<T>(sql, ...args),
    all: async <T extends object>(sql: string, ...args: SqliteValue[]) => allSync<T>(sql, ...args),
    execSync: refuseWrite,
    runSync: refuseWrite,
    exec: async () => refuseWrite(),
    run: async () => refuseWrite(),
    runCounted: async () => refuseWrite(),
  };
}

/** Existing branch-origin reader validates the actual retained task/binding lineage. */
function retainedQueryRows(
  db: Database.Database,
  identity: WorkbenchRecallIdentity,
  onlyEntryId?: string,
) {
  const tx = readonlyNativeReader(db);
  const rawRows = db
    .prepare(`SELECT id,record FROM entries WHERE conversation_id=? AND id>? AND id<?
    AND json_extract(record,'$.kind')='pi.tool-result' ${onlyEntryId ? 'AND id=?' : ''} ORDER BY id LIMIT 129`)
    .all(
      Number(identity.conversationId),
      Number(identity.inputEntryId),
      Number(identity.entryId),
      ...(onlyEntryId ? [Number(onlyEntryId)] : []),
    ) as { id: number; record: string }[];
  if (rawRows.length > 128) return { rows: [], gaps: ['retained-tool-entry-budget'] };
  const rows: import('@closure/shared-contracts').WorkbenchRecallEvidenceRow[] = [];
  const gaps: string[] = [];
  let bytes = 0;
  for (const row of rawRows) {
    bytes += Buffer.byteLength(row.record);
    if (bytes > 2 * 1024 * 1024) {
      gaps.push('retained-tool-byte-budget');
      break;
    }
    const entry = parseRecord(row.record);
    if (
      entry.id !== row.id ||
      String(entry.conversationId) !== identity.conversationId ||
      !positive(entry.byTaskId)
    )
      continue;
    const model =
      Array.isArray(entry.model) && entry.model.length === 1
        ? object.safeParse(entry.model[0])
        : undefined;
    if (
      !model?.success ||
      model.data.role !== 'toolResult' ||
      model.data.toolName !== 'query_story' ||
      model.data.isError !== false
    )
      continue;
    const details = object.safeParse(model.data.details);
    if (!details.success || details.data.ok !== true) continue;
    // A prior result's raw fragment is historical evidence, never evidence of physical model delivery.
    try {
      readNativeBranchOrigin(tx, {
        projectPath: identity.projectPath,
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        conversationId: identity.conversationId,
        entryId: String(row.id),
      });
      const toolRow = tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id=?',
        entry.byTaskId,
      );
      const tool = toolRow ? parseRecord(toolRow.record) : undefined;
      if (!tool || !positive(tool.owner)) continue;
      const attempts = tx.allSync<{ outcome_json: string }>(
        "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status='settled' LIMIT 129",
        identity.conversationId,
        String(tool.owner),
      );
      if (!attempts.length || attempts.length > 128) continue;
      const qualified = attempts.every((attempt) => {
        const facts = parseRecord(attempt.outcome_json);
        const origin = object.safeParse(facts.nativeInputOrigin);
        return (
          origin.success &&
          origin.data.version === 1 &&
          origin.data.conversationId === identity.conversationId &&
          origin.data.taskId === String(tool.owner) &&
          origin.data.requestId === identity.operation.originalRequestId &&
          String(origin.data.inputEntryId) === identity.inputEntryId &&
          origin.data.inputEntryHash === identity.inputSha256
        );
      });
      if (!qualified) continue;
      const scope = object.safeParse(details.data.readContext);
      if (!scope.success) continue;
      const items = z
        .array(
          z
            .object({
              entryId: z.string(),
              window: z.object({
                text: z.string(),
                start: z.number(),
                end: z.number(),
                match: z.string(),
              }),
              handle: readEvidenceHandleSchema.optional(),
              domain: z.string(),
            })
            .passthrough(),
        )
        .max(100)
        .parse(details.data.entries ?? []);
      const hits = z
        .array(z.object({ entryId: z.string(), name: z.string().max(500) }).passthrough())
        .max(100)
        .parse(details.data.hits ?? []);
      for (const item of items) {
        if (
          !item.handle ||
          item.handle.contextSha256 !== scope.data.contextSha256 ||
          rows.length >= 100
        )
          continue;
        if (
          createHash('sha256').update(item.window.text).digest('hex') !== item.handle.spanSha256
        ) {
          // Parent previews can cross a chunk while their expansion locator stays inside it.
          // Reconcile the locator against the actual retained result, never against current bytes.
          const hit = z
            .object({
              projectId: z.string(),
              sourceKind: z.literal('chapter'),
              chapterId: z.string(),
              bodyText: z.string(),
              charStart: z.number().int().nonnegative(),
              charEnd: z.number().int().nonnegative(),
            })
            .safeParse(hits.find((hit) => hit.entryId === item.entryId));
          if (
            !hit.success ||
            hit.data.projectId !== item.handle.projectId ||
            hit.data.chapterId !== item.handle.sourceId ||
            hit.data.bodyText !== item.window.text ||
            hit.data.charEnd - hit.data.charStart !== item.window.text.length ||
            item.handle.charStart < hit.data.charStart ||
            item.handle.charEnd > hit.data.charEnd ||
            createHash('sha256')
              .update(
                item.window.text.slice(
                  item.handle.charStart - hit.data.charStart,
                  item.handle.charEnd - hit.data.charStart,
                ),
              )
              .digest('hex') !== item.handle.spanSha256
          )
            continue;
        }
        const modelText = Array.isArray(model.data.content)
          ? model.data.content
              .filter(
                (part) =>
                  object.safeParse(part).success &&
                  (part as Record<string, unknown>).type === 'text',
              )
              .map((part) => String((part as Record<string, unknown>).text))
              .join('\n')
          : undefined;
        if (!modelText?.includes(item.window.text)) continue;
        rows.push(
          workbenchRecallEvidenceRowSchema.parse({
            id: `native:${row.id}:${item.entryId}`,
            title: hits.find((hit) => hit.entryId === item.entryId)?.name,
            fragment: item.window.text,
            domain: item.domain,
            state: 'lead',
            reason: 'retained-native-tool-preview-delivery-unknown',
            revision: item.handle.sourceRevision,
            handle: item.handle,
            nativeToolEntryId: String(row.id),
          }),
        );
      }
    } catch {
      gaps.push('retained-tool-provenance-unavailable');
    }
  }
  return { rows, gaps };
}

/** Historical receipt metadata only; an exact read receipt is still not physical model-input materialization. */
function retainedReceiptRows(
  db: Database.Database,
  operations: readonly import('@closure/shared-contracts').PiNativeOperationRef[],
  answerTime: number,
) {
  const tx = readonlyNativeReader(db);
  const rows = tx.allSync<NativeChapterSourceOccurrenceRow>(
    `SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json
    FROM closure_pi_occurrences WHERE origin='native-operation-tool' AND tool_id='chapter_read' AND settled_at_ms<=?
      AND json_valid(authority_json) AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(json_extract(authority_json,'$.revisions."closure.native-tool-producer"'))
          THEN json_extract(json_extract(authority_json,'$.revisions."closure.native-tool-producer"'),'$.lineage') ELSE '[]' END) AS lineage
        JOIN json_each(?) AS selected ON json_extract(lineage.value,'$.projectPath')=json_extract(selected.value,'$.projectPath')
          AND json_extract(lineage.value,'$.sessionId')=json_extract(selected.value,'$.sessionId')
          AND json_extract(lineage.value,'$.originalRequestId')=json_extract(selected.value,'$.originalRequestId'))
      ORDER BY settled_at_ms,occurrence_key LIMIT 129`,
    answerTime,
    JSON.stringify(operations),
  );
  if (rows.length > 128) return { rows: [], gaps: ['source-receipt-work-budget'] };
  const groups = new Map<
    string,
    {
      operation: import('@closure/shared-contracts').PiNativeOperationRef;
      sessionIds: Set<string>;
      keys: Set<string>;
    }
  >();
  const gaps: string[] = [];
  for (const row of rows) {
    try {
      if (
        (row.authority_json?.length ?? 0) +
          (row.evidence_json?.length ?? 0) +
          (row.result_json?.length ?? 0) >
        recordLimit
      )
        continue;
      const authority = parseRecord(row.authority_json ?? 'null');
      const revisions = z.record(z.string(), z.string()).parse(authority.revisions);
      const producer = parseNativeToolProducer(revisions[NATIVE_TOOL_PRODUCER_REVISION]);
      if (
        !producer.lineage.some((ref) =>
          operations.some((operation) => operationHash(ref) === operationHash(operation)),
        )
      )
        continue;
      if (
        authority.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        authority.projectPath !== producer.operation.projectPath ||
        producer.toolId !== 'chapter_read' ||
        nativeToolSessionId(producer) !== row.session_id ||
        row.occurrence_key !== `${row.session_id}:leaf` ||
        producer.paramsHash !== row.params_hash ||
        producer.manifestRevision !== row.manifest_revision
      )
        continue;
      const mappings = tx.allSync<{ conversation_id: string }>(
        'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? LIMIT 2',
        producer.operation.projectPath,
        producer.operation.sessionId,
      );
      if (mappings.length !== 1) continue;
      const bindingRow = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        mappings[0].conversation_id,
        producer.operation.originalRequestId,
      );
      const binding = bindingRow ? parseRecord(bindingRow.binding_json) : undefined;
      if (!binding) continue;
      const original = object.parse(binding.authority);
      const originalRevisions = z.record(z.string(), z.string()).parse(original.revisions);
      const snapshot = parseNativeOperationSnapshot(originalRevisions[OPERATION_REVISION]);
      if (
        original.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        original.projectPath !== producer.operation.projectPath ||
        snapshot.sessionId !== producer.operation.sessionId ||
        snapshot.originalRequestId !== producer.operation.originalRequestId
      )
        continue;
      const spec = snapshot.roles[producer.role]?.toolCandidates?.find(
        (tool) => tool.id === 'chapter_read',
      );
      if (
        !spec ||
        (spec.manifestRevision ?? canonicalJsonHash(spec as unknown as Json)) !==
          producer.manifestRevision
      )
        continue;
      const own = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
        "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        row.session_id,
      );
      if (
        own?.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        own.project_path !== producer.operation.projectPath ||
        JSON.parse(own.revisions_json)[NATIVE_TOOL_PRODUCER_REVISION] !==
          revisions[NATIVE_TOOL_PRODUCER_REVISION]
      )
        continue;
      if (producer.toolOccurrence) {
        if (!positive(producer.toolTaskId) || !positive(producer.generationTaskId)) continue;
        const occurrence = parseNativeLiveToolOccurrence(producer.toolOccurrence);
        const toolRow = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          producer.toolTaskId,
        );
        const tool = toolRow ? parseRecord(toolRow.record) : undefined;
        const state = tool ? object.safeParse(tool.state) : undefined;
        const outcome = state?.success ? object.safeParse(state.data.outcome) : undefined;
        const result = outcome?.success ? object.safeParse(outcome.data.result) : undefined;
        const entryRow =
          result?.success && positive(result.data.entryId)
            ? tx.getSync<{ record: string }>(
                'SELECT record FROM entries WHERE id=?',
                result.data.entryId,
              )
            : undefined;
        const entry = entryRow ? parseRecord(entryRow.record) : undefined;
        if (
          !tool ||
          tool.kind !== 'pi.tool' ||
          tool.owner !== producer.generationTaskId ||
          String(tool.conversationId) !== producer.conversationId ||
          !entry ||
          entry.byTaskId !== producer.toolTaskId ||
          !positive(entry.id)
        )
          continue;
        // The existing branch reader rechecks immutable submission/input/binding and producing task completion.
        readNativeBranchOrigin(tx, {
          projectPath: producer.operation.projectPath,
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          conversationId: producer.conversationId,
          entryId: String(entry.id),
        });
        const assistantRow = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=?',
          Number(occurrence.sourceMessageId.slice(3)),
        );
        const assistant = assistantRow ? parseRecord(assistantRow.record) : undefined;
        const messages = Array.isArray(assistant?.model) ? assistant.model : [];
        const message = object.safeParse(messages[0]);
        const calls =
          message.success && Array.isArray(message.data.content)
            ? message.data.content.filter(
                (value) =>
                  object.safeParse(value).success &&
                  (value as Record<string, unknown>).type === 'toolCall',
              )
            : [];
        const call = object.safeParse(calls[occurrence.callIndex]);
        if (
          !call.success ||
          call.data.id !== occurrence.callId ||
          call.data.name !== 'chapter_read' ||
          canonicalJsonHash(call.data.arguments as Json) !== producer.paramsHash
        )
          continue;
      } else if (
        producer.role !== 'chain-mutation' ||
        producer.conversationId !== mappings[0].conversation_id ||
        producer.requestId !== producer.operation.originalRequestId
      )
        continue;
      const key = operationHash(producer.operation);
      const group = groups.get(key) ?? {
        operation: producer.operation,
        sessionIds: new Set<string>(),
        keys: new Set<string>(),
      };
      group.sessionIds.add(row.session_id);
      group.keys.add(row.occurrence_key);
      groups.set(key, group);
    } catch {
      gaps.push('source-receipt-provenance-unavailable');
    }
  }
  const projected: import('@closure/shared-contracts').WorkbenchRecallEvidenceRow[] = [];
  for (const group of groups.values())
    try {
      const receipts = readNativeChapterSourceReceiptsInTx(tx, {
        operation: group.operation,
        projectPath: group.operation.projectPath,
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        sessionIds: [...group.sessionIds],
        qualifyOccurrence: (row) => group.keys.has(row.occurrence_key),
      });
      for (const receipt of receipts)
        if (receipt.kind === 'native-chapter-source-read')
          projected.push({
            id: receipt.occurrenceKey,
            domain: 'retained-native-source-read',
            state: 'unknown',
            reason: 'native-source-read-committed-fragment-model-delivery-unrecorded',
            revision: receipt.read.sha256,
            ...(receipt.read.range ? { range: receipt.read.range } : {}),
          });
    } catch {
      gaps.push('source-receipt-integrity-unavailable');
    }
  return { rows: projected, gaps: [...new Set(gaps)] };
}

type RecallFactReader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
function readRecallRecord(
  tx: RecallFactReader,
  table: 'entries' | 'submissions' | 'tasks',
  id: unknown,
): Record<string, unknown> {
  if (!positive(id)) return fail('native-id-invalid');
  const row = tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id);
  if (!row) return fail('record-unavailable');
  const value = parseRecord(row.record);
  if (value.id !== id) return fail('record-mismatch');
  return value;
}

/** Re-derive the committed original reply and input in the caller's transaction.
 * Shared by retained snapshots and collective consumption; this never opens a
 * second connection, acquires authority or reconstructs a current grant. */
export function readWorkbenchRecallIdentityFactsInTx(
  tx: RecallFactReader,
  raw: WorkbenchRecallBasis,
):
  | {
      status: 'ok';
      identity: WorkbenchRecallIdentity;
      answer: Record<string, unknown>;
      submission: Record<string, unknown>;
      input: Record<string, unknown>;
      binding: Record<string, unknown>;
    }
  | { status: 'unavailable'; reason: string } {
  const basis = workbenchRecallBasisSchema.parse(raw);
  try {
    const get = (table: 'entries' | 'submissions' | 'tasks', id: unknown) =>
      readRecallRecord(tx, table, id);
    const maps = tx.allSync<{ project_path: string; map_kind: string; conversation_id: string }>(
      "SELECT project_path,map_kind,conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind IN ('session','child') LIMIT 2",
      basis.sessionId,
    );
    if (maps.length !== 1 || maps[0].project_path !== basis.projectPath)
      return fail('session-map-unavailable');
    const conversationId = maps[0].conversation_id;
    const answer = get('entries', Number(basis.entryId));
    if (String(answer.conversationId) !== conversationId || answer.kind !== 'pi.assistant')
      return fail('foreign-answer');
    const submissions = tx.allSync<{ record: string }>(
      "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.answer')=? LIMIT 2",
      Number(conversationId),
      Number(basis.entryId),
    );
    if (submissions.length !== 1) return fail('response-submission-unavailable');
    const submission = parseRecord(submissions[0].record);
    if (typeof submission.requestId !== 'string' || !submission.requestId)
      return fail('request-unavailable');
    qualifyNativeOriginalAnswer({
      conversationId,
      originalRequestId: submission.requestId,
      submission,
      answer,
      task: get('tasks', answer.byTaskId),
    });
    const input = get('entries', submission.entry);
    if (input.kind !== 'pi.user' || String(input.conversationId) !== conversationId)
      return fail('input-unavailable');
    const operation = {
      projectPath: basis.projectPath,
      sessionId: basis.sessionId,
      originalRequestId: submission.requestId,
    };
    const bindingRow = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      operation.originalRequestId,
    );
    const binding = bindingRow ? parseRecord(bindingRow.binding_json) : undefined;
    const authority = binding && object.safeParse(binding.authority);
    if (
      !binding ||
      String(binding.conversationId) !== conversationId ||
      binding.requestId !== operation.originalRequestId ||
      !authority?.success ||
      authority.data.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
      authority.data.projectPath !== basis.projectPath
    )
      return fail('original-binding-unavailable');
    const identity = {
      ...basis,
      conversationId,
      operation,
      inputEntryId: String(input.id),
      inputSha256: canonicalJsonHash(input as Json),
    };
    return { status: 'ok', identity, answer, submission, input, binding };
  } catch (error) {
    const reason =
      error instanceof Error && /^recall-[a-z-]+$/.test(error.message)
        ? error.message
        : 'retained-native-evidence-unavailable';
    return { status: 'unavailable', reason };
  }
}

/** Readonly snapshot over retained originals. This never acquires or reconstructs a current grant. */
export function readWorkbenchRecallSnapshot(raw: WorkbenchRecallBasis): WorkbenchRecallReadResult {
  const basis = workbenchRecallBasisSchema.parse(raw);
  let db: Database.Database | undefined;
  try {
    assertSafePath(basis.projectPath);
    const file = join(basis.projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    assertWithinProject(basis.projectPath, file);
    if (!existsSync(file)) return { status: 'unavailable', reason: 'native-history-unavailable' };
    db = openManagedSqliteDatabase(file, { readonly: true });
    db.exec('BEGIN');
    const tx = readonlyNativeReader(db);
    const facts = readWorkbenchRecallIdentityFactsInTx(tx, basis);
    if (facts.status !== 'ok') return facts;
    const { identity, answer, submission, input, binding } = facts;
    const { conversationId, operation } = identity;
    const get = (table: 'entries' | 'submissions' | 'tasks', id: unknown) =>
      readRecallRecord(tx, table, id);
    const reports: Extract<WorkbenchRecallReadResult, { status: 'ok' }>['reports'] = [];
    const sources: Extract<WorkbenchRecallReadResult, { status: 'ok' }>['sources'] = [];
    const gaps = ['fragment-model-delivery-not-recorded'];
    const models = Array.isArray(answer.model) ? answer.model : [];
    const answerTime =
      models.length === 1 && object.safeParse(models[0]).success
        ? (models[0] as Record<string, unknown>).timestamp
        : undefined;
    const rows = db
      .prepare(`SELECT project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,created_at_ms
      FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? ORDER BY created_at_ms DESC,revision DESC LIMIT 65`)
      .all(basis.projectPath, basis.sessionId) as Checkpoint[];
    if (rows.length > 64) gaps.push('checkpoint-scan-budget');
    let bytes = 0;
    let reportOutputBytes = 0;
    const associatedOperations: import('@closure/shared-contracts').PiNativeOperationRef[] = [];
    const seen = new Set<string>();
    for (const row of rows.slice(0, 64)) {
      // No future revision can be attached to an earlier response. Missing timestamps stay unknown.
      if (
        typeof answerTime !== 'number' ||
        !Number.isFinite(answerTime) ||
        row.created_at_ms > answerTime
      )
        continue;
      bytes += Buffer.byteLength(row.snapshot_json);
      if (bytes > 16 * 1024 * 1024) {
        gaps.push('checkpoint-byte-budget');
        break;
      }
      if (
        row.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        Buffer.byteLength(row.snapshot_json) > recordLimit
      )
        continue;
      const snapshot = parseRecord(row.snapshot_json);
      if (
        canonicalJsonHash(snapshot as Json) !== row.snapshot_hash ||
        snapshot.runId !== row.run_id ||
        snapshot.projectPath !== basis.projectPath
      )
        continue;
      const artifacts = object.safeParse(snapshot.artifacts);
      if (!artifacts.success) continue;
      const report = compileReportSchema.safeParse(artifacts.data.compile_report);
      if (!report.success || !report.data.read_context) continue;
      const savedOperation = workbenchOperationSchema.parse(JSON.parse(row.operation_json));
      const map = db
        .prepare(
          'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? LIMIT 2',
        )
        .all(basis.projectPath, savedOperation.sessionId) as { conversation_id: string }[];
      if (map.length !== 1) continue;
      const savedBindingRow = db
        .prepare(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        )
        .get(map[0].conversation_id, savedOperation.originalRequestId) as
        | { binding_json: string }
        | undefined;
      if (!savedBindingRow) continue;
      const savedBinding = parseRecord(savedBindingRow.binding_json);
      if (canonicalJsonHash(savedBinding as Json) !== row.binding_hash) continue;
      const savedAuthority = object.parse(savedBinding.authority);
      const revisions = z.record(z.string(), z.string()).parse(savedAuthority.revisions);
      if (
        savedAuthority.actor !== DEFAULT_NATIVE_DIALOGUE_ACTOR ||
        savedAuthority.projectPath !== basis.projectPath
      )
        continue;
      const root = object.parse(JSON.parse(revisions[OPERATION_REVISION] ?? 'null'));
      const direct = report.data.read_context.inputs.some(
        (item) =>
          item.native_entry_id === basis.entryId &&
          item.operation &&
          canonicalJsonHash(item.operation) === canonicalJsonHash(operation),
      );
      let owned = false;
      if (!direct && revisions['closure.chapter-execution']) {
        const proof = object.parse(JSON.parse(revisions['closure.chapter-execution']));
        const parent = workbenchOperationSchema.parse(proof.parent);
        const occurrence = parseNativeLiveToolOccurrence(proof.occurrence);
        const child = object.parse(proof.child);
        if (
          canonicalJsonHash(parent) !== canonicalJsonHash(operation) ||
          proof.conversationId !== conversationId ||
          proof.submissionId !== submission.id ||
          proof.inputEntryId !== input.id ||
          proof.parentBindingHash !== canonicalJsonHash(binding as Json) ||
          occurrence.toolName !== 'write_chapter' ||
          !positive(proof.taskId) ||
          !positive(proof.toolTaskId) ||
          child.sessionId !== savedOperation.sessionId ||
          child.requestId !== savedOperation.originalRequestId ||
          root.rootInvocationKey !== child.invocationKey ||
          root.rootRole !== child.role ||
          root.rootAttempt !== child.attempt
        )
          continue;
        const tool = get('tasks', proof.toolTaskId);
        const state = object.parse(tool.state);
        const outcome = object.parse(state.outcome);
        const result = object.parse(outcome.result);
        const toolResult = get('entries', result.entryId);
        if (!positive(toolResult.id) || toolResult.id >= Number(basis.entryId)) continue;
        qualifyNativeAcceptedToolProducer({
          conversationId,
          originalRequestId: operation.originalRequestId,
          occurrence,
          submissionId: proof.submissionId as number,
          inputEntryId: proof.inputEntryId as number,
          taskId: proof.taskId,
          toolTaskId: proof.toolTaskId,
          paramsHash: String(proof.paramsHash),
          callArgumentsHash: String(proof.callArgumentsHash),
          preparedOrigin: proof.preparedOrigin,
          submission,
          inputEntry: input,
          assistant: get('entries', Number(occurrence.sourceMessageId.slice(3))),
          generation: get('tasks', proof.taskId),
          tool,
          result: toolResult,
        });
        owned = true;
      }
      if (!direct && !owned) continue;
      const nextReportBytes = Buffer.byteLength(JSON.stringify(report.data));
      if (reportOutputBytes + nextReportBytes > 512 * 1024) {
        gaps.push('report-output-budget');
        continue;
      }
      if (seen.has(row.run_id)) continue;
      if (reports.length >= 32) {
        gaps.push('report-budget');
        break;
      }
      // Initial report hashes are evidence of preparation only. Later native payloads remain in native history.
      seen.add(row.run_id);
      reportOutputBytes += nextReportBytes;
      associatedOperations.push(savedOperation);
      reports.push({
        runId: row.run_id,
        checkpoint: {
          projectPath: row.project_path,
          parentSessionId: row.parent_session_id,
          runId: row.run_id,
          revision: row.revision,
          snapshotHash: row.snapshot_hash,
        },
        report: report.data,
        association: direct ? 'response-input' : 'owned-write-chapter-input',
      });
      for (const item of report.data.read_context.prepared_sources)
        if (sources.length < 256)
          sources.push({
            id: `${row.run_id}:${item.artifact}`,
            domain: item.purpose,
            state:
              item.state === 'prepared' ? 'prepared' : item.state === 'omitted' ? 'omitted' : 'gap',
            reason: item.reason,
            ...(item.sha256 ? { revision: item.sha256 } : {}),
          });
    }
    if (typeof answerTime === 'number' && associatedOperations.length) {
      const receipts = retainedReceiptRows(db, associatedOperations, answerTime);
      sources.push(...receipts.rows.slice(0, 256 - sources.length));
      gaps.push(...receipts.gaps);
    }
    const retained = retainedQueryRows(db, identity);
    sources.push(...retained.rows.slice(0, 256 - sources.length));
    gaps.push(...retained.gaps);
    if (!reports.length)
      gaps.push(
        typeof answerTime === 'number'
          ? 'exact-report-association-unavailable'
          : 'native-answer-time-unavailable',
      );
    db.exec('COMMIT');
    return workbenchRecallReadResultSchema.parse({
      status: 'ok',
      identity,
      reports,
      sources,
      sentCount: 0,
      delivery: 'unknown',
      gaps,
    });
  } catch (error) {
    const reason =
      error instanceof Error && /^recall-[a-z-]+$/.test(error.message)
        ? error.message
        : 'retained-native-evidence-unavailable';
    return { status: 'unavailable', reason };
  } finally {
    db?.close();
  }
}

/** Only an exact handle already retained by this original response can recover historical text. */
export function readRetainedWorkbenchRecallEvidence(
  raw: WorkbenchRecallEvidenceInput,
): WorkbenchRecallEvidenceResult {
  const input = workbenchRecallEvidenceInputSchema.parse(raw);
  if (!input.nativeToolEntryId)
    return { status: 'unavailable', reason: 'retained-tool-entry-required' };
  const historical = readWorkbenchRecallSnapshot(input.basis);
  if (historical.status !== 'ok') return historical;
  let db: Database.Database | undefined;
  try {
    const file = join(
      input.basis.projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'runtime',
      'pi-durable.sqlite',
    );
    assertSafePath(input.basis.projectPath);
    assertWithinProject(input.basis.projectPath, file);
    db = openManagedSqliteDatabase(file, { readonly: true });
    db.exec('BEGIN');
    const retained = retainedQueryRows(db, historical.identity, input.nativeToolEntryId);
    const rows = retained.rows.filter(
      (row) => row.handle && canonicalJsonHash(row.handle) === canonicalJsonHash(input.handle),
    );
    if (rows.length !== 1 || rows[0].fragment === undefined)
      return { status: 'unavailable', reason: 'qualified-retained-fragment-unavailable' };
    if (estimateTextTokens(rows[0].fragment) > (input.totalTokens ?? 4096) - 128)
      return { status: 'unavailable', reason: 'retained-fragment-budget' };
    db.exec('COMMIT');
    const result: WorkbenchRecallEvidenceResult = {
      status: 'ok',
      identity: historical.identity,
      mode: 'historical',
      text: rows[0].fragment,
      revision: input.handle.sourceRevision,
      handle: input.handle,
      stage: 'retained-fragment',
      modelDelivery: 'not-observed',
      semanticVerification: 'unverified',
    };
    if (estimateTextTokens(JSON.stringify(result)) > (input.totalTokens ?? 4096))
      return { status: 'unavailable', reason: 'recall-evidence-response-budget-exceeded' };
    return result;
  } catch {
    return { status: 'unavailable', reason: 'qualified-retained-fragment-unavailable' };
  } finally {
    db?.close();
  }
}
