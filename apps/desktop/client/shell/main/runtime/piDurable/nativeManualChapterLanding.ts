import type {
  NativeDialoguePorts,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import {
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../nativeChapterSourceReceipt';
import {
  assertNativeManualChapterCurrentInTx,
  readNativeManualChapterInTx,
} from './nativeManualChapterAction';
import {
  captureNativeToolManifest,
  nativeSourceHash,
  nativeToolSessionId,
  NATIVE_TOOL_PRODUCER_REVISION,
  parseNativeToolProducer,
} from './nativeOperationTool';
import {
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
const refuse = (reason: string): never => {
  throw new Error(reason);
};

/** The manual branch of the original operation validator, shared by hot admission
 * and detached history. This checks the existing write, packet, budget and roles;
 * a serialized operation or a current chapter cannot supply any of these facts. */
export function readNativeManualChapterOperationInTx(
  tx: Reader,
  ref: PiNativeOperationRef,
  actor: string,
  requireCurrent = false,
) {
  const maps = tx.allSync<{ conversation_id: string; map_kind: string }>(
    "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND map_kind IN ('session','child','oneshot') AND business_id=?",
    ref.projectPath,
    ref.sessionId,
  );
  if (maps.length !== 1) return refuse('native-operation-map-unavailable-or-ambiguous');
  const original = requireCurrent
    ? assertNativeManualChapterCurrentInTx(tx, ref, actor)
    : readNativeManualChapterInTx(tx, ref, actor);
  const snapshot = parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]);
  const budget = readRunBudgetFromBindingJson(JSON.stringify(original.binding));
  if (
    snapshot.rootKind !== 'manual-chapter' ||
    maps[0].map_kind !== 'session' ||
    budget.kind !== 'block' ||
    snapshot.parentOperation !== undefined ||
    snapshot.sessionId !== ref.sessionId ||
    snapshot.originalRequestId !== ref.originalRequestId ||
    snapshot.projectPath !== ref.projectPath ||
    snapshot.rootInvocationKey !== `chapter:${ref.sessionId}` ||
    snapshot.rootRole !== 'chain-mutation' ||
    nativeSourceHash(snapshot.roles) !== nativeSourceHash(original.artifact.modelCapture.roles) ||
    snapshot.authorPermissionMode !== 'discussion' ||
    budget.block.source !== 'ordinary-run-plan' ||
    budget.block.outputCapTokens !== undefined ||
    budget.block.ceilingTokens !== original.artifact.packet.budget.ceilingTokens ||
    budget.block.sourceRef !== original.artifact.packet.budget.planId ||
    Object.entries(original.artifact.sourceRevisions).some(
      ([key, value]) => original.revisions[key] !== value,
    )
  )
    return refuse('native-manual-chapter-operation-domain-mismatch');
  return {
    ...original,
    snapshot,
    block: budget.block,
    rawBlock: original.binding.runBudget as PiRunBudgetBindingBlock,
    lineage: [{ ...ref }],
  };
}

/** Exact original accept-only projection of the existing source-receipt validator.
 * Manual programmatic accepts belong to this one write original, never a later
 * model tool, discussion/source-update derivative, or an unrelated family member.
 * The final receipt/status/result parser is the existing source validator. */
export function readNativeManualChapterLandingInTx(
  tx: Reader,
  input: Parameters<NonNullable<NativeDialoguePorts['readNativeManualChapterLanding']>>[0],
  actor: string,
) {
  const operation = input.author.operation;
  const root = readNativeManualChapterOperationInTx(tx, operation, actor);
  // One readonly transaction has one immutable original. Reuse its fully checked
  // packet; the author reference is still compared exactly, never trusted.
  if (nativeSourceHash(input.author) !== nativeSourceHash(root.author))
    return refuse('native-manual-chapter-reference-mismatch');
  const manual = root;
  const params = input.params;
  if (
    params.chapterId !== manual.artifact.packet.chapterId ||
    nativeSourceHash(params.createPlan ?? null) !==
      nativeSourceHash(manual.artifact.packet.createPlan ?? null) ||
    (manual.artifact.packet.createPlan &&
      params.episodeId !== manual.artifact.packet.request.episodeId)
  )
    return refuse('native-manual-chapter-landing-target-mismatch');
  const rows = tx.allSync<NativeChapterSourceOccurrenceRow>(
    'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE origin IN (?,?) ORDER BY rowid LIMIT 32769',
    'native-operation-tool',
    'native-author-profile-auto',
  );
  if (rows.length > 32768) return refuse('native-operation-source-occurrence-window-exhausted');
  const sessions: string[] = [],
    allowed = new Set<string>();
  for (const row of rows) {
    if (
      row.origin !== 'native-operation-tool' ||
      row.tool_id !== 'accept_chapter_candidate' ||
      row.params_hash !== nativeSourceHash(params)
    )
      continue;
    const authority: unknown = JSON.parse(row.authority_json ?? 'null');
    if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
      return refuse('native-operation-source-occurrence-identity-mismatch');
    const producer = parseNativeToolProducer(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]);
    // A damaged lineage cannot hide a row that names this exact original.
    if (
      nativeSourceHash(producer.operation) !== nativeSourceHash(operation) &&
      !producer.lineage.some((ref) => nativeSourceHash(ref) === nativeSourceHash(operation))
    )
      continue;
    const original =
      nativeSourceHash(producer.operation) === nativeSourceHash(operation)
        ? root
        : readNativeManualChapterOperationInTx(tx, producer.operation, actor);
    if (nativeSourceHash(original.lineage) !== nativeSourceHash(producer.lineage))
      return refuse('native-operation-source-lineage-mismatch');
    if (
      authority.actor !== actor ||
      authority.projectPath !== operation.projectPath ||
      nativeToolSessionId(producer) !== row.session_id ||
      row.occurrence_key !== `${row.session_id}:leaf` ||
      row.tool_id !== producer.toolId ||
      row.params_hash !== producer.paramsHash ||
      row.manifest_revision !== producer.manifestRevision
    )
      return refuse('native-operation-source-occurrence-identity-mismatch');
    const current = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
      "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
      row.session_id,
    );
    if (
      current?.actor !== actor ||
      current.project_path !== operation.projectPath ||
      JSON.parse(current.revisions_json)[NATIVE_TOOL_PRODUCER_REVISION] !==
        authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]
    )
      return refuse('native-operation-source-occurrence-authority-unavailable');
    if (
      producer.sourceUpdateSource ||
      producer.discussionSource ||
      producer.toolOccurrence ||
      producer.rootToolOccurrence ||
      producer.conversationId !== original.conversationId ||
      producer.requestId !== producer.operation.originalRequestId ||
      producer.role !== 'chain-mutation' ||
      nativeSourceHash(producer.operation) !== nativeSourceHash(operation)
    )
      return refuse('native-operation-source-programmatic-witness-unavailable');
    const role = parseNativeConfiguredRole(original.snapshot.roles[producer.role]);
    const spec = captureNativeToolManifest(role.toolCandidates ?? []).find(
      (candidate) => candidate.id === producer.toolId,
    );
    if (
      !spec ||
      (spec.manifestRevision ?? nativeSourceHash(JSON.parse(JSON.stringify(spec)))) !==
        producer.manifestRevision
    )
      return refuse('native-operation-source-manifest-mismatch');
    const own = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      producer.conversationId,
      producer.requestId,
    );
    const budget = readRunBudgetFromBindingJson(own?.binding_json);
    const binding = JSON.parse(own?.binding_json ?? 'null');
    if (
      budget.kind !== 'block' ||
      !sameRunBudgetBindingBlock(budget.block, root.block) ||
      binding?.authority?.actor !== actor ||
      binding.authority.projectPath !== operation.projectPath
    )
      return refuse('native-operation-source-original-binding-unavailable');
    sessions.push(row.session_id);
    allowed.add(row.occurrence_key);
  }
  if (!sessions.length) return undefined;
  const receipts = readNativeChapterSourceReceiptsInTx(tx as BetterSqliteTransactionContext, {
    operation,
    actor,
    projectPath: operation.projectPath,
    sessionIds: [...new Set(sessions)],
    qualifyOccurrence: (row) => allowed.has(row.occurrence_key),
  });
  const mutations = receipts.filter((receipt) => receipt.kind === 'native-chapter-source-mutation');
  if (mutations.length > 1) return refuse('native-manual-chapter-landing-ambiguous');
  return mutations[0];
}

import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
registerNativeDialoguePorts({
  readNativeManualChapterLandingInTx: readNativeManualChapterLandingInTx as never,
});
