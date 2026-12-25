import path from 'node:path';
import { z } from 'zod';
import { registerL3RuntimePorts } from '@closure/shell-core/core/l3RuntimePorts';
import {
  atlasSyncCompletedLocatorSchema,
  atlasSyncCoverageSchema,
  atlasSyncProposalSchema,
  atlasSyncProposalLocatorSchema,
  atlasSyncProposalSelectionSchema,
  atlasSyncReviewEvidenceSchema,
  atlasSyncReviewedToolResultSchema,
  atlasSyncOperationSchema,
  atlasSyncShaSchema,
  type AtlasSyncReviewResult,
  type AtlasSyncProposalSelection,
  type PiNativeAtlasSyncProposalLocator,
  type PiNativeCompletedAtlasSyncReviewLocator,
  type PiNativePreparationWitness,
} from '@closure/shared-contracts';
import { sourceRefSchema } from '@closure/shared-contracts/contracts/source-lifecycle';
import {
  AtlasSyncUnavailable,
  atlasSyncBytesHash,
  captureAtlasSyncCoverage,
  parseAtlasSyncRawOutput,
  refuseAtlasSync,
  type AtlasSyncSourceQualification,
} from './atlasHostProxy';
import { getWorldSubject } from '../../db/worldStateRepository';
import {
  readNativeConsumedFile,
  nativeConsumedFileStateSchema,
} from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  readNativeChapterProjectDocumentWithSha,
  nativeChapterSourceReadSchema,
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../nativeChapterSourceReceipt';
import { AtlasReadWork } from './atlasHostProxy';
import {
  nativeSourceHash,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeToolSessionId,
} from './nativeOperationTool';
import {
  hasWholeChapterReadMetadata,
  queryRoleChapterReadOccurrences,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterReadHelpers';
import { PREPARATION_ORIGIN_MEMO, type NativeHttpPreparedInput } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import type { NativeOriginalRequestBookend } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import {
  qualifyNativeAcceptedToolProducer,
  qualifyNativeOriginalAnswer,
  qualifyNativeOriginalConsumedSystem,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  isBoundedReadonlyToolId,
  isChapterReadToolId,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readNativeAtlasOwnerSourcesInTx } from './dialogueHost/readSelectors/detachedOwnerReaders';
import { ATLAS_SYNC_RECIPE_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
export { ATLAS_SYNC_RECIPE_REVISION };
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { assertWorkbenchInheritedEffect } from './workbenchInheritance';
import { WORKBENCH_ANSWER_KIND, WORKBENCH_QUESTION_KIND } from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import {
  producerCaptureSchema,
  atlasSyncApplyProofSchema,
  type AtlasSyncProducerCapture,
  type AtlasSyncApplyProof,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeAtlasSyncProof';
export { atlasSyncApplyProofSchema } from '@closure/pi-runtime-host/runtime/piDurable/nativeAtlasSyncProof';
export type { AtlasSyncProducerCapture, AtlasSyncApplyProof } from '@closure/pi-runtime-host/runtime/piDurable/nativeAtlasSyncProof';
const sha = atlasSyncShaSchema,
  id = z.string().min(1).max(4096),
  positive = z.number().int().positive();
export const atlasSyncProposedResultSchema = z
  .object({
    kind: z.literal('atlas-sync-proposed'),
    version: z.literal(1),
    proposal: atlasSyncProposalSchema,
    selection: atlasSyncProposalSelectionSchema,
    producer: producerCaptureSchema,
  })
  .strict();
export const atlasSyncRetainedReviewSchema = atlasSyncReviewedToolResultSchema
  .extend({ producer: producerCaptureSchema })
  .strict();
interface Entry {
  id: number;
  kind: string;
  conversationId: number;
  byTaskId?: number;
  model?: Record<string, unknown>[];
}
interface Task {
  id: number;
  kind: string;
  owner?: number;
  conversationId: number;
  abortRequested: boolean;
  input?: { kind?: string; assistant?: number; callId?: string };
  memos?: Record<string, unknown>;
  state: {
    status: string;
    outcome?: { status: string; result?: { entryId?: number } };
    checkpoint?: { cutoff?: number; attempt?: number; phase?: string };
  };
}
interface Binding {
  authority: {
    actor: string;
    role: string;
    projectPath: string;
    revisions: Record<string, string>;
  };
}
const record = <T>(
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks' | 'submissions',
  number: number,
  work: AtlasReadWork,
): T =>
  work.read(() =>
    JSON.parse(
      tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, number)?.record ??
        'null',
    ),
  ) as T;
const textOf = (model: Record<string, unknown>): string | undefined =>
  Array.isArray(model.content) &&
  model.content.every(
    (p) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string',
  )
    ? model.content.map((p) => p.text).join('')
    : undefined;
const wireText = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : Array.isArray(value) &&
        value.every((p) => p && p.type === 'text' && typeof p.text === 'string')
      ? value.map((p) => p.text).join('')
      : undefined;
/** Meter the actual low-level readonly scans, including calls made by existing
 * native authority/source helpers. Delegation never changes their operands. */
export function atlasSyncMeteredTx(
  tx: BetterSqliteTransactionContext,
  work: AtlasReadWork,
): BetterSqliteTransactionContext {
  return new Proxy(tx, {
    get(target, property) {
      if (property === 'allSync')
        return <T extends object>(
          sql: string,
          ...params: Parameters<BetterSqliteTransactionContext['allSync']> extends [
            string,
            ...infer P,
          ]
            ? P
            : never
        ) => {
          work.charge('sourceReads');
          const rows = target.allSync<T>(sql, ...params);
          for (const _row of rows) work.charge('visitedNodes');
          return rows;
        };
      if (property === 'getSync')
        return <T extends object>(
          sql: string,
          ...params: Parameters<BetterSqliteTransactionContext['getSync']> extends [
            string,
            ...infer P,
          ]
            ? P
            : never
        ) => {
          work.charge('sourceReads');
          const row = target.getSync<T>(sql, ...params);
          if (row) work.charge('visitedNodes');
          return row;
        };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
/** The live Host already reopens the configured S0 operation and active tool.
 * Preserve its real origin memo now, before native terminal tasks drop memos. */
export function captureAtlasSyncProducerInTx(
  tx: BetterSqliteTransactionContext,
  original: NativeOriginalRequestBookend,
  params: unknown,
  work: AtlasReadWork,
): AtlasSyncProducerCapture {
  work.charge('sourceReads');
  original.assertCurrent();
  const own = original.original;
  if (!own.toolOccurrence || !own.toolTaskId) return refuseAtlasSync('live-tool-required');
  const bindingRow = work.read(() =>
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      own.conversationId,
      own.originalRequestId,
    ),
  );
  const binding = JSON.parse(bindingRow?.binding_json ?? 'null') as Binding | null;
  const snapshot = parseNativeOperationSnapshot(binding?.authority.revisions['closure.operation']);
  const role = snapshot.roles['atlas-sync-review-agent'];
  if (
    snapshot.sessionId !== own.sessionId ||
    snapshot.originalRequestId !== own.originalRequestId ||
    !role ||
    role.enabledByTool !== 'atlas_sync_review' ||
    role.permissionMode !== 'readonly' ||
    !role.toolCandidates?.some((tool) => isChapterReadToolId(tool.id)) ||
    !role.toolCandidates.every((tool) => isBoundedReadonlyToolId(tool.id))
  )
    return refuseAtlasSync('configured-parent-required');
  const generation = record<Task>(tx, 'tasks', own.taskId, work);
  const tool = record<Task>(tx, 'tasks', own.toolTaskId, work);
  const arguments_ = (tool.state.checkpoint as Record<string, unknown> | undefined)?.arguments;
  if (nativeSourceHash(arguments_) !== nativeSourceHash(params))
    return refuseAtlasSync('accepted-params-changed');
  return producerCaptureSchema.parse({
    operation: {
      projectPath: own.projectPath,
      sessionId: own.sessionId,
      originalRequestId: own.originalRequestId,
    },
    occurrence: own.toolOccurrence,
    conversationId: own.conversationId,
    submissionId: own.submissionId,
    inputEntryId: own.inputEntryId,
    taskId: own.taskId,
    toolTaskId: own.toolTaskId,
    paramsSha256: nativeSourceHash(params),
    bindingSha256: nativeSourceHash(binding),
    preparedOrigin: generation.memos?.[PREPARATION_ORIGIN_MEMO],
  });
}
/** Resolve a tool call to its one actual completed native result. No locator
 * string, JSON producer, caller result ID or map original supplies authority. */
export function readAtlasSyncToolResultInTx(
  tx: BetterSqliteTransactionContext,
  capture: AtlasSyncProducerCapture,
  work: AtlasReadWork,
) {
  const c = producerCaptureSchema.parse(capture);
  const submission = record<Record<string, unknown>>(tx, 'submissions', c.submissionId, work);
  const inputEntry = record<Entry>(tx, 'entries', c.inputEntryId, work);
  const assistant = record<Entry>(
    tx,
    'entries',
    Number(c.occurrence.sourceMessageId.slice(3)),
    work,
  );
  const generation = record<Task>(tx, 'tasks', c.taskId, work),
    tool = record<Task>(tx, 'tasks', c.toolTaskId, work);
  const resultId = tool.state.outcome?.result?.entryId;
  if (!resultId) return refuseAtlasSync('tool-result-unavailable');
  const result = record<Entry>(tx, 'entries', resultId, work);
  const row = work.read(() =>
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      c.conversationId,
      c.operation.originalRequestId,
    ),
  );
  const binding = JSON.parse(row?.binding_json ?? 'null') as Binding;
  if (nativeSourceHash(binding) !== c.bindingSha256)
    return refuseAtlasSync('parent-binding-changed');
  qualifyNativeAcceptedToolProducer({
    conversationId: c.conversationId,
    originalRequestId: c.operation.originalRequestId,
    occurrence: c.occurrence,
    submissionId: c.submissionId,
    inputEntryId: c.inputEntryId,
    taskId: c.taskId,
    toolTaskId: c.toolTaskId,
    paramsHash: c.paramsSha256,
    callArgumentsHash: c.paramsSha256,
    preparedOrigin: c.preparedOrigin,
    submission,
    inputEntry,
    assistant,
    generation,
    tool,
    result,
  });
  const text = result.model?.length === 1 && textOf(result.model[0]);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024)
    return refuseAtlasSync('tool-result-window');
  return {
    value: JSON.parse(text) as unknown,
    result,
    locator: {
      operation: c.operation,
      conversationId: c.conversationId,
      requestId: c.operation.originalRequestId,
      occurrence: c.occurrence,
      occurrenceKey: `pi.tool:${c.toolTaskId}`,
      toolResultEntryId: String(result.id),
      paramsSha256: c.paramsSha256,
      resultSha256: nativeSourceHash(result),
    },
  };
}

export function resolveAtlasSyncProposalInTx(
  tx: BetterSqliteTransactionContext,
  raw: AtlasSyncProposalSelection,
  work: AtlasReadWork,
) {
  const selection = atlasSyncProposalSelectionSchema.parse(raw);
  if (selection.occurrence.toolName !== 'atlas_sync_propose')
    return refuseAtlasSync('proposal-purpose');
  const maps = work.read(() =>
    tx.allSync<{ conversation_id: string }>(
      `SELECT conversation_id FROM closure_pi_session_map
    WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')`,
      selection.operation.projectPath,
      selection.operation.sessionId,
    ),
  );
  if (maps.length !== 1) return refuseAtlasSync('proposal-parent-map');
  const tasks = work.read(() =>
    tx.allSync<{ record: string }>(
      `SELECT record FROM tasks WHERE conversation_id=?
    AND json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.assistant')=? AND json_extract(record,'$.input.callId')=? LIMIT 2`,
      Number(maps[0].conversation_id),
      Number(selection.occurrence.sourceMessageId.slice(3)),
      selection.occurrence.callId,
    ),
  );
  if (tasks.length !== 1) return refuseAtlasSync('proposal-task-ambiguous');
  const task = JSON.parse(tasks[0].record) as Task,
    entry = task.state.outcome?.result?.entryId;
  if (!entry) return refuseAtlasSync('proposal-not-completed');
  const result = record<Entry>(tx, 'entries', entry, work),
    text = result.model?.length === 1 && textOf(result.model[0]);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024)
    return refuseAtlasSync('proposal-result-unavailable');
  const proposed = atlasSyncProposedResultSchema.parse(JSON.parse(text));
  if (
    nativeSourceHash(proposed.producer.operation) !== nativeSourceHash(selection.operation) ||
    nativeSourceHash(proposed.producer.occurrence) !== nativeSourceHash(selection.occurrence) ||
    proposed.proposal.commandSha256 !== selection.commandSha256 ||
    proposed.proposal.basisSha256 !== selection.basisSha256
  )
    return refuseAtlasSync('proposal-selection-changed');
  const retained = readAtlasSyncToolResultInTx(tx, proposed.producer, work);
  const locator = atlasSyncProposalLocatorSchema.parse({
    kind: 'atlas-sync-proposal',
    native: retained.locator,
    commandSha256: proposed.proposal.commandSha256,
    basisSha256: proposed.proposal.basisSha256,
  });
  return { proposal: proposed.proposal, locator };
}

export function resolveAtlasSyncReviewInTx(
  tx: BetterSqliteTransactionContext,
  operation: AtlasSyncProducerCapture['operation'],
  occurrence: AtlasSyncProducerCapture['occurrence'],
  work: AtlasReadWork,
) {
  if (occurrence.toolName !== 'atlas_sync_review')
    return refuseAtlasSync('retained-review-purpose');
  const mappings = work.read(() =>
    tx.allSync<{ conversation_id: string }>(
      'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=?',
      operation.projectPath,
      operation.sessionId,
    ),
  );
  if (mappings.length !== 1) return refuseAtlasSync('retained-review-map');
  const rows = work.read(() =>
    tx.allSync<{ record: string }>(
      `SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool'
    AND json_extract(record,'$.input.assistant')=? AND json_extract(record,'$.input.callId')=? LIMIT 2`,
      Number(mappings[0].conversation_id),
      Number(occurrence.sourceMessageId.slice(3)),
      occurrence.callId,
    ),
  );
  if (rows.length !== 1) return refuseAtlasSync('retained-review-task');
  const task = JSON.parse(rows[0].record) as Task,
    entryId = task.state.outcome?.result?.entryId;
  if (!entryId) return refuseAtlasSync('retained-review-incomplete');
  const entry = record<Entry>(tx, 'entries', entryId, work),
    text = entry.model?.length === 1 && textOf(entry.model[0]);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024)
    return refuseAtlasSync('retained-review-window');
  const reviewed = atlasSyncRetainedReviewSchema.parse(JSON.parse(text));
  if (
    nativeSourceHash(reviewed.producer.operation) !== nativeSourceHash(operation) ||
    nativeSourceHash(reviewed.producer.occurrence) !== nativeSourceHash(occurrence)
  )
    return refuseAtlasSync('retained-review-original');
  const retained = readAtlasSyncToolResultInTx(tx, reviewed.producer, work);
  return { reviewed, locator: retained.locator };
}

export function readAtlasSyncApplyApprovalInTx(
  tx: BetterSqliteTransactionContext,
  runtime: ClosurePiDurableRuntime,
  parent: NativeOriginalRequestBookend,
  params: unknown,
  proposal: PiNativeAtlasSyncProposalLocator,
  review: ReturnType<typeof resolveAtlasSyncReviewInTx>,
  source: AtlasSyncSourceQualification,
): AtlasSyncApplyProof {
  const work = source.work,
    own = parent.original;
  runtime.owner.guard(tx);
  parent.assertCurrent();
  const producer = captureAtlasSyncProducerInTx(tx, parent, params, work);
  if (
    producer.occurrence.toolName !== 'atlas_sync_apply' ||
    nativeSourceHash(proposal.native.operation) !== nativeSourceHash(producer.operation) ||
    nativeSourceHash(review.locator.operation) !== nativeSourceHash(producer.operation) ||
    nativeSourceHash(review.reviewed.proposal) !== nativeSourceHash(proposal) ||
    !review.reviewed.child
  )
    return refuseAtlasSync('apply-same-parent-required');
  assertWorkbenchInheritedEffect(tx, runtime.authority, {
    ...producer.operation,
    conversationId: own.conversationId,
    workId: source.proposal.workId,
    actor: own.actor,
    effect: {
      taskId: own.originalRequestId,
      toolId: 'atlas_sync_apply',
      targets: [{ domain: 'file', id: 'maps/atlas.json' }],
    },
  });
  const state = runtime.authority.readWorkbenchInTx(tx, own.conversationId);
  if (
    state?.state !== 'execution' ||
    !state.grant ||
    state.grant.revokedAtMs !== undefined ||
    state.workId !== source.proposal.workId ||
    state.sessionId !== own.sessionId
  )
    return refuseAtlasSync('same-parent-author-approval-required');
  const grant = state.grant;
  const readAuthor = (entryId: string, kind: string, prefix: string) => {
    const entry = record<Entry & { data: Record<string, unknown> }>(
      tx,
      'entries',
      Number(entryId),
      work,
    );
    const submission = JSON.parse(
      work.read(() =>
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(own.conversationId),
          `${prefix}:${entry.data.requestId}`,
        ),
      )?.record ?? 'null',
    );
    if (
      String(entry.id) !== entryId ||
      String(entry.conversationId) !== own.conversationId ||
      entry.kind !== kind ||
      submission?.type !== 'write' ||
      submission.status !== 'done' ||
      submission.entry !== entry.id ||
      String(submission.conversationId) !== own.conversationId
    )
      return refuseAtlasSync('author-approval-entry');
    return entry;
  };
  const question = readAuthor(grant.questionEntryId, WORKBENCH_QUESTION_KIND, 'workbench-question');
  const answer = readAuthor(grant.answerEntryId, WORKBENCH_ANSWER_KIND, 'workbench-answer');
  if (
    question.data.requestId !== grant.questionId ||
    answer.data.questionId !== grant.questionId ||
    answer.id <= question.id ||
    answer.data.allow !== true ||
    answer.data.text !== grant.answerText ||
    answer.data.sessionId !== own.sessionId ||
    answer.data.workId !== source.proposal.workId ||
    nativeSourceHash(answer.data.scope) !== nativeSourceHash(grant.scope)
  )
    return refuseAtlasSync('author-approval-changed');
  const reopened = readNativeAtlasSyncReviewInTx(
    tx,
    { proposal, child: review.reviewed.child },
    work,
    source,
  );
  if (
    reopened.status !== 'qualified-no-impact' ||
    nativeSourceHash(reopened) !== nativeSourceHash(review.reviewed.review)
  )
    return refuseAtlasSync('review-withheld');
  return atlasSyncApplyProofSchema.parse({
    kind: 'native-atlas-sync-parent',
    version: 1,
    producer,
    proposal,
    review: review.locator,
    commandSha256: source.proposal.commandSha256,
    reviewWitnessSha256: nativeSourceHash(reopened.evidence),
    approval: {
      revision: state.revision,
      stateSha256: nativeSourceHash(state),
      questionEntryId: grant.questionEntryId,
      answerEntryId: grant.answerEntryId,
      questionSha256: nativeSourceHash(question),
      answerSha256: nativeSourceHash(answer),
    },
  });
}

