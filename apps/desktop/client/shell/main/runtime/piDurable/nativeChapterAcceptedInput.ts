import path from 'node:path';
import type {
  ChapterAcceptArtifact,
  PiNativeConsumedFileState,
  PiNativeChapterSourceReceipt,
  PiNativeOperationRef,
  PiNativeLiveToolOccurrence,
  PiNativeChapterCheckpoint,
  PiNativeChapterSourceMutationReceipt,
} from '@closure/shared-contracts';
import { stripChapterFrontmatter } from '@closure/shared-contracts';
import { chapterFinalSourceText } from '@closure/shared-contracts/server';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeManualChapterOperationInTx } from './nativeManualChapterLanding';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_CALL_KEY_REVISION,
  type NativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  qualifyNativeAcceptedToolProducer,
  qualifyNativeConfiguredRoleToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

/** Readonly original/body evidence. Current permission and source admission remain separate. */
export interface NativeChapterAcceptedInput {
  readonly operation: PiNativeOperationRef;
  readonly nativeOriginal: {
    readonly conversationId: string;
    readonly lineage: readonly PiNativeOperationRef[];
  };
  readonly original:
    | {
        readonly kind: 'manual-chapter';
        readonly author: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef;
      }
    | {
        readonly kind: 'ordinary-chapter';
        readonly parent: PiNativeOperationRef;
        readonly occurrence: PiNativeLiveToolOccurrence;
        readonly parentBindingHash: string;
        readonly conversationId: string;
        readonly submissionId: number;
        readonly inputEntryId: number;
        readonly taskId: number;
        readonly toolTaskId: number;
        readonly paramsHash: string;
      };
  readonly parentSessionId: string;
  readonly executionKey: string;
  readonly episodeId: string;
  readonly chapterId: string;
  readonly candidate: ChapterAcceptArtifact;
  readonly bodyReceipt: PiNativeChapterSourceMutationReceipt;
  readonly checkpoint: PiNativeChapterCheckpoint;
  readonly pointer: { readonly status: string; readonly claimId: string | null };
  /** Stable original/body identity; excludes the changing checkpoint pointer and claim. */
  readonly historical: {
    readonly chapterId: string;
    readonly chapterSource: PiNativeConsumedFileState;
    readonly body: string;
    readonly authorSha256: string;
    readonly runId: string;
    readonly candidateSha256: string;
    readonly landingSha256: string;
  };
}
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
interface Original {
  readonly conversationId: string;
  readonly snapshot: NativeOperationSnapshot;
  readonly revisions: Readonly<Record<string, string>>;
  readonly lineage: readonly PiNativeOperationRef[];
}
const fail = (reason: string): never => {
  throw new Error(`native-ledger-${reason}`);
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const record = (tx: Reader, table: 'entries' | 'tasks' | 'submissions', id: number): unknown =>
  JSON.parse(
    tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)?.record ?? 'null',
  );

/** The same original, accepted body and physical generation proof feeds fresh publication and history.
 * The supplied original/receipt readers are the existing native selectors, not caller metadata. */
