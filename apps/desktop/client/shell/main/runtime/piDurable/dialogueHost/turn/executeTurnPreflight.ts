import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readRunBudgetFromBindingJson, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TOOL_VISIBILITY_REVISION,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import type { ConfiguredOrigin } from '../types/ownerGuards';
import { createHash } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createTurnHelpers, ExecuteTurnInput } from './turnHelpersAndFollowUp';
import type { createExecuteTurnOriginChecks } from './executeTurnOriginChecks';

export function createExecuteTurnPreflight(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    turnAssignmentHash: ReturnType<typeof createTurnHelpers>['turnAssignmentHash'];
    runOriginChecks: ReturnType<typeof createExecuteTurnOriginChecks>;
  },
) {
  const { actor, assertFrozenNativeParents, projectPath, readNativeParentsInTx } = kernel;
  const { enhancedConversationIntakes, enhancedConversationService } = enhanced;
  const { turnAssignmentHash, runOriginChecks } = deps;

  return async function runExecuteTurnPreflight(host: ProjectHostState, input: ExecuteTurnInput) {
    const originRes = await runOriginChecks(host, input);
    if ('status' in originRes) return originRes;
    input = originRes.input;
    const {
      conversationId,
      plan,
      turnStartedAtMs,
      configuredModel,
      originalCancelGeneration,
      chapterAuthorDeadlineMs,
      qualifiedVisionRole,
      runBudgetResolution,
      turnRunBudget,
    } = originRes;
    let { originalValidatedBound } = originRes;
    // D2-I02：接纳先于一切共享态变更——busy/assignment 身份检查之前不得动
    // authority/inputRevision/executor/native configure/history（拒绝零变更）。
    if (host.activeTurns.has(conversationId)) {
      return { status: 'error' as const, error: 'conversation-busy' };
    }
    const identityKey = `${conversationId}\u0000${input.requestId}`;
    const saved = await host.runtime.adapter.get<{ binding_json: string | null }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      input.requestId,
    );
    if (saved !== undefined && input.operationBudget === undefined) {
      try {
        const frozen = JSON.parse(saved.binding_json ?? '') as {
          authority?: { revisions?: Record<string, string> };
        };
        const revisions = { ...input.sourceRevisions };
        if (frozen.authority?.revisions?.[VISION_ROLE_REVISION] !== undefined)
          revisions[VISION_ROLE_REVISION] = frozen.authority.revisions[VISION_ROLE_REVISION];
        else delete revisions[VISION_ROLE_REVISION];
        input = {
          ...input,
          sourceRevisions:
            Object.keys(revisions).length || input.sourceRevisions !== undefined
              ? revisions
              : undefined,
        };
      } catch {
        return { status: 'error' as const, error: 'native-turn-binding-corrupt' };
      }
    }
    if (input.sourceRevisions?.[OPERATION_REVISION]) {
      const originalOperation = parseNativeOperationSnapshot(
        input.sourceRevisions[OPERATION_REVISION],
      );
      if (
        originalOperation.enhancedGeneration &&
        input.sourceRevisions['closure.enhanced-original-input'] === undefined
      ) {
        // These bytes come from the actual native intake, before any provider work.
        input = {
          ...input,
          sourceRevisions: {
            ...input.sourceRevisions,
            'closure.enhanced-original-input': JSON.stringify({
              systemPrompt: input.systemPrompt ?? '',
              content: input.content,
              history: input.history ?? [],
            }),
          },
        };
      }
      const originText = input.sourceRevisions?.[OPERATION_ORIGIN_REVISION];
      const origin =
        originText === undefined ? undefined : (JSON.parse(originText) as ConfiguredOrigin);
      if (origin?.kind === 'operation' && origin.enhanced) {
        const goal = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, origin.enhanced!.ref)?.state,
        );
        if (goal && (goal.family === 'chat' || goal.family === 'research')) {
          await enhancedConversationService(host);
          enhancedConversationIntakes.set(conversationId, {
            ref: origin.enhanced.ref,
            operation: {
              projectPath,
              sessionId: originalOperation.sessionId,
              originalRequestId: originalOperation.originalRequestId,
            },
            streamDeltas: origin.enhanced?.phase === 'direct',
          });
        }
      }
    }
    let assignmentHash = turnAssignmentHash({ ...input, runBudget: turnRunBudget });
    if (
      saved !== undefined &&
      (input.exactOneShotOrigin !== undefined || input.operationBudget !== undefined)
    ) {
      const ownBudget = readRunBudgetFromBindingJson(saved.binding_json);
      if (
        ownBudget.kind !== 'block' ||
        turnRunBudget === undefined ||
        !sameRunBudgetBindingBlock(ownBudget.block, turnRunBudget)
      ) {
        return { status: 'error' as const, error: 'native-one-shot-original-own-budget-mismatch' };
      }
    }
    let frozenAuthority: Record<string, unknown> | undefined;
    let nativeParentGenerations: NativeTurnControls['nativeParents'] | undefined;
    if (saved !== undefined) {
      let stamp: unknown;
      try {
        const binding = JSON.parse(saved.binding_json ?? '') as {
          authority?: Record<string, unknown> & { revisions?: Record<string, unknown> };
        } | null;
        frozenAuthority = binding?.authority;
        stamp = binding?.authority?.revisions?.['closure.assignment'];
        if (input.operationBudget !== undefined) {
          const text = binding?.authority?.revisions?.[TURN_CONTROLS_REVISION];
          const controls = JSON.parse(typeof text === 'string' ? text : '') as NativeTurnControls;
          originalValidatedBound = controls.validatedBound;
        }
      } catch {
        /* The original identity cannot be proved from damaged bytes. */
      }
      if (stamp !== assignmentHash) {
        // Old immutable assignments included numeric accounting. Qualify their
        // original serialization without rewriting it or replaying a claim.
        const legacy = turnAssignmentHash({ ...input, runBudget: turnRunBudget }, true);
        if (stamp !== legacy)
          return {
            status: 'error' as const,
            error:
              'turn-assignment-conflict: original frozen assignment missing, damaged or different',
          };
        assignmentHash = legacy;
      }
      try {
        const revisions = frozenAuthority?.revisions as Record<string, unknown> | undefined;
        nativeParentGenerations = await host.runtime.adapter.transactionSyncQueued((tx) =>
          assertFrozenNativeParents(
            host,
            tx,
            conversationId,
            input.parentConversationId,
            revisions?.[TURN_CONTROLS_REVISION],
          ),
        );
      } catch (error) {
        return {
          status: 'error' as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const assignmentRevisions: Record<string, string> = {
      ...input.sourceRevisions,
      'closure.assignment': assignmentHash,
    };
    if (input.resolveTools !== undefined) {
      assignmentRevisions[TOOL_VISIBILITY_REVISION] = JSON.stringify({
        version: 1,
        requestId: input.requestId,
        manifestHash: createHash('sha256')
          .update(JSON.stringify(input.toolCandidates))
          .digest('hex'),
      });
    }
    const knownIdentity = host.turnIdentity.get(identityKey);
    if (knownIdentity !== undefined && knownIdentity !== assignmentHash) {
      return {
        status: 'error' as const,
        error: `turn-assignment-conflict: requestId ${input.requestId} already admitted with a different assignment on this conversation`,
      };
    }
    if (saved !== undefined) {
      const original = await host.runtime.storage.submissionByRequest(
        input.conversation.id,
        input.requestId,
        host.context,
      );
      if (original?.status === 'done') {
        // Reusing an answer is still run admission. Preserve the frozen binding and
        // current authority rows; an older answer must not revive revoked work.
        const current = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
          actor,
          expectedProjectPath: projectPath,
          ...(input.sourceRevisions !== undefined
            ? { expectedRevisions: input.sourceRevisions }
            : {}),
        });
        if (!current.ok) return { status: 'error' as const, error: `turn-${current.code}` };
        if (
          frozenAuthority?.actor !== actor ||
          frozenAuthority.projectPath !== projectPath ||
          typeof frozenAuthority.cancelGeneration !== 'number' ||
          !Number.isSafeInteger(frozenAuthority.cancelGeneration) ||
          frozenAuthority.cancelGeneration < 0 ||
          !Number.isSafeInteger(current.binding.cancelGeneration) ||
          current.binding.cancelGeneration < 0
        ) {
          return {
            status: 'error' as const,
            error: 'turn-authority-unsupported: original or current authority witness invalid',
          };
        }
        if (frozenAuthority.cancelGeneration !== current.binding.cancelGeneration)
          return { status: 'error' as const, error: 'turn-cancel-generation-mismatch' };
        for (const [key, revision] of Object.entries(input.sourceRevisions ?? {})) {
          if (current.binding.revisions?.[key] !== revision)
            return {
              status: 'error' as const,
              error: 'turn-revision-mismatch: current source witness missing or different',
            };
        }
        if (input.parentConversationId !== undefined) {
          const parent = host.runtime.authority.adjudicateMirror(
            'conversation',
            input.parentConversationId,
            {
              actor,
              expectedProjectPath: projectPath,
            },
          );
          if (!parent.ok) return { status: 'error' as const, error: `turn-parent-${parent.code}` };
        }
        return { status: 'completed' as const, answerEntryId: String(original.answer) };
      }
    }
    // 缺陷 C（leaf D5-Budget-B S8）：跨进程重开 + 同 requestId 同全载荷重投 + plan
    // store 值漂移——进程内 turnIdentity 表已随进程消亡，且上游 admitSubmission
    // replay dedup 先于 gate decideBoundary 返回 existing.id（预算块不在 submission
    // 载荷内）→ 此前干净放行。此处身份表缺席时以 durable 冻结块 canonical 比对补
    // 上该窗口：漂移 → typed 零写拒绝（§5d.1），同块重放照常走 replay 返回原结果。
    if (
      knownIdentity === undefined &&
      turnRunBudget !== undefined &&
      runBudgetResolution.ownDurable !== undefined &&
      !sameRunBudgetBindingBlock(turnRunBudget, runBudgetResolution.ownDurable)
    ) {
      return {
        status: 'error' as const,
        error: `run-budget-reseed-conflict: request ${input.requestId} on conversation ${conversationId} frozen budget ${runBudgetResolution.ownDurable.budgetRef} ceiling ${runBudgetResolution.ownDurable.ceilingTokens} cannot be reseeded to ${turnRunBudget.budgetRef} ceiling ${turnRunBudget.ceilingTokens}`,
      };
    }
    return {
      kind: 'ready' as const,
      input,
      conversationId,
      plan,
      turnStartedAtMs,
      configuredModel,
      originalCancelGeneration,
      originalValidatedBound,
      chapterAuthorDeadlineMs,
      qualifiedVisionRole,
      turnRunBudget,
      identityKey,
      saved,
      assignmentHash,
      frozenAuthority,
      nativeParentGenerations,
      assignmentRevisions,
    };
  };
}

export type TurnPreflightReady = Extract<
  Awaited<ReturnType<ReturnType<typeof createExecuteTurnPreflight>>>,
  { kind: 'ready' }
>;
