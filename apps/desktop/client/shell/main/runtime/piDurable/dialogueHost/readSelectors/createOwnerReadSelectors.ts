import type { ModelRef, ResolvedModel, WorkbenchChildRoundTarget } from '@closure/shared-contracts';
import { resolveProjectWorkIdentity } from '../../../../fs/sourceObserver';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { adjudicateNativeAuthorityInTx } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { classifyNativeOperationProjectionAmbiguousInTx } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import {
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
} from '../../nativeOperationTool';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { readWorkbenchChildRound } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import { createWorkbenchDiscussionReadSelectors } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { type NativeTurnControls, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { type NativeOwnerReadContext, sessionRefusal } from '../types/ownerGuards';
import { createAuthorityAndAncestrySelectors } from './authorityAndAncestry';
import { createOneShotOriginSelectors } from './oneShotOriginSelectors';
import { createOperationBindingSelectors } from './operationBindingSelectors';
import { createOperationSourceReceiptsSelector } from './operationSourceReceiptsSelector';
import { createOperationUsageProjection } from './operationUsageProjection';
import { createOriginalProducerSelector } from './originalProducerSelector';
import { createSourceUpdateSelectors } from './sourceUpdateSelectors';

export function createNativeOwnerReadSelectors(
  projectPath: string,
  actor: string,
  resolveExternalModel: (ref: ModelRef) => ResolvedModel = resolveModel,
) {
  const {
    readNativeAuthorityChainInTx,
    readNativeParentsInTx,
    parseNativeParents,
    assertFrozenNativeParents,
    readOriginalAncestryInTx,
  } = createAuthorityAndAncestrySelectors(projectPath, actor);
  const readOriginalProducerInTx = createOriginalProducerSelector(projectPath, actor);
  const { readOneShotOriginInTx, readReadContextOriginInTx } = createOneShotOriginSelectors({
    projectPath,
    actor,
    readOriginalProducerInTx,
    readOriginalAncestryInTx,
  });
  const { exactOperationBindingInTx, readReadContextOperationBindingInTx } =
    createOperationBindingSelectors({
      projectPath,
      actor,
      readOneShotOriginInTx,
      readReadContextOriginInTx,
    });
  const projectOperationUsageInTx = createOperationUsageProjection({
    projectPath,
    actor,
    exactOperationBindingInTx,
  });
  const sourceUpdate = createSourceUpdateSelectors(projectPath, actor, resolveExternalModel);
  const readOperationSourceReceiptsInTx = createOperationSourceReceiptsSelector({
    projectPath,
    actor,
    exactOperationBindingInTx,
    qualifySourceUpdateProducerInTx: sourceUpdate.qualifySourceUpdateProducerInTx,
  });

  const readDiscussionContinuationInTx = (
    context: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    target: WorkbenchChildRoundTarget,
  ): ReturnType<Parameters<typeof createWorkbenchDiscussionReadSelectors>[0]['continuation']> => {
    const prior = readWorkbenchChildRound(tx, projectPath, actor, {
      parentSessionId: target.leaderSessionId,
      sessionId: target.sessionId,
      requestId: target.requestId,
      target,
    });
    const root = exactOperationBindingInTx(context, tx, prior.budgetOrigin, 'history');
    if (!sameRunBudgetBindingBlock(root.block, prior.block))
      return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      root.conversationId,
      prior.budgetOrigin.originalRequestId,
    );
    const source = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      target.conversationId,
      target.requestId,
    );
    const controls = readTurnControls<NativeTurnControls>(
      JSON.parse(source?.binding_json ?? 'null')?.authority?.revisions?.[TURN_CONTROLS_REVISION],
      { projectPath },
    );
    return {
      ...prior,
      tools: captureToolManifest(controls?.toolManifest ?? []),
      executionBudget: {
        version: 1,
        operation: prior.budgetOrigin,
        block: root.block,
        bindingHash: nativeSourceHash(JSON.parse(binding?.binding_json ?? 'null')),
        lineage: root.lineage,
      },
    };
  };

  return {
    parseNativeParents,
    readDiscussionContinuationInTx,
    readNativeAuthorityChainInTx,
    readNativeParentsInTx,
    assertFrozenNativeParents,
    readOneShotOriginInTx,
    readReadContextOriginInTx,
    exactOperationBindingInTx,
    readReadContextOperationBindingInTx,
    projectOperationUsageInTx,
    readOperationSourceReceiptsInTx,
    ...sourceUpdate,
  };
}

export function createDetachedOwnerReadContext(
  projectPath: string,
  actor: string,
  readers: ReturnType<typeof createNativeOwnerReadSelectors>,
): NativeOwnerReadContext {
  const current = resolveProjectWorkIdentity(projectPath);
  if (!current.ok) return sessionRefusal('native-source-update-work-unavailable');
  const ownerScope = {
    kind: 'project' as const,
    projectPath,
    workId: current.identity.workId,
    registryId: current.identity.registryId,
  };
  const discussion = createWorkbenchDiscussionReadSelectors({
    projectPath,
    continuation: (tx, target) => readers.readDiscussionContinuationInTx(context, tx, target),
  });
  const context: NativeOwnerReadContext = {
    authority: {
      adjudicateInTx: (tx, scope, scopeId, check) =>
        adjudicateNativeAuthorityInTx(tx, scope, scopeId, check, { defaultOwnerScope: ownerScope }),
    },
    classifyAmbiguous: (tx, row, block) =>
      classifyNativeOperationProjectionAmbiguousInTx(tx, row, block, new Map()),
    activeExternal: () => undefined,
    hasExternal: () => false,
    chapterContinuation: () => undefined,
    summaryContinuation: () => false,
    withChapterScope: (_ref, run) => run(),
    receiptScope: (operation) => operation,
    discussionHistory: discussion.history,
  };
  return context;
}