const recipeSchema = z
  .object({
    version: z.literal(1),
    operation: atlasSyncOperationSchema,
    reviewProducer: producerCaptureSchema,
    proposal: atlasSyncProposalLocatorSchema,
    candidate: atlasSyncProposalSchema,
    coverage: atlasSyncCoverageSchema,
    projectFile: nativeConsumedFileStateSchema,
    mapFile: nativeConsumedFileStateSchema,
    systemSha256: sha,
    taskSha256: sha,
  })
  .strict();
export type NativeAtlasSyncRecipe = z.infer<typeof recipeSchema>;
export function captureNativeAtlasSyncRecipe(input: {
  operation: NativeAtlasSyncRecipe['operation'];
  producer: AtlasSyncProducerCapture;
  proposal: PiNativeAtlasSyncProposalLocator;
  source: AtlasSyncSourceQualification;
  systemPrompt: string;
  taskPrompt: string;
}): NativeAtlasSyncRecipe {
  const source = input.source,
    coverage = captureAtlasSyncCoverage(source);
  if (
    !input.systemPrompt ||
    !input.taskPrompt.includes(stableReviewTask(source.proposal, coverage)) ||
    input.producer.occurrence.toolName !== 'atlas_sync_review' ||
    nativeSourceHash(input.proposal.native.operation) !== nativeSourceHash(input.operation) ||
    nativeSourceHash(input.producer.operation) !== nativeSourceHash(input.operation)
  )
    return refuseAtlasSync('closed-review-prompt');
  return recipeSchema.parse({
    version: 1,
    operation: input.operation,
    reviewProducer: input.producer,
    proposal: input.proposal,
    candidate: source.proposal,
    coverage,
    projectFile: source.work.read(() =>
      readNativeChapterProjectDocumentWithSha(input.operation.projectPath),
    ).source,
    mapFile: source.work.read(() =>
      readNativeConsumedFile(
        path.join(input.operation.projectPath, 'maps/atlas.json'),
        input.operation.projectPath,
      ),
    ).source,
    systemSha256: atlasSyncBytesHash(input.systemPrompt),
    taskSha256: atlasSyncBytesHash(input.taskPrompt),
  });
}
export const stableReviewTask = (
  proposal: NativeAtlasSyncRecipe['candidate'],
  coverage: NativeAtlasSyncRecipe['coverage'],
) => JSON.stringify({ kind: 'atlas-sync-review-input', version: 1, proposal, coverage });
export function assertNativeAtlasSyncRecipeCurrent(
  recipe: NativeAtlasSyncRecipe,
  work: AtlasReadWork,
): void {
  const project = recipe.operation.projectPath;
  if (
    nativeSourceHash(work.read(() => readNativeChapterProjectDocumentWithSha(project)).source) !==
      nativeSourceHash(recipe.projectFile) ||
    nativeSourceHash(
      work.read(() => readNativeConsumedFile(path.join(project, 'maps/atlas.json'), project))
        .source,
    ) !== nativeSourceHash(recipe.mapFile) ||
    nativeSourceHash(
      work.read(() =>
        getWorldSubject(recipe.candidate.projectId, recipe.candidate.accepted.worldPatch.subjectId),
      ),
    ) !== recipe.candidate.accepted.worldSubjectSha256
  )
    return refuseAtlasSync('recipe-source-map-changed');
  for (const member of recipe.coverage.members) {
    const read = work.read(() =>
      readNativeConsumedFile(path.join(project, member.relativePath), project),
    );
    if (read.source.sha256 !== member.fileSha256 || read.bytes?.length !== member.byteLength)
      return refuseAtlasSync('recipe-chapter-changed');
  }
}

