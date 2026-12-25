import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import { assertNativeEnhancedDecisionModelsCurrent } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { readNativeEnhancedResearchReportIntake } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedResearchReport';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import { parseNativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type {
  PiNativeChapterSourceMutationReceipt,
  PiNativeEnhancedGoalRunInput,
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
    if (saved?.state.decisionOriginal) {
      const member = exactOperationBindingInTx(
        host,
        tx,
        saved.state.decisionOriginal,
        effectStarted ? 'history' : false,
      );
      if (
        !sameRunBudgetBindingBlock(member.rawBlock, root.rawBlock) ||
        (!member.lineage.some(
          (ref) => nativeSourceHash(ref) === nativeSourceHash(input.ref.operation),
        ) &&
          nativeSourceHash(saved.state.decisionOriginal) !== nativeSourceHash(input.ref.operation))
      )
        throw new Error('native-enhanced-decision-member-unrelated');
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
      selection: parseNativeConfiguredRole(root.snapshot.roles[input.role]),
      occurrence,
      lineage,
      cancelGeneration: authority.binding.cancelGeneration,
      summary,
    };
  };
}
