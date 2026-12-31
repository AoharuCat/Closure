import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import { assertNativeEnhancedDecisionModelsCurrent } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { readNativeEnhancedResearchReportIntake } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedResearchReport';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import {
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type {
  PiNativeChapterSourceMutationReceipt,
  PiNativeEnhancedGoalRunInput,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { ProjectHostState } from '../types/internalHostState';
import type { DomainPortsDeps } from './domainPortsDeps';

export function createEnhancedGoalOriginalReader(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  input: PiNativeEnhancedGoalRunInput;
  signal: AbortSignal;
}) {
  const { deps, host, input, signal } = params;
  const { actor, exactOperationBindingInTx, projectPath, readOperationSourceReceiptsInTx } =
    deps.kernel;
  const { researchReportInTx } = deps.enhanced;
  const { summaryBindingHash, summaryOccurrenceInTx } = deps.workflow;

  return function readOriginal(
    tx: BetterSqliteTransactionContext,
    pendingPostTagReceipt?: PiNativeChapterSourceMutationReceipt,
  ) {
    signal.throwIfAborted();
    const saved = readNativeEnhancedGoalState(tx, input.ref);
    const mapping = tx.getSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
      projectPath,
      input.ref.operation.sessionId,
    );
    const done =
      mapping &&
      tx.getSync<{ status: string }>(
        'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(mapping.conversation_id),
        input.ref.operation.originalRequestId,
      )?.status === 'done';
    const occurrence =
      saved?.state.continueActionIds.length && done ? undefined : input.toolOccurrence;
    const effectStarted =
      !!saved &&
      (saved.state.publication.status !== 'pending' || !!saved.state.publicationHistory?.length);
    const root = exactOperationBindingInTx(
      host,
      tx,
      input.ref.operation,
      effectStarted ? 'history' : false,
      occurrence,
    );
    const capture = root.snapshot.enhancedGeneration;
    if (!capture) throw new Error('native-enhanced-operation-not-armed');
    assertNativeEnhancedDecisionModelsCurrent(capture, readModelConfigFromDisk());
    if (!Object.hasOwn(root.snapshot.roles, input.role))
      throw new Error('native-enhanced-role-unavailable');
    let original = root.revisions['closure.enhanced-original-input'];
    let summary: NativeEnhancedSummaryIntake | undefined;
    if (input.family === 'setting-summary') {
      summary = readNativeEnhancedSummaryIntake(tx, input.ref);
      if (
        !summary ||
        input.role !== 'setting-summary' ||
        summaryBindingHash(root) !== summary.bindingSha256 ||
        nativeSourceHash(input.toolOccurrence) !== nativeSourceHash(summary.occurrence)
      )
        throw new Error('native-summary-original-unavailable');
      summaryOccurrenceInTx(host, tx, summary);
      original = summary.original;
    }
    if (input.family === 'world-extraction') {
      if (root.snapshot.rootKind !== 'source-update' || input.role !== 'source-update-world')
        throw new Error('native-source-update-enhanced-original-mismatch');
      const frozen = JSON.parse(root.revisions['closure.enhanced-world-inputs'] ?? 'null');
      if (!isPlainObject(frozen) || typeof frozen[input.ref.goalKey] !== 'string')
        throw new Error('native-source-update-enhanced-original-unavailable');
      original = frozen[input.ref.goalKey] as string;
    }
    if (input.family === 'research' && input.role === 'research-report') {
      const intake = readNativeEnhancedResearchReportIntake(tx, input.ref);
      if (!intake || nativeSourceHash(intake.occurrence) !== nativeSourceHash(input.toolOccurrence))
        throw new Error('native-enhanced-research-report-original-unavailable');
      researchReportInTx(host, tx, intake);
      original = intake.original;
    }
    if (!original) throw new Error('native-enhanced-original-input-unavailable');
    const lineage = root.lineage;
    let decisionOperation: PiNativeOperationRef = input.ref.operation;
    if (saved?.state.decisionOriginal) {
      const decisionOp = saved.state.decisionOriginal;
      const decisionMap = tx.allSync<{ conversation_id: string; map_kind: string }>(
        "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND map_kind IN ('session','child','oneshot','card') AND business_id=?",
        projectPath,
        decisionOp.sessionId,
      );
      const decisionBindingRow =
        decisionMap.length === 1
          ? tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              decisionMap[0].conversation_id,
              decisionOp.originalRequestId,
            )
          : undefined;
      let parsedDecisionBinding: unknown;
      try {
        parsedDecisionBinding = decisionBindingRow
          ? JSON.parse(decisionBindingRow.binding_json)
          : undefined;
      } catch {
        parsedDecisionBinding = undefined;
      }
      const decisionRevisions =
        isPlainObject(parsedDecisionBinding) &&
        isPlainObject(parsedDecisionBinding.authority) &&
        isPlainObject(parsedDecisionBinding.authority.revisions)
          ? (parsedDecisionBinding.authority.revisions as Record<string, unknown>)
          : undefined;
      const isDelegatedChildDecision =
        decisionMap.length === 1 &&
        decisionMap[0].map_kind === 'child' &&
        decisionRevisions !== undefined &&
        decisionRevisions[OPERATION_REVISION] === undefined &&
        typeof decisionRevisions[OPERATION_ORIGIN_REVISION] === 'string';
      if (isDelegatedChildDecision) {
        const decisionConversationId = decisionMap[0].conversation_id;
        const decisionBinding = parsedDecisionBinding as Record<string, unknown>;
        const decisionAuthority = decisionBinding.authority as Record<string, unknown>;
        if (
          decisionOp.projectPath !== projectPath ||
          String(decisionBinding.conversationId) !== decisionConversationId ||
          decisionBinding.requestId !== decisionOp.originalRequestId ||
          decisionAuthority.actor !== actor ||
          decisionAuthority.projectPath !== projectPath ||
          !Number.isSafeInteger(decisionAuthority.cancelGeneration)
        )
          throw new Error('native-enhanced-decision-member-unrelated');
        const memberAuthority = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          decisionConversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!memberAuthority.ok)
          throw new Error(`native-enhanced-decision-member-${memberAuthority.code}`);
        if (memberAuthority.binding.cancelGeneration !== decisionAuthority.cancelGeneration)
          throw new Error('native-enhanced-decision-member-cancelled');
        const memberBudget = readRunBudgetFromBindingJson(decisionBindingRow!.binding_json);
        const memberRawBlock = decisionBinding.runBudget as PiRunBudgetBindingBlock | undefined;
        if (
          memberBudget.kind !== 'block' ||
          !memberRawBlock ||
          !sameRunBudgetBindingBlock(memberRawBlock, root.rawBlock)
        )
          throw new Error('native-enhanced-decision-member-unrelated');
        const subRow = tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(decisionConversationId),
          decisionOp.originalRequestId,
        );
        const sub = subRow ? (JSON.parse(subRow.record) as unknown) : undefined;
        if (
          !isPlainObject(sub) ||
          sub.type !== 'input' ||
          String(sub.conversationId) !== decisionConversationId ||
          sub.requestId !== decisionOp.originalRequestId
        )
          throw new Error('native-enhanced-decision-member-submission-unavailable');
        if (sub.status === 'done') {
          const answerRow =
            typeof sub.answer === 'number'
              ? tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', sub.answer)
              : undefined;
          const answer = answerRow ? (JSON.parse(answerRow.record) as unknown) : undefined;
          const taskRow =
            isPlainObject(answer) && typeof answer.byTaskId === 'number'
              ? tx.getSync<{ record: string }>(
                  'SELECT record FROM tasks WHERE id=?',
                  answer.byTaskId,
                )
              : undefined;
          const task = taskRow ? (JSON.parse(taskRow.record) as unknown) : undefined;
          qualifyNativeOriginalAnswer({
            conversationId: decisionConversationId,
            originalRequestId: decisionOp.originalRequestId,
            submission: sub,
            answer,
            task,
          });
        } else if (sub.status === 'placed') {
          const inputRow =
            typeof sub.entry === 'number'
              ? tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', sub.entry)
              : undefined;
          const inputEntry = inputRow ? (JSON.parse(inputRow.record) as unknown) : undefined;
          if (
            !isPlainObject(inputEntry) ||
            inputEntry.kind !== 'pi.user' ||
            inputEntry.id !== sub.entry ||
            String(inputEntry.conversationId) !== decisionConversationId
          )
            throw new Error('native-enhanced-decision-member-submission-unavailable');
          const genTasks = tx.allSync<{ record: string }>(
            "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.generation' LIMIT 65",
            Number(decisionConversationId),
          );
          if (
            genTasks.length > 64 ||
            genTasks.some((row) => {
              const t = JSON.parse(row.record) as unknown;
              return !isPlainObject(t) || t.abortRequested !== false;
            })
          )
            throw new Error('native-enhanced-decision-member-submission-unavailable');
        } else {
          throw new Error('native-enhanced-decision-member-submission-unavailable');
        }
        let origin: unknown;
        try {
          origin = JSON.parse(decisionRevisions[OPERATION_ORIGIN_REVISION] as string);
        } catch {
          throw new Error('native-enhanced-decision-member-unrelated');
        }
        const originOp =
          isPlainObject(origin) && origin.kind === 'operation' && isPlainObject(origin.operation)
            ? (origin.operation as unknown as PiNativeOperationRef)
            : undefined;
        if (
          !originOp ||
          originOp.projectPath !== projectPath ||
          typeof originOp.sessionId !== 'string' ||
          !originOp.sessionId ||
          typeof originOp.originalRequestId !== 'string' ||
          !originOp.originalRequestId ||
          decisionRevisions['origin-session'] !== originOp.sessionId
        )
          throw new Error('native-enhanced-decision-member-unrelated');
        const originMatchesRoot =
          nativeSourceHash(originOp) === nativeSourceHash(input.ref.operation);
        const originParent = originMatchesRoot
          ? root
          : exactOperationBindingInTx(host, tx, originOp, effectStarted ? 'history' : false);
        if (
          decisionRevisions['origin-parent-conversation'] !== originParent.conversationId ||
          !sameRunBudgetBindingBlock(originParent.rawBlock, root.rawBlock) ||
          !originParent.lineage.some(
            (ref) => nativeSourceHash(ref) === nativeSourceHash(input.ref.operation),
          )
        )
          throw new Error('native-enhanced-decision-member-unrelated');
        if (typeof decisionRevisions[OPERATION_LINEAGE_REVISION] === 'string') {
          let frozenLineage: unknown;
          try {
            frozenLineage = JSON.parse(decisionRevisions[OPERATION_LINEAGE_REVISION] as string);
          } catch {
            throw new Error('native-enhanced-decision-member-unrelated');
          }
          if (
            !Array.isArray(frozenLineage) ||
            !frozenLineage.some(
              (ref) => nativeSourceHash(ref) === nativeSourceHash(input.ref.operation),
            )
          )
            throw new Error('native-enhanced-decision-member-unrelated');
        }
        decisionOperation = input.ref.operation;
      } else {
        const member = exactOperationBindingInTx(
          host,
          tx,
          decisionOp,
          effectStarted ? 'history' : false,
        );
        if (
          !sameRunBudgetBindingBlock(member.rawBlock, root.rawBlock) ||
          (!member.lineage.some(
            (ref) => nativeSourceHash(ref) === nativeSourceHash(input.ref.operation),
          ) &&
            nativeSourceHash(decisionOp) !== nativeSourceHash(input.ref.operation))
        )
          throw new Error('native-enhanced-decision-member-unrelated');
        decisionOperation = decisionOp;
      }
    }
    const authority = host.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      root.conversationId,
      { actor, expectedProjectPath: projectPath },
    );
    if (!authority.ok) throw new Error(`native-enhanced-${authority.code}`);
    if (
      effectStarted &&
      ['write', 'revise'].includes(input.family) &&
      root.revisions.native_chapter_source_basis !== undefined
    ) {
      const receipts = readOperationSourceReceiptsInTx(host, tx, input.ref.operation);
      assertNativeChapterSourceReceiptsCurrent(
        projectPath,
        root.revisions,
        pendingPostTagReceipt &&
          !receipts.some(
            (r) =>
              r.kind === 'native-chapter-source-mutation' &&
              r.occurrenceKey === pendingPostTagReceipt.occurrenceKey,
          )
          ? [...receipts, pendingPostTagReceipt]
          : receipts,
      );
    }
    return {
      root,
      capture,
      original,
      decisionOperation,
      selection: parseNativeConfiguredRole(root.snapshot.roles[input.role]),
      occurrence,
      lineage,
      cancelGeneration: authority.binding.cancelGeneration,
      summary,
    };
  };
}