const physicalMemberSchema = z
  .object({
    entryId: positive,
    entrySha256: sha,
    occurrenceKey: id,
    occurrenceSha256: sha,
    wireIndex: z.number().int().nonnegative(),
    outputSha256: sha,
    read: z.lazy(() => nativeChapterSourceReadSchema),
  })
  .strict();
const physicalSchema = z
  .object({
    version: z.literal(1),
    attemptId: id,
    taskId: id,
    cutoff: id,
    recipeSha256: sha,
    originSha256: sha,
    bodySha256: sha,
    preparedSha256: sha,
    serializedSha256: sha,
    protocol: z.string(),
    inputEntryId: positive,
    completeMapping: z.boolean(),
    proposalVisible: z.boolean(),
    members: z.array(physicalMemberSchema).max(128),
  })
  .strict();
type Physical = z.infer<typeof physicalSchema>;

function readDeliveredChapter(
  tx: BetterSqliteTransactionContext,
  recipe: NativeAtlasSyncRecipe,
  conversationId: string,
  requestId: string,
  entry: Entry,
  work: AtlasReadWork,
) {
  const task = record<Task>(tx, 'tasks', entry.byTaskId!, work);
  const rows = work.read(() =>
    queryRoleChapterReadOccurrences(tx, conversationId, requestId, 'atlas-sync-review-agent'),
  );
  if (rows.length > 128) return refuseAtlasSync('read-occurrence-window');
  const matches = rows.filter((row) => {
    work.charge('visitedNodes');
    return (
      parseNativeToolProducer(
        JSON.parse(row.authority_json!).revisions[NATIVE_TOOL_PRODUCER_REVISION],
      ).toolTaskId === task.id
    );
  });
  if (matches.length !== 1) return refuseAtlasSync('read-occurrence-ambiguous');
  const row = matches[0],
    authority = JSON.parse(row.authority_json!);
  const producer = parseNativeToolProducer(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]),
    occurrence = producer.toolOccurrence;
  if (
    !occurrence ||
    producer.role !== 'atlas-sync-review-agent' ||
    producer.conversationId !== conversationId ||
    producer.requestId !== requestId ||
    !isChapterReadToolId(producer.toolId) ||
    producer.paramsHash !== row.params_hash ||
    producer.manifestRevision !== row.manifest_revision ||
    nativeToolSessionId(producer) !== row.session_id ||
    nativeSourceHash(producer.operation) !== nativeSourceHash(recipe.operation) ||
    task.kind !== 'pi.tool' ||
    task.abortRequested ||
    task.owner !== producer.generationTaskId ||
    task.state.status !== 'terminal' ||
    task.state.outcome?.status !== 'completed' ||
    task.state.outcome.result?.entryId !== entry.id
  )
    return refuseAtlasSync('read-producer');
  const assistant = record<Entry>(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)), work);
  const calls = assistant.model?.[0]?.content;
  const call = Array.isArray(calls)
    ? calls.filter((p) => p.type === 'toolCall')[occurrence.callIndex]
    : undefined;
  if (
    assistant.byTaskId !== producer.generationTaskId ||
    String(assistant.conversationId) !== conversationId ||
    !call ||
    call.id !== occurrence.callId ||
    call.name !== producer.toolId ||
    nativeSourceHash(call.arguments) !== producer.paramsHash ||
    task.input?.assistant !== assistant.id ||
    task.input.callId !== occurrence.callId
  )
    return refuseAtlasSync('read-call');
  const receipts = work.read(() =>
    readNativeChapterSourceReceiptsInTx(tx, {
      operation: recipe.operation,
      actor: authority.actor,
      projectPath: recipe.operation.projectPath,
      sessionIds: [row.session_id],
      qualifyOccurrence: (candidate) => candidate.occurrence_key === row.occurrence_key,
    }),
  );
  const receipt = receipts[0];
  if (
    receipts.length !== 1 ||
    receipt.kind !== 'native-chapter-source-read' ||
    receipt.read.version !== 2 ||
    receipt.read.range ||
    !hasWholeChapterReadMetadata(row.result_json)
  )
    return refuseAtlasSync('whole-read-receipt');
  return { row, receipt };
}

