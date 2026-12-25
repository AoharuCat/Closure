import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isNeverAdmittedOperationMap } from '@closure/pi-runtime-host/runtime/piDurable/nativeEmptyOperationMap';
import { nativeEnhancedRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import {
  assertNativeEnhancedDecisionModelsCurrent,
  selectNativeDirectAssignments,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  type NativeConfiguredRole,
  type NativeOperationSnapshot,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
  resolveConfiguredRoleSelection,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import { readNativePreparationFacts } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readNativeSourceUpdateInTx } from '../../sourceUpdateActions';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { DiscussionExecutionBudget } from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import type {
  Json,
  PiNativeOperationRef,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createChapterReadonlyFallback } from './chapterReadonlyFallback';

export function createConfiguredOriginReader(
  kernel: HostKernel,
  deps: {
    readReadonlyFallbackInTx: ReturnType<typeof createChapterReadonlyFallback>;
  },
) {
  const {
    actor,
    assertFrozenNativeParents,
    exactOperationBindingInTx,
    late,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    sourceUpdateClaimInTx,
  } = kernel;
  const { readReadonlyFallbackInTx } = deps;
  const readConfiguredOriginInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    origin: ConfiguredOrigin,
    existingTool = false,
    admittedLocal?: NativeOperationSnapshot,
  ): {
    block: PiRunBudgetBindingBlock;
    conversationId: string;
    revisions: Record<string, string>;
    selection: NativeConfiguredRole;
    lineage?: readonly PiNativeOperationRef[];
    executionBudget?: DiscussionExecutionBudget;
  } => {
    if (origin.kind === 'discussion') return late.discussionPlans.qualify(tx, origin);
    if (origin.kind === 'operation') {
      if (origin.readonlyFallback) {
        const proof = origin.readonlyFallback;
        if (
          !isPlainObject(proof) ||
          proof.version !== 1 ||
          !isPlainObject(proof.failed) ||
          !isPlainObject(proof.target) ||
          !isPlainObject(proof.facts)
        )
          return sessionRefusal('native-writer-readonly-fallback-proof-corrupt');
        const current = readReadonlyFallbackInTx(
          host,
          tx,
          proof.failed,
          proof.target,
          admittedLocal,
        );
        if (
          nativeSourceHash(current.facts) !== nativeSourceHash(proof.facts) ||
          nativeSourceHash(current.parent.operation) !== nativeSourceHash(origin.operation) ||
          nativeSourceHash(current.parent.toolOccurrence) !==
            nativeSourceHash(origin.toolOccurrence) ||
          origin.role !== 'writer-draft'
        )
          return sessionRefusal('native-writer-readonly-fallback-proof-changed');
      }
      let occurrence = origin.toolOccurrence;
      if (
        occurrence !== undefined &&
        admittedLocal?.parentOperation !== undefined &&
        nativeSourceHash(admittedLocal.parentOperation) ===
          nativeSourceHash({
            operation: origin.operation,
            role: origin.role,
            toolOccurrence: origin.toolOccurrence,
          })
      ) {
        const ownMap = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          admittedLocal.sessionId,
        );
        const own =
          ownMap.length === 1
            ? tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                ownMap[0].conversation_id,
                admittedLocal.originalRequestId,
              )
            : undefined;
        const ownBinding = JSON.parse(own?.binding_json ?? '') as {
          authority?: { actor?: string; projectPath?: string; revisions?: Record<string, string> };
        };
        const ownOpText = ownBinding.authority?.revisions?.[OPERATION_REVISION];
        const ownOpMatches =
          ownOpText === JSON.stringify(admittedLocal) ||
          (typeof ownOpText === 'string' &&
            (() => {
              try {
                return (
                  canonicalJsonHash(parseNativeOperationSnapshot(ownOpText) as unknown as Json) ===
                  canonicalJsonHash(admittedLocal as unknown as Json)
                );
              } catch {
                return false;
              }
            })());
        if (
          ownBinding.authority?.actor !== actor ||
          ownBinding.authority.projectPath !== projectPath ||
          !ownOpMatches
        )
          return sessionRefusal('native-operation-member-original-unavailable');
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          origin.operation.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('native-operation-member-parent-map-unavailable');
        if (
          tx.getSync<{ status: string }>(
            'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(maps[0].conversation_id),
            origin.operation.originalRequestId,
          )?.status === 'done'
        )
          occurrence = undefined;
      }
      const root = exactOperationBindingInTx(host, tx, origin.operation, false, occurrence);
      if (root.snapshot.rootKind === 'source-update') {
        const original = readNativeSourceUpdateInTx(tx, { operation: origin.operation, actor });
        sourceUpdateClaimInTx(tx, origin.operation, original.packetHash, true);
        if (origin.role !== 'source-update-world' || origin.toolOccurrence !== undefined)
          return sessionRefusal('native-source-update-model-purpose-denied');
      }
      const resolvedRole = resolveConfiguredRoleSelection(root.snapshot.roles, origin.role);
      if (!resolvedRole) return sessionRefusal('native-operation-role-unavailable');
      if (
        !existingTool &&
        (origin.role === 'chain-mutation' || (origin.role === 'dialogue-root' && !origin.enhanced))
      )
        return sessionRefusal('native-operation-role-model-purpose-denied');
      let selection = parseNativeConfiguredRole(resolvedRole);
      if (origin.enhanced) {
        const enhancement = origin.enhanced;
        const capture = root.snapshot.enhancedGeneration;
        const goal = readNativeEnhancedGoalState(tx, enhancement.ref);
        // P0 B-01: Pre-chain R18 direct trigger runs before a goal row is created.
        // Authorize explicit phase==='direct' using the frozen snapshot's direct pool
        // when no goal row exists yet; still refuse completed/cancelled goals.
        const directAssignments = capture ? selectNativeDirectAssignments(capture.config) : [];
        const preChainDirectEligible =
          enhancement.phase === 'direct' &&
          !goal &&
          Boolean(capture) &&
          (capture!.config.r18TagDirectTrigger ||
            Boolean(capture!.config.tracks?.r18?.r18TagDirectTrigger)) &&
          Number.isSafeInteger(enhancement.directIndex) &&
          (enhancement.directIndex as number) >= 0 &&
          (enhancement.directIndex as number) < directAssignments.length;
        if (
          !capture ||
          enhancement.role !== origin.role ||
          nativeSourceHash(enhancement.ref.operation) !== nativeSourceHash(origin.operation) ||
          (!preChainDirectEligible &&
            (!goal || goal.state.completed || goal.state.stage === 'cancelled'))
        )
          return sessionRefusal('native-enhanced-selection-original-unavailable');
        const currentModels = readModelConfigFromDisk();
        assertNativeEnhancedDecisionModelsCurrent(capture, currentModels);
        selection = nativeEnhancedRole(selection, capture, enhancement, currentModels);
        if (enhancement.phase === 'tvd') {
          if (!goal?.state.solverTools)
            return sessionRefusal('native-enhanced-workspace-manifest-unavailable');
          selection = {
            ...selection,
            toolCandidates: [...(selection.toolCandidates ?? []), ...goal.state.solverTools],
          };
        }
      }
      const allowedEnablers =
        selection.enabledByTools ??
        (selection.enabledByTool !== undefined ? [selection.enabledByTool] : undefined);
      if (allowedEnablers !== undefined && root.snapshot.parentOperation === undefined) {
        const controls = readTurnControls<NativeTurnControls>(
          root.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        const hasManifestGrant = allowedEnablers.every((toolId) =>
          controls.toolManifest?.some((tool) => tool.id === toolId),
        );
        const matchesOccurrence =
          origin.toolOccurrence === undefined ||
          allowedEnablers.includes(
            origin.toolOccurrence.toolName as (typeof allowedEnablers)[number],
          );
        if (!hasManifestGrant || !matchesOccurrence)
          return sessionRefusal('native-operation-role-tool-grant-unavailable');
      }
      return { ...root, selection };
    }
    if (origin.kind === 'preparation') {
      const facts = readNativePreparationFacts(tx, {
        witness: origin.witness,
        authority: host.runtime.authority,
        actor,
        projectPath,
      });
      if (facts.block === undefined) return sessionRefusal('native-preparation-domain-unavailable');
      const mappings = tx.allSync<{ business_id: string; parent_business_id: string | null }>(
        "SELECT business_id,parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        origin.witness.conversationId,
      );
      if (mappings.length !== 1) return sessionRefusal('native-preparation-map-unsupported');
      let selection: NativeConfiguredRole;
      if (facts.revisions[OPERATION_REVISION] !== undefined) {
        const vision = parseNativeOperationSnapshot(facts.revisions[OPERATION_REVISION]).roles
          .vision;
        if (vision === undefined)
          return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
        selection = parseNativeConfiguredRole(vision);
      } else {
        if (facts.revisions[VISION_ROLE_REVISION] === undefined)
          return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
        selection = parseNativeConfiguredRole(JSON.parse(facts.revisions[VISION_ROLE_REVISION]));
      }
      if (facts.revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
        const parentOrigin = JSON.parse(
          facts.revisions[OPERATION_ORIGIN_REVISION],
        ) as ConfiguredOrigin;
        if (parentOrigin.kind !== 'operation')
          return sessionRefusal('native-preparation-nested-origin-unsupported');
        const root = readConfiguredOriginInTx(host, tx, parentOrigin);
        if (!sameRunBudgetBindingBlock(facts.block, root.block))
          return sessionRefusal('native-preparation-domain-mismatch');
      }
      let explicitParent: string | undefined;
      if (mappings[0].parent_business_id !== null) {
        const parents = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          mappings[0].parent_business_id,
        );
        if (parents.length !== 1)
          return sessionRefusal('native-preparation-parent-map-unsupported');
        explicitParent = parents[0].conversation_id;
      }
      assertFrozenNativeParents(
        host,
        tx,
        origin.witness.conversationId,
        explicitParent,
        facts.revisions[TURN_CONTROLS_REVISION],
      );
      readNativeAuthorityChainInTx(host, tx, origin.witness.conversationId, ['readonly']);
      return {
        conversationId: origin.witness.conversationId,
        block: facts.block,
        revisions: facts.revisions,
        selection,
      };
    }
    if (origin.kind !== 'vision') return sessionRefusal('native-operation-origin-unsupported');
    const mappings = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      origin.sessionId,
    );
    if (mappings.length !== 1) return sessionRefusal('native-vision-map-unsupported');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      mappings[0].conversation_id,
      origin.originalRequestId,
    );
    const original = JSON.parse(binding?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    const revisions = original.authority?.revisions;
    if (revisions === undefined) return sessionRefusal('native-vision-binding-unavailable');
    const controls = JSON.parse(revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: origin.sessionId,
      originalRequestId: origin.originalRequestId,
      toolOccurrence: origin.toolOccurrence,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      maxOutputTokens: controls.outputCapTokens,
      configuredRoleWitness: true,
    });
    // The separate role is available only when the real intake froze the dedicated vision setting.
    if (revisions[VISION_ROLE_REVISION] === undefined)
      return sessionRefusal('native-vision-model-unconfigured: 请在模型角色设置中配置识图模型');
    const selection = parseNativeConfiguredRole(JSON.parse(revisions[VISION_ROLE_REVISION]));
    return { ...witness, revisions, selection };
  };

  const discoverOperationFamilyInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    source: 'decon',
    prefix: string,
  ) => {
    if (source !== 'decon' || !/^decon:decon-[0-9a-f]{12}:$/.test(prefix))
      return sessionRefusal('native-operation-family-locator-invalid');
    const operations: PiNativeOperationRef[] = [];
    const seen = new Set<string>();
    let cursor = Number.MAX_SAFE_INTEGER,
      complete = false;
    for (let page = 0; page < 64; page++) {
      const rows = tx.allSync<{
        rowid: number;
        conversation_id: string;
        request_id: string;
        binding_json: string;
      }>(
        'SELECT rowid,conversation_id,request_id,binding_json FROM closure_pi_bindings WHERE rowid<? ORDER BY rowid DESC LIMIT 512',
        cursor,
      );
      for (const row of rows) {
        const binding = JSON.parse(row.binding_json) as unknown;
        if (
          !isPlainObject(binding) ||
          !isPlainObject(binding.authority) ||
          !isPlainObject(binding.authority.revisions)
        )
          return sessionRefusal('native-operation-family-binding-corrupt');
        const text = binding.authority.revisions[OPERATION_REVISION];
        if (text === undefined) continue;
        const snapshot = parseNativeOperationSnapshot(text);
        if (
          snapshot.parentOperation !== undefined ||
          snapshot.rootSource !== source ||
          !snapshot.rootInvocationKey.startsWith(prefix)
        )
          continue;
        const operation = {
          projectPath,
          sessionId: snapshot.sessionId,
          originalRequestId: snapshot.originalRequestId,
        };
        const original = exactOperationBindingInTx(host, tx, operation, 'history');
        if (
          row.conversation_id !== original.conversationId ||
          row.request_id !== snapshot.originalRequestId
        )
          return sessionRefusal('native-operation-family-root-identity-corrupt');
        const identity = operation.sessionId + '\0' + operation.originalRequestId;
        if (!seen.has(identity)) {
          seen.add(identity);
          operations.push(operation);
        }
      }
      if (rows.length < 512) {
        complete = true;
        break;
      }
      cursor = rows[rows.length - 1].rowid;
    }
    if (!complete) return sessionRefusal('native-operation-family-discovery-exhausted');
    const businessPrefix = `oneshot:${source}:${prefix}`;
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND substr(business_id,1,?)=? LIMIT 32769",
      projectPath,
      businessPrefix.length,
      businessPrefix,
    );
    if (maps.length > 32768)
      return sessionRefusal('native-operation-family-mapping-scan-exhausted');
    for (const mapping of maps) {
      const rows = tx.allSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
        mapping.conversation_id,
      );
      if (
        !rows.length &&
        isNeverAdmittedOperationMap(tx, {
          projectPath,
          actor,
          conversationId: mapping.conversation_id,
        })
      )
        continue;
      if (!rows.length || rows.length > 128)
        return sessionRefusal('native-operation-family-original-bindings-unavailable');
      for (const row of rows) {
        const binding = JSON.parse(row.binding_json) as {
          authority?: { revisions?: Record<string, string> };
        };
        if (
          binding.authority?.revisions?.[OPERATION_REVISION] === undefined &&
          binding.authority?.revisions?.[OPERATION_ORIGIN_REVISION] === undefined
        )
          return sessionRefusal('native-operation-family-original-unmappable');
      }
    }
    return operations;
  };
  return { readConfiguredOriginInTx, discoverOperationFamilyInTx };
}
