import type {
  PiAttemptRunBudgetResolution,
  PiAuthorityBinding,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  assertNativeOperationToolsSettledInTx,
  resolveActiveDerivedSummaryOccurrenceKey,
} from '../../nativeOperationTool';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import {
  assertConfiguredRoleControls,
  type ConfiguredOrigin,
  type NativeOriginalOriginInput,
} from '../types/ownerGuards';
import type { KernelCoreState } from './kernelState';

export interface EnsureHostBudgetHookDeps {
  core: KernelCoreState;
  readNativeAuthorityChainInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    requiredPermissions?: readonly string[],
  ) => readonly PiAuthorityBinding[];
  readOneShotOriginInTx: (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
  ) => { block: PiRunBudgetBindingBlock };
  parseNativeParents: (raw: unknown) => NativeTurnControls['nativeParents'];
  readNativeBranchBudgetInTx: (
    tx: BetterSqliteTransactionContext,
    point: { conversationId: string; entryId?: string },
  ) => { block?: PiRunBudgetBindingBlock; parentConversationId?: string };
}

/**
 * D5 准入缝（services.attemptRunBudget）：在 fenced 事务内按精确身份序解析
 * originating-run 域（在途冻结块 → 同 task holds → 会话有界扫描，损坏/歧义 fail-closed）。
 */