/** Called with the ORIGINAL accepted serialized request operands. It observes
 * prepared.messages directly; it never rebuilds a second model history. */
export function recordAtlasSyncHttpInputInTx(
  tx: BetterSqliteTransactionContext,
  witness: PiNativePreparationWitness,
  protocol: string,
  body: string,
  prepared: NativeHttpPreparedInput,
): void {
  const attempt = tx.getSync<{
    conversation_id: string;
    task_id: string;
    status: string;
    cutoff: string;
    carrier_attempt: number;
    outcome_json: string;
  }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', witness.attemptId);
  const outcome = JSON.parse(attempt?.outcome_json ?? 'null');
  const origin = outcome?.nativeInputOrigin;
  if (!origin) {
    const task = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(witness.taskId))
        ?.record ?? 'null',
    );
    if (
      task?.memos?.[PREPARATION_ORIGIN_MEMO]?.authority?.revisions?.[ATLAS_SYNC_RECIPE_REVISION] !==
      undefined
    )
      return refuseAtlasSync('physical-origin-unavailable');
    return;
  }
  const binding = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      witness.conversationId,
      origin.requestId,
    )?.binding_json ?? 'null',
  ) as Binding;
  const serialized = binding?.authority.revisions[ATLAS_SYNC_RECIPE_REVISION];
  if (!serialized) return;
  if (
    !attempt ||
    attempt.status !== 'dispatching' ||
    attempt.conversation_id !== witness.conversationId ||
    attempt.task_id !== witness.taskId ||
    attempt.carrier_attempt !== witness.ordinal ||
    outcome.atlasSyncPhysicalInput !== undefined
  )
    return refuseAtlasSync('physical-attempt');
  const recipe = recipeSchema.parse(JSON.parse(serialized));
  const work = new AtlasReadWork(new AbortController().signal);
  const generation = record<Task>(tx, 'tasks', Number(witness.taskId), work);
  if (
    generation.state.status !== 'running' ||
    generation.abortRequested ||
    generation.state.checkpoint?.phase !== 'request' ||
    generation.state.checkpoint.attempt !== witness.ordinal ||
    String(generation.state.checkpoint.cutoff) !== attempt.cutoff ||
    origin.bindingHash !== nativeSourceHash(binding)
  )
    return refuseAtlasSync('physical-origin');
  const request = JSON.parse(body) as { messages?: unknown[] };
  const supported =
    protocol === 'openai-compatible' &&
    Array.isArray(request.messages) &&
    nativeSourceHash(request.messages) === nativeSourceHash(prepared.serializedMessages);
  const members: Physical['members'] = [];
  let completeMapping = supported;
  if (supported)
    for (const [wireIndex, wire_] of request.messages!.entries()) {
      const wire = wire_ as Record<string, unknown>;
      if (wire.role !== 'tool') continue;
      const matching = prepared.messages.filter(
        (m) => m.role === 'toolResult' && m.toolCallId === wire.tool_call_id,
      );
      if (
        matching.length !== 1 ||
        matching[0].role !== 'toolResult' ||
        matching[0].isError ||
        typeof wire.content !== 'string' ||
        textOf(matching[0] as unknown as Record<string, unknown>) !== wire.content
      ) {
        completeMapping = false;
        continue;
      }
      if (!isChapterReadToolId(matching[0].toolName ?? '')) {
        if (
          typeof matching[0].toolName !== 'string' ||
          !isBoundedReadonlyToolId(matching[0].toolName)
        )
          completeMapping = false;
        continue;
      }
      const entries = work.read(() =>
        tx.allSync<{ record: string }>(
          `SELECT record FROM entries WHERE conversation_id=? AND id>? AND id<=?
      AND json_extract(record,'$.kind')='pi.tool-result' AND json_extract(record,'$.model[0].toolCallId')=? LIMIT 2`,
          Number(witness.conversationId),
          origin.inputEntryId,
          Number(attempt.cutoff),
          wire.tool_call_id as string,
        ),
      );
      if (entries.length !== 1) {
        completeMapping = false;
        continue;
      }
      const entry = JSON.parse(entries[0].record) as Entry;
      if (nativeSourceHash(entry.model?.[0]) !== nativeSourceHash(matching[0])) {
        completeMapping = false;
        continue;
      }
      const source = readDeliveredChapter(
        tx,
        recipe,
        witness.conversationId,
        origin.requestId,
        entry,
        work,
      );
      if (source.receipt.delivered.sha256 !== atlasSyncBytesHash(wire.content)) {
        completeMapping = false;
        continue;
      }
      members.push({
        entryId: entry.id,
        entrySha256: nativeSourceHash(entry),
        occurrenceKey: source.row.occurrence_key,
        occurrenceSha256: nativeSourceHash(source.row),
        wireIndex,
        outputSha256: atlasSyncBytesHash(wire.content),
        read: source.receipt.read,
      });
    }
  const proposalVisible =
    supported &&
    request.messages!.some(
      (m) =>
        typeof m === 'object' &&
        m !== null &&
        (m as Record<string, unknown>).role === 'user' &&
        wireText((m as Record<string, unknown>).content) !== undefined &&
        atlasSyncBytesHash(wireText((m as Record<string, unknown>).content)!) === recipe.taskSha256,
    );
  const fact: Physical = {
    version: 1,
    attemptId: witness.attemptId,
    taskId: witness.taskId,
    cutoff: attempt.cutoff,
    recipeSha256: nativeSourceHash(recipe),
    originSha256: nativeSourceHash(origin),
    bodySha256: atlasSyncBytesHash(body),
    preparedSha256: nativeSourceHash(prepared.messages),
    serializedSha256: nativeSourceHash(prepared.serializedMessages),
    protocol,
    inputEntryId: origin.inputEntryId,
    completeMapping:
      completeMapping && new Set(members.map((m) => m.entryId)).size === members.length,
    proposalVisible,
    members,
  };
  tx.runSync(
    'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
    JSON.stringify({ ...outcome, atlasSyncPhysicalInput: fact }),
    witness.attemptId,
  );
}