export function readNativeChapterAcceptedInputInTx(
  tx: Reader,
  input: {
    readonly operation: PiNativeOperationRef;
    readonly actor: string;
    readonly readOriginal: () => Original;
    readonly readAcceptReceipts: (paramsHash: string) => readonly PiNativeChapterSourceReceipt[];
  },
): NativeChapterAcceptedInput {
  const { operation, actor } = input;
  const root = input.readOriginal();
  const snapshot = root.snapshot;
  if (
    snapshot.rootSource !== 'chapter-chain' ||
    snapshot.projectPath !== operation.projectPath ||
    snapshot.sessionId !== operation.sessionId ||
    snapshot.originalRequestId !== operation.originalRequestId
  )
    fail('chapter-original-required');
  const binding = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    root.conversationId,
    operation.originalRequestId,
  );
  if (!binding) return fail('original-binding-required');
  const originalBinding: unknown = JSON.parse(binding.binding_json);
  const work = resolveProjectWorkIdentity(operation.projectPath);
  if (!work.ok) return fail('work-unavailable');
  for (const ref of root.lineage) {
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      operation.projectPath,
      ref.sessionId,
    );
    const current =
      maps.length === 1
        ? tx.getSync<{ actor: string; project_path: string; cancelled: number }>(
            "SELECT actor,project_path,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            maps[0].conversation_id,
          )
        : undefined;
    if (
      !current ||
      current.actor !== actor ||
      current.project_path !== operation.projectPath ||
      current.cancelled !== 0
    )
      fail('original-current-authority-required');
  }
  let original: NativeChapterAcceptedInput['original'];
  let parentSessionId: string, executionKey: string, episodeId: string, authorSha256: string;
  let explicitChapterId: unknown, createPlan: unknown;
  if (snapshot.rootKind === 'manual-chapter') {
    const manual = readNativeManualChapterOperationInTx(tx, operation, actor);
    if (
      manual.artifact.packet.work.workId !== work.identity.workId ||
      manual.artifact.packet.work.registryId !== work.identity.registryId
    )
      fail('manual-work-changed');
    original = { kind: 'manual-chapter', author: manual.author };
    parentSessionId = operation.sessionId;
    executionKey = snapshot.rootInvocationKey;
    episodeId = manual.artifact.packet.request.episodeId;
    explicitChapterId = manual.artifact.packet.chapterId;
    createPlan = manual.artifact.packet.createPlan;
    // Preserve the existing manual v1 author digest byte-for-byte.
    authorSha256 = nativeSourceHash(manual.author);
  } else {
    const parent = snapshot.parentOperation;
    const raw: unknown = JSON.parse(root.revisions['closure.chapter-execution'] ?? 'null');
    if (
      !parent?.toolOccurrence ||
      parent.toolOccurrence.toolName !== 'write_chapter' ||
      !isPlainObject(raw) ||
      raw.version !== 1 ||
      !isPlainObject(raw.parent) ||
      !isPlainObject(raw.occurrence) ||
      !isPlainObject(raw.child) ||
      !isPlainObject(raw.preparedOrigin) ||
      typeof raw.executionKey !== 'string' ||
      typeof raw.conversationId !== 'string' ||
      typeof raw.parentBindingHash !== 'string' ||
      typeof raw.paramsHash !== 'string' ||
      raw.paramsHash !== raw.callArgumentsHash ||
      ![raw.submissionId, raw.inputEntryId, raw.taskId, raw.toolTaskId].every(positive)
    )
      return fail('ordinary-original-required');
    const parentMaps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      operation.projectPath,
      parent.operation.sessionId,
    );
    const childMaps = tx.allSync<{ parent_business_id: string }>(
      'SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind=?',
      operation.projectPath,
      operation.sessionId,
      snapshot.rootKind === 'child' ? 'child' : 'oneshot',
    );
    const binding =
      parentMaps.length === 1
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            parentMaps[0].conversation_id,
            parent.operation.originalRequestId,
          )
        : undefined;
    const stored: unknown = JSON.parse(root.revisions[OPERATION_ORIGIN_REVISION] ?? 'null');
    if (!isPlainObject(stored)) return fail('ordinary-origin-corrupt');
    const ordinaryOrigin = { ...stored };
    delete ordinaryOrigin.readonlyFallback;
    executionKey = `chapter:${parent.operation.sessionId}:leaf:${parent.toolOccurrence.sourceMessageId}:${parent.toolOccurrence.callIndex}:${parent.toolOccurrence.callId}`;
    if (
      !binding ||
      parentMaps[0].conversation_id !== raw.conversationId ||
      childMaps.length !== 1 ||
      childMaps[0].parent_business_id !== parent.operation.sessionId ||
      nativeSourceHash(JSON.parse(binding.binding_json)) !== raw.parentBindingHash ||
      raw.executionKey !== executionKey ||
      nativeSourceHash(raw.parent) !== nativeSourceHash(parent.operation) ||
      nativeSourceHash(raw.occurrence) !== nativeSourceHash(parent.toolOccurrence) ||
      nativeSourceHash(ordinaryOrigin) !== nativeSourceHash({ kind: 'operation', ...parent }) ||
      raw.child.sessionId !== snapshot.sessionId ||
      raw.child.requestId !== snapshot.originalRequestId ||
      raw.child.invocationKey !== snapshot.rootInvocationKey ||
      raw.child.role !== snapshot.rootRole ||
      raw.child.attempt !== snapshot.rootAttempt ||
      snapshot.rootCallKey !== `${snapshot.rootInvocationKey}#${snapshot.rootAttempt}` ||
      root.revisions[OPERATION_CALL_KEY_REVISION] !== snapshot.rootInvocationKey ||
      raw.preparedOrigin.version !== 1 ||
      raw.preparedOrigin.conversationId !== Number(raw.conversationId) ||
      raw.preparedOrigin.submissionId !== raw.submissionId ||
      raw.preparedOrigin.inputEntryId !== raw.inputEntryId ||
      raw.preparedOrigin.taskId !== raw.taskId ||
      raw.preparedOrigin.requestId !== parent.operation.originalRequestId
    )
      fail('ordinary-parent-binding-changed');
    const submission = record(tx, 'submissions', Number(raw.submissionId));
    const assistant = record(tx, 'entries', Number(parent.toolOccurrence.sourceMessageId.slice(3)));
    const generation = record(tx, 'tasks', Number(raw.taskId));
    const tool = record(tx, 'tasks', Number(raw.toolTaskId));
    const common = {
      conversationId: raw.conversationId,
      originalRequestId: parent.operation.originalRequestId,
      occurrence: parent.toolOccurrence,
      submissionId: Number(raw.submissionId),
      inputEntryId: Number(raw.inputEntryId),
      taskId: Number(raw.taskId),
      toolTaskId: Number(raw.toolTaskId),
      paramsHash: raw.paramsHash,
      callArgumentsHash: raw.paramsHash,
      preparedOrigin: raw.preparedOrigin,
      submission,
      inputEntry: record(tx, 'entries', Number(raw.inputEntryId)),
      assistant,
      generation,
      tool,
    };
    let actual: ReturnType<typeof qualifyNativeAcceptedToolProducer>;
    if (isPlainObject(tool) && isPlainObject(tool.state) && tool.state.status === 'running') {
      const point =
        isPlainObject(generation) &&
        isPlainObject(generation.state) &&
        isPlainObject(generation.state.checkpoint)
          ? generation.state.checkpoint
          : undefined;
      const ids = point && Array.isArray(point.tools) ? point.tools : [];
      if (ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT) return fail('ordinary-tool-window-exhausted');
      actual = qualifyNativeConfiguredRoleToolProducer({
        ...common,
        tools: ids.map((id) => record(tx, 'tasks', Number(id))),
      });
    } else {
      const outcome =
        isPlainObject(tool) && isPlainObject(tool.state) && isPlainObject(tool.state.outcome)
          ? tool.state.outcome
          : undefined;
      const result =
        outcome && isPlainObject(outcome.result)
          ? record(tx, 'entries', Number(outcome.result.entryId))
          : undefined;
      actual = qualifyNativeAcceptedToolProducer({ ...common, result });
    }
    if (
      actual.submissionId !== raw.submissionId ||
      actual.taskId !== raw.taskId ||
      actual.toolTaskId !== raw.toolTaskId ||
      actual.paramsHash !== raw.paramsHash
    )
      fail('ordinary-producer-changed');
    const message =
      isPlainObject(assistant) && Array.isArray(assistant.model) ? assistant.model[0] : undefined;
    const calls =
      isPlainObject(message) && Array.isArray(message.content)
        ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
        : [];
    const call = calls[parent.toolOccurrence.callIndex];
    const params =
      isPlainObject(call) && isPlainObject(call.arguments) ? call.arguments : undefined;
    if (
      !params ||
      typeof params.episodeId !== 'string' ||
      !params.episodeId ||
      nativeSourceHash(params) !== actual.paramsHash
    )
      return fail('ordinary-input-required');
    episodeId = params.episodeId;
    explicitChapterId = params.chapterId;
    parentSessionId = parent.operation.sessionId;
    original = {
      kind: 'ordinary-chapter',
      parent: parent.operation,
      occurrence: parent.toolOccurrence,
      parentBindingHash: raw.parentBindingHash,
      conversationId: raw.conversationId,
      submissionId: Number(raw.submissionId),
      inputEntryId: Number(raw.inputEntryId),
      taskId: Number(raw.taskId),
      toolTaskId: Number(raw.toolTaskId),
      paramsHash: actual.paramsHash,
    };
    authorSha256 = nativeSourceHash(original);
  }
  const row = tx.getSync<{
    run_id: string;
    revision: number;
    snapshot_hash: string;
    status: string;
    claim_id: string | null;
    snapshot_json: string;
    operation_json: string;
    binding_hash: string;
    actor: string;
  }>(
    'SELECT c.run_id,c.revision,c.snapshot_hash,c.status,c.claim_id,v.snapshot_json,v.operation_json,v.binding_hash,v.actor FROM closure_pi_chapter_current c JOIN closure_pi_chapter_checkpoints v ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision WHERE c.project_path=? AND c.parent_session_id=?',
    operation.projectPath,
    parentSessionId,
  );
  const saved: unknown = row ? JSON.parse(row.snapshot_json) : undefined;
  if (
    !row ||
    !isPlainObject(saved) ||
    saved.runId !== row.run_id ||
    saved.projectPath !== operation.projectPath ||
    !isPlainObject(saved.artifacts) ||
    row.actor !== actor ||
    row.binding_hash !== nativeSourceHash(originalBinding) ||
    nativeSourceHash(saved) !== row.snapshot_hash ||
    nativeSourceHash(JSON.parse(row.operation_json)) !== nativeSourceHash(operation)
  )
    return fail('checkpoint-original-changed');
  const artifacts = saved.artifacts;
  const candidate = artifacts.chapter_accept;
  const landing = artifacts.native_manual_pre_extraction_landing;
  const route = artifacts.route_decision;
  const execution = artifacts.native_chain_execution;
  const body = chapterFinalSourceText(artifacts);
  if (
    !isPlainObject(candidate) ||
    typeof candidate.runId !== 'string' ||
    !candidate.runId ||
    typeof candidate.chapterId !== 'string' ||
    !candidate.chapterId ||
    (explicitChapterId !== undefined && candidate.chapterId !== explicitChapterId) ||
    !isPlainObject(candidate.candidate) ||
    !isPlainObject(landing) ||
    nativeSourceHash(landing.candidate) !== nativeSourceHash(candidate) ||
    !isPlainObject(landing.result) ||
    !isPlainObject(landing.result.metadata) ||
    landing.result.metadata.type !== 'workbench-chapter-landed' ||
    landing.result.metadata.applied !== true ||
    !isPlainObject(route) ||
    route.decision !== 'accept_as_truth' ||
    !isPlainObject(execution) ||
    execution.executionKey !== executionKey ||
    execution.parentSessionId !== parentSessionId ||
    !isPlainObject(execution.nodes) ||
    !isPlainObject(execution.nodes['route-agent']) ||
    execution.nodes['route-agent'].completed !== true ||
    body === undefined ||
    !isPlainObject(artifacts.chapter_brief_input) ||
    artifacts.chapter_brief_input.episodeId !== episodeId
  )
    return fail('accepted-body-required');
  if (original.kind === 'ordinary-chapter') createPlan = artifacts.chapter_creation_plan;
  const params = {
    chapterId: candidate.chapterId,
    runId: candidate.runId,
    candidate: candidate.candidate,
    ...(Array.isArray(candidate.storyDecisions) && candidate.storyDecisions.length
      ? { storyDecisions: candidate.storyDecisions }
      : {}),
    ...(createPlan ? { createPlan, episodeId } : {}),
  };
  const receipts = input
    .readAcceptReceipts(nativeSourceHash(params))
    .filter((value) => value.kind === 'native-chapter-source-mutation');
  if (
    receipts.length !== 1 ||
    receipts[0].toolId !== 'accept_chapter_candidate' ||
    receipts[0].paramsHash !== nativeSourceHash(params)
  )
    return fail('confirmed-body-receipt-required');
  const bodyReceipt = receipts[0];
  const target = bodyReceipt.mutation.targets.find(
    (value) => value.kind === 'chapter-source' && value.chapterId === candidate.chapterId,
  );
  if (!target || target.kind !== 'chapter-source' || !target.after.fileSource?.fingerprint)
    return fail('body-file-generation-required');
  const chapter = readNativeConsumedFile(
    path.join(operation.projectPath, 'chapters', `${candidate.chapterId}.md`),
    operation.projectPath,
  );
  if (
    !chapter.bytes ||
    nativeSourceHash(chapter.source) !== nativeSourceHash(target.after.fileSource) ||
    chapter.source.sha256 !== target.after.fileSha256 ||
    stripChapterFrontmatter(
      chapter.bytes
        .toString('utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n'),
    ) !== body
  )
    return fail('accepted-source-changed');
  return {
    operation,
    nativeOriginal: { conversationId: root.conversationId, lineage: root.lineage },
    original,
    parentSessionId,
    executionKey,
    episodeId,
    chapterId: candidate.chapterId,
    candidate: candidate as unknown as ChapterAcceptArtifact,
    bodyReceipt,
    checkpoint: {
      operation,
      snapshot: saved,
      ref: {
        projectPath: operation.projectPath,
        parentSessionId,
        runId: row.run_id,
        revision: row.revision,
        snapshotHash: row.snapshot_hash,
      },
    },
    pointer: { status: row.status, claimId: row.claim_id },
    historical: {
      chapterId: candidate.chapterId,
      chapterSource: chapter.source,
      body,
      authorSha256,
      runId: candidate.runId,
      candidateSha256: nativeSourceHash(candidate),
      landingSha256: nativeSourceHash(bodyReceipt),
    },
  };
}

