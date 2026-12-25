import { type GatewayModelHardLimits, resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readRunBudgetFromBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { permitsNativeMode, sessionRefusal } from '../types/ownerGuards';
import {
  cliObservedBudgetSchema,
  type GenerateFallbackEntry,
  type ModelRef,
  type PiAuthorityBinding,
  type PiNativeGenerationControls,
  type PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { Conversation } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export function createFollowUpReferenceResolver(kernel: HostKernel) {
  const { actor, assertFrozenNativeParents, projectPath } = kernel;
  const resolveFollowUpReference = async (
    host: ProjectHostState,
    input: {
      conversation: Conversation;
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      requestId: string;
      followUpOfRequestId: string;
      runPlan?: { readonly planId: string };
      permissionMode: string;
      role: string | undefined;
      media: readonly string[] | undefined;
      fallbacks: readonly GenerateFallbackEntry[] | undefined;
      maxOutputTokens?: number;
      maxRounds: number | undefined;
      generation?: PiNativeGenerationControls;
      sourceRevisions: Record<string, string> | undefined;
    },
  ): Promise<{
    block: PiRunBudgetBindingBlock;
    cancelGeneration: number;
    sourceRevisions: Record<string, string>;
    outputCapTokens?: number;
    maxRounds: number;
    validatedBound?: GatewayModelHardLimits;
    cliBudget?: import('@closure/shared-contracts').CliObservedBudget;
  }> => {
    if (
      !input.followUpOfRequestId ||
      input.followUpOfRequestId === input.requestId ||
      input.runPlan !== undefined
    ) {
      return sessionRefusal('native-follow-up-reference-invalid');
    }
    const conversationId = String(input.conversation.id);
    const original = await host.runtime.storage.submissionByRequest(
      input.conversation.id,
      input.followUpOfRequestId,
      host.context,
    );
    if (original?.type !== 'input' || original.status !== 'done')
      return sessionRefusal('native-follow-up-original-unavailable');
    const answer = await host.runtime.storage.entry(original.answer, host.context);
    if (answer === undefined || String(answer.entry.conversationId) !== conversationId) {
      return sessionRefusal('native-follow-up-original-answer-unavailable');
    }
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ binding_json: string | null }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
        conversationId,
        input.followUpOfRequestId,
      );
      let frozen: Partial<PiAuthorityBinding> | undefined;
      try {
        frozen = (
          JSON.parse(row?.binding_json ?? '') as { authority?: Partial<PiAuthorityBinding> }
        )?.authority;
      } catch {
        return sessionRefusal('native-follow-up-original-binding-corrupt');
      }
      const read = readRunBudgetFromBindingJson(row?.binding_json);
      if (read.kind === 'corrupt')
        return sessionRefusal('native-follow-up-original-budget-corrupt');
      if (read.kind !== 'block')
        return sessionRefusal('native-follow-up-original-budget-unsupported');
      if (
        frozen === undefined ||
        frozen.actor !== actor ||
        frozen.projectPath !== projectPath ||
        typeof frozen.cancelGeneration !== 'number' ||
        !Number.isSafeInteger(frozen.cancelGeneration) ||
        frozen.cancelGeneration < 0 ||
        typeof frozen.inputRevision !== 'number' ||
        !Number.isSafeInteger(frozen.inputRevision) ||
        frozen.inputRevision < 1 ||
        !Array.isArray(frozen.permissions) ||
        !frozen.permissions.every((permission) => typeof permission === 'string') ||
        frozen.revisions === undefined ||
        typeof frozen.revisions !== 'object' ||
        frozen.revisions === null ||
        typeof frozen.model?.provider !== 'string' ||
        typeof frozen.model.modelId !== 'string'
      ) {
        return sessionRefusal('native-follow-up-original-authority-unsupported');
      }
      const provider = resolveAssignmentProviderId(
        input.modelRef.keyId,
        input.lane === 'background',
        input.fallbacks,
        input.maxOutputTokens,
        input.generation,
      );
      if (
        provider !== frozen.model.provider ||
        input.modelRef.modelId !== frozen.model.modelId ||
        input.role !== frozen.role
      ) {
        return sessionRefusal('native-follow-up-original-assignment-mismatch');
      }
      let controls: NativeTurnControls;
      try {
        controls = JSON.parse(frozen.revisions[TURN_CONTROLS_REVISION]);
      } catch {
        return sessionRefusal('native-follow-up-original-controls-unsupported');
      }
      const cliPolicy = cliObservedBudgetSchema.safeParse(controls?.cliBudget);
      if (controls?.cliBudget !== undefined && !cliPolicy.success)
        return sessionRefusal('native-follow-up-original-cli-budget-invalid');
      if (
        controls === null ||
        typeof controls !== 'object' ||
        controls.version !== 1 ||
        controls.originRequestId !== input.followUpOfRequestId ||
        controls.budgetRef !== read.block.budgetRef ||
        controls.modelRef?.keyId !== input.modelRef.keyId ||
        controls.modelRef.modelId !== input.modelRef.modelId ||
        JSON.stringify(controls.fallbacks) !== JSON.stringify(input.fallbacks ?? [])
      ) {
        return sessionRefusal('native-follow-up-original-controls-mismatch');
      }
      assertFrozenNativeParents(
        host,
        tx,
        conversationId,
        undefined,
        frozen.revisions[TURN_CONTROLS_REVISION],
      );
      const maxRounds = input.maxRounds ?? 1;
      if (answer.entry.byTaskId === undefined)
        return sessionRefusal('native-follow-up-original-attempt-unavailable');
      let costTaskId = String(answer.entry.byTaskId);
      if (cliPolicy.success) {
        const message = answer.entry.model?.find((message) => message.role === 'assistant');
        const diagnostics =
          message?.role === 'assistant'
            ? message.diagnostics?.filter((entry) => entry.type === 'closure.external-usage')
            : undefined;
        const id =
          diagnostics?.length === 1 ? diagnostics[0].details?.invocationAttemptId : undefined;
        const attempt =
          typeof id === 'string'
            ? tx.getSync<{ task_id: string; conversation_id: string; outcome_json: string }>(
                'SELECT task_id, conversation_id, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
                id,
              )
            : undefined;
        const invocation = attempt && JSON.parse(attempt.outcome_json).cliInvocation;
        if (
          !attempt ||
          attempt.conversation_id !== conversationId ||
          invocation?.version !== 1 ||
          invocation.originalRequestId !== input.followUpOfRequestId ||
          invocation.taskId !== attempt.task_id
        )
          return sessionRefusal('native-follow-up-original-cli-alias-invalid');
        costTaskId = attempt.task_id;
      }
      const attempts = tx.allSync<{ status: string }>(
        "SELECT status FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!='denied'",
        conversationId,
        costTaskId,
      );
      if (!attempts.length || attempts.some((row) => !['settled', 'aborted'].includes(row.status)))
        return sessionRefusal('native-follow-up-original-attempt-unsettled');
      if (!permitsNativeMode(frozen.permissions, input.permissionMode)) {
        return sessionRefusal('native-follow-up-original-policy-denied');
      }
      const current = host.runtime.authority.adjudicateInTx(tx, 'conversation', conversationId, {
        actor,
        expectedProjectPath: projectPath,
        ...(input.role === undefined ? {} : { expectedRole: input.role }),
        ...(input.media === undefined ? {} : { requestedMedia: input.media }),
      });
      if (!current.ok) return sessionRefusal(`native-follow-up-${current.code}`);
      if (!permitsNativeMode(current.binding.permissions, input.permissionMode))
        return sessionRefusal('native-follow-up-current-policy-denied');
      if (current.binding.cancelGeneration !== frozen.cancelGeneration)
        return sessionRefusal('native-follow-up-original-cancel-generation-mismatch');
      const withoutOutputCap = (id: unknown): unknown =>
        typeof id === 'string' ? id.replace(/::cap[0-9a-f]{8}(?=::|$)/g, '') : id;
      if (
        current.binding.role !== frozen.role ||
        current.binding.model?.modelId !== frozen.model.modelId ||
        withoutOutputCap(current.binding.model?.provider) !==
          withoutOutputCap(frozen.model.provider)
      ) {
        return sessionRefusal('native-follow-up-current-assignment-mismatch');
      }
      let currentOrigin: unknown;
      try {
        currentOrigin = (
          JSON.parse(current.binding.revisions[TURN_CONTROLS_REVISION]) as {
            originRequestId?: unknown;
          }
        ).originRequestId;
      } catch {
        return sessionRefusal('native-follow-up-current-controls-unsupported');
      }
      if (currentOrigin !== controls.originRequestId)
        return sessionRefusal('native-follow-up-original-stale');
      const sourceRevisions: Record<string, string> = {};
      for (const [key, revision] of Object.entries(frozen.revisions)) {
        if (key === 'closure.assignment' || key === TURN_CONTROLS_REVISION) continue;
        if (typeof revision !== 'string' || current.binding.revisions[key] !== revision)
          return sessionRefusal('native-follow-up-original-revision-mismatch');
        sourceRevisions[key] = revision;
      }
      for (const [key, revision] of Object.entries(input.sourceRevisions ?? {})) {
        if (sourceRevisions[key] !== revision)
          return sessionRefusal('native-follow-up-original-revision-mismatch');
      }
      const originalMedia = frozen.media?.allowed;
      if (
        input.media !== undefined &&
        input.media.length > 0 &&
        (!Array.isArray(originalMedia) ||
          input.media.some(
            (media) => !originalMedia.includes('*') && !originalMedia.includes(media),
          ))
      ) {
        return sessionRefusal('native-follow-up-original-media-denied');
      }
      return {
        block: read.block,
        cancelGeneration: frozen.cancelGeneration,
        sourceRevisions,
        outputCapTokens: controls.outputCapTokens,
        maxRounds,
        ...(cliPolicy.success
          ? { cliBudget: cliPolicy.data }
          : { validatedBound: controls.validatedBound }),
      };
    });
  };
  return resolveFollowUpReference;
}