export function createAttemptRunBudgetHook(deps: EnsureHostBudgetHookDeps) {
  const {
    core,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    parseNativeParents,
    readNativeBranchBudgetInTx,
  } = deps;
  const { mutable, late, projectPath, actor } = core;

  return (
    tx: Parameters<
      NonNullable<Parameters<typeof openClosurePiDurableRuntime>[0]['attemptRunBudget']>
    >[0],
    carrier: { conversationId: string | number; task: string; phase?: string },
    budgetOptions?: { readonly allowLiveDispatchingNativeOperationTools?: boolean },
  ): PiAttemptRunBudgetResolution => {
    const hostState = mutable.state;
    if (hostState === undefined || hostState.closed) return { kind: 'none' };
    const conversationId = String(carrier.conversationId);
    let branchBudget: PiRunBudgetBindingBlock | undefined;
    try {
      const chain = readNativeAuthorityChainInTx(hostState, tx, conversationId);
      const controlsText = chain[0].revisions[TURN_CONTROLS_REVISION];
      const revisions = chain[0].revisions;
      const operationRefs: PiNativeOperationRef[] = [];
      if (revisions[OPERATION_REVISION] !== undefined) {
        const operation = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        operationRefs.push({
          projectPath: operation.projectPath,
          sessionId: operation.sessionId,
          originalRequestId: operation.originalRequestId,
        });
      }
      if (revisions[OPERATION_LINEAGE_REVISION] !== undefined)
        operationRefs.push(
          ...(JSON.parse(revisions[OPERATION_LINEAGE_REVISION]) as PiNativeOperationRef[]),
        );
      const summaryOrigin =
        revisions[OPERATION_ORIGIN_REVISION] === undefined
          ? undefined
          : (JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin);
      const ownSummary =
        summaryOrigin?.kind === 'operation' && summaryOrigin.role === 'setting-summary'
          ? resolveActiveDerivedSummaryOccurrenceKey({
              projectPath,
              operation: summaryOrigin.operation,
              toolOccurrence: summaryOrigin.toolOccurrence,
            })
          : undefined;
      const isBackgroundAutoCompaction =
        carrier.phase === 'compaction-summary' &&
        revisions['closure.maintenance-kind'] !== 'manual-compaction';
      assertNativeOperationToolsSettledInTx(
        tx,
        operationRefs,
        ownSummary,
        budgetOptions?.allowLiveDispatchingNativeOperationTools || isBackgroundAutoCompaction
          ? conversationId
          : undefined,
      );
      if (revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
        const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin;
        const original = late.readConfiguredOriginInTx(
          hostState,
          tx,
          origin,
          false,
          revisions[OPERATION_REVISION] === undefined
            ? undefined
            : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]),
        );
        const own = JSON.parse(controlsText ?? '') as NativeTurnControls;
        if (original.executionBudget) {
          const mapped =
            origin.kind === 'discussion' &&
            own.originRequestId === origin.childRequestId &&
            hostState.activeTurns.has(conversationId) &&
            tx.getSync(
              "SELECT 1 FROM closure_pi_session_map WHERE project_path=? AND map_kind='child' AND business_id=? AND conversation_id=?",
              projectPath,
              origin.childSessionId,
              conversationId,
            );
          late.assertDiscussionBudgetReadyInTx(
            hostState,
            tx,
            original.executionBudget,
            mapped ? { conversationId, taskId: carrier.task } : undefined,
          );
        }
        const operation =
          revisions[OPERATION_REVISION] === undefined
            ? undefined
            : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        assertConfiguredRoleControls(
          operation === undefined
            ? original.selection
            : {
                ...original.selection,
                permissionMode: operation.authorPermissionMode ?? original.selection.permissionMode,
              },
          own,
        );
        const active = hostState.activeRunBudget.get(conversationId);
        if (
          active !== undefined &&
          (active === null || !sameRunBudgetBindingBlock(active, original.block))
        )
          return { kind: 'refused', reason: 'native-operation-domain-mismatch' };
      }
      if (revisions[OPERATION_REVISION] !== undefined) {
        const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        if (snapshot.projectPath !== projectPath)
          return { kind: 'refused', reason: 'native-operation-project-mismatch' };
        if (snapshot.rootKind !== 'session')
          assertConfiguredRoleControls(
            {
              ...parseNativeConfiguredRole(snapshot.roles[snapshot.rootRole]),
              permissionMode:
                snapshot.authorPermissionMode ??
                parseNativeConfiguredRole(snapshot.roles[snapshot.rootRole]).permissionMode,
            },
            JSON.parse(controlsText ?? '') as NativeTurnControls,
          );
      }
      if (revisions['origin-original-request'] !== undefined) {
        const ownControls = JSON.parse(controlsText ?? '') as NativeTurnControls;
        if (!revisions['origin-session'] || !revisions['origin-parent-conversation'])
          return {
            kind: 'refused',
            reason: 'native-one-shot-original-reference-unsupported',
          };
        const liveProducer = revisions['origin-live-producer'];
        if (
          liveProducer !== undefined &&
          liveProducer !== 'configured-role' &&
          liveProducer !== 'tool-error'
        )
          return {
            kind: 'refused',
            reason: 'native-one-shot-original-live-producer-unsupported',
          };
        const original = readOneShotOriginInTx(hostState, tx, {
          sessionId: revisions['origin-session'],
          originalRequestId: revisions['origin-original-request'],
          expectedConversationId: revisions['origin-parent-conversation'],
          modelRef: ownControls.modelRef,
          ...(revisions['origin-tool-occurrence'] !== undefined
            ? {
                toolOccurrence: parseNativeLiveToolOccurrence(
                  JSON.parse(revisions['origin-tool-occurrence']),
                ),
              }
            : {}),
          ...(liveProducer === 'configured-role' ? { configuredRoleWitness: true } : {}),
          fallbacks: ownControls.fallbacks,
          thinkingLevel: originalThinkingControl(ownControls),
          generation: ownControls.generation ?? undefined,
          maxOutputTokens: ownControls.outputCapTokens,
        });
        const active = hostState.activeRunBudget.get(conversationId);
        if (
          active !== undefined &&
          (active === null || !sameRunBudgetBindingBlock(active, original.block))
        )
          return { kind: 'refused', reason: 'native-one-shot-original-domain-mismatch' };
      }
      if (controlsText !== undefined || chain.length > 1) {
        let parents: NativeTurnControls['nativeParents'];
        try {
          parents = parseNativeParents(
            (JSON.parse(controlsText ?? '') as NativeTurnControls).nativeParents,
          );
        } catch {
          return { kind: 'refused', reason: 'native-session-parent-witness-unsupported' };
        }
        for (const parent of parents) {
          const current = hostState.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            parent.conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!current.ok || current.binding.cancelGeneration !== parent.cancelGeneration) {
            return {
              kind: 'refused',
              reason: 'native-session-parent-cancel-generation-mismatch',
            };
          }
        }
      }
      if (chain.length > 1) {
        readNativeAuthorityChainInTx(hostState, tx, conversationId, chain[0].permissions);
        branchBudget = readNativeBranchBudgetInTx(tx, { conversationId }).block;
      }
    } catch (error) {
      return {
        kind: 'refused',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const inFlight = hostState.activeRunBudget.get(conversationId);
    if (inFlight !== undefined) {
      if (
        branchBudget !== undefined &&
        (inFlight === null || !sameRunBudgetBindingBlock(inFlight, branchBudget))
      ) {
        return { kind: 'refused', reason: 'native-session-budget-domain-drift' };
      }
      return inFlight === null ? { kind: 'none' } : { kind: 'budget', binding: inFlight };
    }
    const authority = hostState.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      conversationId,
      { actor, expectedProjectPath: projectPath },
    );
    if (!authority.ok) return { kind: 'refused', reason: authority.code };
    const controls = JSON.parse(
      authority.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null',
    ) as NativeTurnControls | null;
    let originRequestId = controls?.originRequestId;
    if (!originRequestId && authority.binding.role === 'image-operation') {
      const taskRow = tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
        Number(carrier.task),
        Number(conversationId),
      );
      const task = JSON.parse(taskRow?.record ?? 'null') as {
        kind?: unknown;
        input?: { operationId?: unknown; actionId?: unknown };
      } | null;
      if (
        task?.kind === 'closure.image-operation-http' &&
        typeof task.input?.operationId === 'string' &&
        typeof task.input?.actionId === 'string'
      ) {
        originRequestId = `${task.input.operationId}:${task.input.actionId}`;
      }
    }
    const row = originRequestId
      ? tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          originRequestId,
        )
      : undefined;
    const accounting = readRunBudgetFromBindingJson(row?.binding_json);
    return accounting.kind === 'block'
      ? { kind: 'budget', binding: accounting.block }
      : branchBudget === undefined
        ? { kind: 'none' }
        : { kind: 'budget', binding: branchBudget };
  };
}