/** The async Host reader and the writer's last synchronous guard use this exact
 * proof body, with their OWN fresh real source qualification and remaining work. */
export function readNativeAtlasSyncReviewInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    proposal: PiNativeAtlasSyncProposalLocator;
    child: PiNativeCompletedAtlasSyncReviewLocator;
  },
  work: AtlasReadWork,
  source: AtlasSyncSourceQualification,
): AtlasSyncReviewResult {
  try {
    return readQualifiedAtlasSyncReviewInTx(atlasSyncMeteredTx(tx, work), input, work, source);
  } catch (error) {
    if (error instanceof AtlasSyncUnavailable)
      return {
        status: 'unknown',
        reason: /coverage|whole/.test(error.reason)
          ? 'coverage-incomplete'
          : /physical|read-receipt/.test(error.reason)
            ? 'physical-input-unqualified'
            : /raw-result|answer-content/.test(error.reason)
              ? 'raw-result-invalid'
              : /source|map|chapter/.test(error.reason)
                ? 'source-unqualified'
                : 'native-completion-unqualified',
        diagnostic: error.message,
      };
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      return {
        status: 'unknown',
        reason: 'raw-result-invalid',
        diagnostic: error.message.slice(0, 8192),
      };
    throw error;
  }
}
function readQualifiedAtlasSyncReviewInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    proposal: PiNativeAtlasSyncProposalLocator;
    child: PiNativeCompletedAtlasSyncReviewLocator;
  },
  work: AtlasReadWork,
  source: AtlasSyncSourceQualification,
): AtlasSyncReviewResult {
  const child = atlasSyncCompletedLocatorSchema.parse(input.child),
    proposalLocator = atlasSyncProposalLocatorSchema.parse(input.proposal);
  if (source.work !== work) return refuseAtlasSync('request-work-mismatch');
  const mappings = work.read(() =>
    tx.allSync<{ business_id: string; parent_business_id: string }>(
      `SELECT business_id,parent_business_id FROM closure_pi_session_map WHERE conversation_id=? AND map_kind='child'`,
      child.conversationId,
    ),
  );
  const binding = JSON.parse(
    work.read(() =>
      tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        child.conversationId,
        child.requestId,
      ),
    )?.binding_json ?? 'null',
  ) as Binding;
  const recipe = recipeSchema.parse(
    JSON.parse(binding.authority.revisions[ATLAS_SYNC_RECIPE_REVISION] ?? 'null'),
  );
  if (
    mappings.length !== 1 ||
    binding.authority.role !== 'atlas-sync-review-agent' ||
    nativeSourceHash(recipe.operation) !== nativeSourceHash(child.operation) ||
    nativeSourceHash(recipe.proposal) !== nativeSourceHash(proposalLocator) ||
    nativeSourceHash(recipe.candidate) !== nativeSourceHash(source.proposal)
  )
    return refuseAtlasSync('review-purpose-or-source');
  const origin = JSON.parse(binding.authority.revisions['closure.operation-origin'] ?? 'null');
  if (
    origin?.kind !== 'operation' ||
    origin.role !== 'atlas-sync-review-agent' ||
    nativeSourceHash(origin.operation) !== nativeSourceHash(child.operation) ||
    nativeSourceHash(origin.toolOccurrence) !== nativeSourceHash(recipe.reviewProducer.occurrence)
  )
    return refuseAtlasSync('review-parent');
  work.charge('sourceReads');
  readNativeAtlasOwnerSourcesInTx(
    tx,
    {
      operation: child.operation,
      conversationId: child.conversationId,
      requestId: child.requestId,
      sessionId: mappings[0].business_id,
    },
    binding.authority.actor,
    work,
  );
  const reopened = resolveAtlasSyncProposalInTx(
    tx,
    {
      operation: proposalLocator.native.operation,
      occurrence: proposalLocator.native.occurrence,
      commandSha256: proposalLocator.commandSha256,
      basisSha256: proposalLocator.basisSha256,
    },
    work,
  );
  if (nativeSourceHash(reopened.locator) !== nativeSourceHash(proposalLocator))
    return refuseAtlasSync('proposal-result-changed');
  const submission = JSON.parse(
    work.read(() =>
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(child.conversationId),
        child.requestId,
      ),
    )?.record ?? 'null',
  );
  const answer = record<Entry>(tx, 'entries', Number(child.answerEntryId), work),
    task = record<Task>(tx, 'tasks', answer.byTaskId!, work);
  qualifyNativeOriginalAnswer({
    conversationId: child.conversationId,
    originalRequestId: child.requestId,
    submission,
    answer,
    task,
  });
  if (
    answer.kind !== 'pi.assistant' ||
    answer.model?.length !== 1 ||
    answer.model[0].stopReason !== 'stop'
  )
    return refuseAtlasSync('non-natural-completion');
  const attempts = work.read(() =>
    tx.allSync<{
      attempt_id: string;
      task_id: string;
      phase: string;
      status: string;
      cutoff: string;
      outcome_json: string;
    }>(
      `SELECT * FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status!='denied' ORDER BY rowid LIMIT 129`,
      child.conversationId,
    ),
  );
  if (!attempts.length || attempts.length > 128 || attempts.some((a) => a.status !== 'settled'))
    return refuseAtlasSync('attempts-unsettled');
  for (const _attempt of attempts) work.charge('visitedNodes');
  qualifyNativeOriginalConsumedSystem(tx, {
    conversationId: child.conversationId,
    submission,
    answer,
    attempts,
    systemSha256: recipe.systemSha256,
    toolContext: true,
  });
  const producing = attempts.filter((a) => Number(a.task_id) === task.id);
  if (producing.length !== 1) return refuseAtlasSync('producing-attempt-ambiguous');
  const attempt = producing[0],
    outcome = JSON.parse(attempt.outcome_json),
    physical = physicalSchema.parse(outcome.atlasSyncPhysicalInput);
  const inputEntry = record<Entry>(tx, 'entries', submission.entry, work);
  const inputText = inputEntry.model?.[0]?.content;
  if (
    inputEntry.kind !== 'pi.user' ||
    inputEntry.model?.length !== 1 ||
    typeof inputText !== 'string' ||
    atlasSyncBytesHash(inputText) !== recipe.taskSha256 ||
    physical.attemptId !== attempt.attempt_id ||
    physical.taskId !== attempt.task_id ||
    physical.cutoff !== attempt.cutoff ||
    physical.recipeSha256 !== nativeSourceHash(recipe) ||
    physical.originSha256 !== nativeSourceHash(outcome.nativeInputOrigin) ||
    outcome.nativeInputOrigin.bindingHash !== nativeSourceHash(binding) ||
    outcome.nativeInputOrigin.inputEntryHash !== nativeSourceHash(inputEntry) ||
    !physical.completeMapping ||
    !physical.proposalVisible ||
    physical.protocol !== 'openai-compatible'
  )
    return refuseAtlasSync('physical-input-unqualified');
  // Only this natural answer's FINAL physical request covers prose. No union of
  // earlier/discarded attempts can fill a missing chapter in the final request.
  for (const member of recipe.coverage.members) {
    work.charge('visitedNodes');
    const matches = physical.members.filter(
      (m) =>
        m.read.chapterId === member.chapterId &&
        m.read.relativePath === member.relativePath &&
        m.read.sha256 === member.fileSha256 &&
        !m.read.range,
    );
    if (matches.length !== 1) return refuseAtlasSync('final-whole-coverage-incomplete');
    const retained = matches[0],
      entry = record<Entry>(tx, 'entries', retained.entryId, work);
    if (
      entry.id <= submission.entry ||
      entry.id > Number(attempt.cutoff) ||
      entry.id >= answer.id ||
      nativeSourceHash(entry) !== retained.entrySha256
    )
      return refuseAtlasSync('physical-member-changed');
    const actual = readDeliveredChapter(
      tx,
      recipe,
      child.conversationId,
      child.requestId,
      entry,
      work,
    );
    if (
      nativeSourceHash(actual.row) !== retained.occurrenceSha256 ||
      actual.row.occurrence_key !== retained.occurrenceKey ||
      nativeSourceHash(actual.receipt.read) !== nativeSourceHash(retained.read)
    )
      return refuseAtlasSync('physical-receipt-changed');
  }
  const content = textOf(answer.model[0]);
  if (content === undefined) return refuseAtlasSync('answer-content');
  const raw = parseAtlasSyncRawOutput(content, recipe.candidate, recipe.coverage, (relative) => {
    const file = work.read(() =>
      readNativeConsumedFile(
        path.join(child.operation.projectPath, relative),
        child.operation.projectPath,
      ),
    );
    if (file.bytes === null) return refuseAtlasSync('chapter-disappeared');
    return file.bytes;
  });
  source.assertSourcesCurrent();
  assertNativeAtlasSyncRecipeCurrent(recipe, work);
  if (nativeSourceHash(captureAtlasSyncCoverage(source)) !== nativeSourceHash(recipe.coverage))
    return refuseAtlasSync('whole-author-catalog-changed');
  const evidence = atlasSyncReviewEvidenceSchema.parse({
    proposal: proposalLocator,
    child,
    commandSha256: recipe.candidate.commandSha256,
    basisSha256: recipe.candidate.basisSha256,
    coverageSha256: recipe.coverage.coverageSha256,
    bindingSha256: nativeSourceHash(binding),
    answerSha256: nativeSourceHash(answer),
    attemptsSha256: nativeSourceHash(attempts),
    physicalInputSha256: nativeSourceHash(physical),
    sourceRefs: [
      recipe.coverage.projectSource,
      recipe.coverage.acceptedSource,
      ...recipe.coverage.members.map((m) => sourceRefSchema.parse(m.source)),
    ],
    raw,
  });
  if (raw.verdict === 'impact') return { status: 'impact', coverage: 'complete', evidence };
  if (raw.verdict !== 'no-impact' || raw.degraded)
    return {
      status: 'unknown',
      reason: 'model-uncertain',
      diagnostic: raw.summary || 'The completed reader withheld a semantic judgment.',
    };
  return { status: 'qualified-no-impact', evidence };
}
registerL3RuntimePorts({
  piDurableHttpInputObservers: {
    recordAtlasSyncHttpInputInTx: (tx, witness, protocol, body, prepared) =>
      recordAtlasSyncHttpInputInTx(tx as never, witness, protocol, body, prepared as never),
  },
});
