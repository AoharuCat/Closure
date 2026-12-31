import {
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  type NativeLiveToolProducer,
  parseNativeLiveToolOccurrence,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { DiscussionClaimOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { assertConfiguredRoleControls, sessionRefusal } from '../types/ownerGuards';
import type { PiNativeLiveToolOccurrence, PiNativeOperationRef } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createSessionForkAndPlans } from './sessionForkAndPlans';

export function createQuestionOperationBinding(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    discussionPlans: ReturnType<typeof createSessionForkAndPlans>['discussionPlans'];
  },
) {
  const { exactOperationBindingInTx, nativeOwnerContext, nativeOwnerReaders, projectPath } = kernel;
  const { enhancedSolverVisibility } = enhanced;
  const { discussionPlans } = deps;

  type QuestionReadBinding = Pick<
    ReturnType<typeof nativeOwnerReaders.readReadContextOperationBindingInTx>,
    'conversationId' | 'revisions' | 'lineage'
  > & {
    rootKind: NativeOperationSnapshot['rootKind'] | 'configured-child';
    liveProducer?: NativeLiveToolProducer;
    ancestorOccurrences?: readonly {
      operation: PiNativeOperationRef;
      occurrence: PiNativeLiveToolOccurrence;
    }[];
  };
  const filterLiveAncestorOccurrences = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    items:
      | readonly { operation: PiNativeOperationRef; occurrence: PiNativeLiveToolOccurrence }[]
      | undefined,
  ) => {
    if (!items?.length) return [];
    const seen = new Set<string>();
    const live: Array<{ operation: PiNativeOperationRef; occurrence: PiNativeLiveToolOccurrence }> =
      [];
    for (const item of items) {
      const key = nativeSourceHash(item.operation);
      if (seen.has(key)) continue;
      const rows = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        item.operation.sessionId,
      );
      if (rows.length !== 1) continue;
      const owner = host.activeTurns.get(rows[0].conversation_id);
      if (!owner || owner.requestId !== item.operation.originalRequestId || owner.abort.aborted)
        continue;
      seen.add(key);
      live.push(item);
    }
    return live;
  };

  const readQuestionOperationBindingInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    occurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): QuestionReadBinding => {
    if (operation.projectPath !== projectPath) return sessionRefusal('read-context-wrong-project');
    const operationKey = nativeSourceHash(operation);
    if (visited.has(operationKey) || visited.size >= 64)
      return sessionRefusal('read-context-parent-window-unsupported');
    visited.add(operationKey);
    const maps = tx.allSync<{ conversation_id: string; map_kind: string }>(
      "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      operation.sessionId,
    );
    if (maps.length !== 1) return sessionRefusal('read-context-session-unavailable');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      operation.originalRequestId,
    );
    const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('read-context-source-binding-unavailable');
    const revisions = binding.authority.revisions;
    const solver = enhancedSolverVisibility.get(maps[0].conversation_id);
    const solverDescendant = solver && revisions['origin-live-producer'] === 'configured-role';
    if (revisions[OPERATION_REVISION] !== undefined && !solverDescendant) {
      if (occurrence) {
        const original = nativeOwnerReaders.readReadContextOperationBindingInTx(
          nativeOwnerContext(host),
          tx,
          operation,
          occurrence,
        );
        const liveAncestors = filterLiveAncestorOccurrences(host, tx, original.ancestorOccurrences);
        return {
          ...original,
          rootKind: original.snapshot.rootKind,
          ...(liveAncestors.length > 0
            ? { ancestorOccurrences: liveAncestors }
            : { ancestorOccurrences: undefined }),
        };
      }
      const original = exactOperationBindingInTx(host, tx, operation, 'history');
      return { ...original, rootKind: original.snapshot.rootKind };
    }
    // A member is not another operation root. Its live producer stays in its
    // own conversation; the retained configured origin supplies reading ancestry.
    if (maps[0].map_kind !== 'child' || !occurrence)
      return sessionRefusal('read-context-child-live-occurrence-required');
    if (solverDescendant) {
      const parentSession = revisions['origin-session'],
        parentRequest = revisions['origin-original-request'];
      const parentConversation = revisions['origin-parent-conversation'];
      if (
        typeof parentSession !== 'string' ||
        typeof parentRequest !== 'string' ||
        typeof parentConversation !== 'string' ||
        enhancedSolverVisibility.get(parentConversation) !== solver
      )
        return sessionRefusal('read-context-solver-parent-unavailable');
      const parentRef = { projectPath, sessionId: parentSession, originalRequestId: parentRequest };
      const parentOccurrence = parseNativeLiveToolOccurrence(
        JSON.parse(String(revisions['origin-tool-occurrence'] ?? 'null')),
      );
      const controls = JSON.parse(String(revisions[TURN_CONTROLS_REVISION])) as NativeTurnControls;
      // The original reader proves the exact sealed parent binding/hash, actual
      // running producer, frozen controls and cancellation chain before scope inheritance.
      const own = nativeOwnerReaders.readReadContextOriginInTx(nativeOwnerContext(host), tx, {
        ...operation,
        expectedConversationId: maps[0].conversation_id,
        toolOccurrence: occurrence,
        configuredRoleWitness: true,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
      const parent = readQuestionOperationBindingInTx(
        host,
        tx,
        parentRef,
        parentOccurrence,
        visited,
      );
      const parentBudget = readRunBudgetFromBindingJson(
        tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          parentConversation,
          parentRequest,
        )?.binding_json,
      );
      if (
        parentBudget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(own.block, parentBudget.block)
      )
        return sessionRefusal('read-context-solver-domain-mismatch');
      return {
        conversationId: own.conversationId,
        rootKind: 'configured-child',
        revisions: { ...own.sourceRevisions, [TURN_CONTROLS_REVISION]: own.controlsText },
        lineage: [operation, ...parent.lineage],
        liveProducer: own.liveProducer,
        ancestorOccurrences: [
          { operation: parentRef, occurrence: parentOccurrence },
          ...(parent.ancestorOccurrences ?? []),
        ],
      };
    }
    const origin: unknown = JSON.parse(String(revisions[OPERATION_ORIGIN_REVISION] ?? 'null'));
    if (
      !isPlainObject(origin) ||
      !['operation', 'discussion'].includes(String(origin.kind)) ||
      typeof origin.role !== 'string' ||
      !isPlainObject(origin.operation) ||
      origin.operation.projectPath !== projectPath ||
      typeof origin.operation.sessionId !== 'string' ||
      typeof origin.operation.originalRequestId !== 'string' ||
      typeof revisions[OPERATION_CALL_KEY_REVISION] !== 'string' ||
      !revisions[OPERATION_CALL_KEY_REVISION]
    )
      return sessionRefusal('read-context-child-origin-unavailable');
    const parentRef = {
      projectPath,
      sessionId: origin.operation.sessionId,
      originalRequestId: origin.operation.originalRequestId,
    };
    const parents = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      parentRef.sessionId,
    );
    if (
      parents.length !== 1 ||
      revisions['origin-parent-conversation'] !== parents[0].conversation_id ||
      revisions['origin-session'] !== parentRef.sessionId
    )
      return sessionRefusal('read-context-child-parent-mismatch');
    // A supplementary input may continue after the original submission is done.
    // The actual host owner and producing occurrence determine the live parent.
    const parentLive =
      host.activeTurns.get(parents[0].conversation_id)?.requestId === parentRef.originalRequestId;
    const parentOccurrence =
      origin.toolOccurrence === undefined
        ? undefined
        : parseNativeLiveToolOccurrence(origin.toolOccurrence);
    const parent = nativeOwnerReaders.readReadContextOperationBindingInTx(
      nativeOwnerContext(host),
      tx,
      parentRef,
      parentLive ? parentOccurrence : undefined,
    );
    const controls = JSON.parse(String(revisions[TURN_CONTROLS_REVISION])) as NativeTurnControls;
    const own = nativeOwnerReaders.readReadContextOriginInTx(nativeOwnerContext(host), tx, {
      sessionId: operation.sessionId,
      originalRequestId: operation.originalRequestId,
      expectedConversationId: maps[0].conversation_id,
      toolOccurrence: occurrence,
      configuredRoleWitness: true,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      maxOutputTokens: controls.outputCapTokens,
    });
    const discussion =
      origin.kind === 'discussion'
        ? discussionPlans.history(tx, origin as unknown as DiscussionClaimOrigin)
        : undefined;
    if (
      discussion &&
      (origin.childSessionId !== operation.sessionId ||
        origin.childRequestId !== operation.originalRequestId ||
        discussion.bindingHash !==
          nativeSourceHash(
            JSON.parse(
              tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                parents[0].conversation_id,
                parentRef.originalRequestId,
              )?.binding_json ?? 'null',
            ),
          ))
    )
      return sessionRefusal('read-context-child-claim-mismatch');
    const ancestry = discussion?.executionBudget?.lineage ?? parent.lineage;
    const sourceBlock = discussion?.executionBudget?.block ?? parent.block;
    if (
      !sameRunBudgetBindingBlock(own.block, sourceBlock) ||
      nativeSourceHash(JSON.parse(String(revisions[OPERATION_LINEAGE_REVISION] ?? 'null'))) !==
        nativeSourceHash(ancestry)
    )
      return sessionRefusal('read-context-child-ancestry-mismatch');
    const selection =
      discussion?.selection ?? parseNativeConfiguredRole(parent.snapshot.roles[origin.role]);
    assertConfiguredRoleControls(selection, controls);
    // Current planning scope and the exact prior round both participate. A new
    // author choice may narrow the inherited scope, never silently widen it.
    const lineage = [operation, ...parent.lineage, ...ancestry].filter(
      (ref, index, all) =>
        all.findIndex((candidate) => nativeSourceHash(candidate) === nativeSourceHash(ref)) ===
        index,
    );
    const combinedAncestors = filterLiveAncestorOccurrences(host, tx, [
      ...(parentLive && parentOccurrence
        ? [{ operation: parentRef, occurrence: parentOccurrence }]
        : []),
      ...(parent.ancestorOccurrences ?? []),
    ]);
    return {
      conversationId: own.conversationId,
      rootKind: 'configured-child',
      revisions: { ...own.sourceRevisions, [TURN_CONTROLS_REVISION]: own.controlsText },
      lineage,
      liveProducer: own.liveProducer,
      ...(combinedAncestors.length > 0 ? { ancestorOccurrences: combinedAncestors } : {}),
    };
  };
  return {
    readQuestionOperationBindingInTx,
  };
}