/** Active scope admission is deliberately separate from historical original/body proof. */
export function assertNativeChapterLedgerScope(
  input: NativeChapterAcceptedInput,
  scope: {
    projectPath: string;
    parentSessionId: string;
    chainNodeId: string;
    chainRunId?: string;
    nativeExecution?: { runId: string; nodeId: string; attempt: number };
  },
  toolId: string,
  params: Record<string, unknown>,
): void {
  const node =
    toolId === 'record_episode_mentions'
      ? 'mention-ledger-node'
      : toolId === 'feedback_ledger_write'
        ? 'feedback-ledger-node'
        : undefined;
  const execution = scope.nativeExecution;
  const snapshot = input.checkpoint.snapshot as {
    runId: string;
    status: string;
    currentNodeId: string | null;
    artifacts: Record<string, unknown>;
  };
  const native = snapshot.artifacts.native_chain_execution as {
    nodes: Record<string, { attempt: number; completed: boolean }>;
  };
  const previous = node ? native.nodes[node] : undefined;
  const retry = snapshot.runId !== scope.chainRunId;
  if (
    !node ||
    scope.projectPath !== input.operation.projectPath ||
    scope.parentSessionId !== input.parentSessionId ||
    scope.chainNodeId !== node ||
    !scope.chainRunId ||
    !execution ||
    execution.runId !== input.executionKey ||
    execution.nodeId !== node ||
    !positive(execution.attempt) ||
    !['running', 'paused'].includes(snapshot.status) ||
    params.episodeId !== input.episodeId ||
    (retry &&
      (snapshot.status !== 'paused' ||
        input.pointer.status !== 'consumed' ||
        !input.pointer.claimId ||
        !snapshot.currentNodeId ||
        native.nodes[snapshot.currentNodeId]?.completed !== false)) ||
    execution.attempt !== (previous ? previous.attempt + (previous.completed ? 1 : 0) : 1)
  )
    fail('current-node-required');
  if (toolId === 'record_episode_mentions') {
    if (params.draftText !== input.historical.body) fail('mention-accepted-input-changed');
  } else if (
    !['review.latest', 'emotion_verify_result', 'completeness_verify_result'].includes(
      String(params.artifactKey),
    ) ||
    !isPlainObject(snapshot.artifacts[String(params.artifactKey)]) ||
    !isPlainObject(params.payload) ||
    nativeSourceHash(params.payload) !==
      nativeSourceHash(snapshot.artifacts[String(params.artifactKey)])
  ) {
    fail('feedback-final-payload-changed');
  }
}
