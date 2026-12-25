import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { PLAN_MAX_OUTPUT } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { type GatewayModelHardLimits, resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { MODEL_RETRY_REVISION, readNativeModelRetryCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import {
  type NativeConfiguredRole,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { assertSourceUpdateFamilyRetiredInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import {
  isCliProtocol,
  type Json,
  type PiNativeOperationOneShotInput,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';

export function createConfiguredRoleAndRetry(kernel: HostKernel, state: SupportState) {
  const { actor, exactOperationBindingInTx, options, projectPath } = kernel;
  const { retiredModelRetryCaptures } = state;
  const configuredRoleCap = (
    host: ProjectHostState,
    selection: NativeConfiguredRole,
    requested?: number,
    apiDefault?: number,
  ): number | undefined => {
    const plan = host.gateway.chatgptPlan(selection.modelRef);
    if (plan) {
      const explicit = requested ?? selection.maxOutputTokens;
      if (
        explicit !== undefined &&
        (!Number.isSafeInteger(explicit) ||
          plan.hardLimits === undefined ||
          explicit < PLAN_MAX_OUTPUT)
      )
        return sessionRefusal('chatgpt-plan-request-output-cap-unsupported');
      return plan.hardLimits?.maxOutputTokens;
    }
    const resolved = (options.resolveExternalModel ?? resolveModel)(selection.modelRef);
    if (apiDefault !== undefined && (!Number.isSafeInteger(apiDefault) || apiDefault < 1))
      return sessionRefusal('native-operation-output-cap-exceeded');
    if (isCliProtocol(resolved.protocol)) {
      const cap = requested ?? selection.maxOutputTokens;
      if (
        cap !== undefined &&
        (!Number.isSafeInteger(cap) ||
          cap < 1 ||
          (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens))
      )
        return sessionRefusal('native-operation-output-cap-exceeded');
      return cap;
    }
    const providerId = resolveAssignmentProviderId(
      selection.modelRef.keyId,
      true,
      selection.fallbacks,
      undefined,
      selection.generation,
    );
    host.gateway.ensureModel({ ...selection.modelRef, background: true, providerId });
    const bound = (
      host.gateway.models.getModel(providerId, selection.modelRef.modelId) as
        | { closureHardLimits?: GatewayModelHardLimits }
        | undefined
    )?.closureHardLimits;
    if (bound === undefined)
      return (
        requested ?? apiDefault ?? selection.maxOutputTokens ?? selection.apiDefaultMaxOutputTokens
      );
    const cap =
      requested ??
      apiDefault ??
      selection.maxOutputTokens ??
      selection.apiDefaultMaxOutputTokens ??
      bound.maxOutputTokens;
    if (
      !Number.isSafeInteger(cap) ||
      cap < 1 ||
      cap > bound.maxOutputTokens ||
      (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens)
    )
      return sessionRefusal('native-operation-output-cap-exceeded');
    return cap;
  };
  const resolveExplicitModelRetryInTx = (
    tx: BetterSqliteTransactionContext,
    root: ReturnType<typeof exactOperationBindingInTx>,
    input: PiNativeOperationOneShotInput,
  ): { attempt: number; revision?: string } => {
    if (input.modelRetryCapture === undefined) return { attempt: input.attempt };
    const captured = readNativeModelRetryCapture(input.modelRetryCapture, {
      projectPath,
      source: input.source,
      rootInvocationKey: root.snapshot.rootInvocationKey,
      role: input.role,
      callKey: input.invocationKey,
    });
    if (captured === undefined) return { attempt: input.attempt };
    if (retiredModelRetryCaptures.has(input.modelRetryCapture))
      return sessionRefusal('native-model-retry-intent-retired');
    if (![1, 2].includes(input.attempt))
      return sessionRefusal('native-model-retry-relative-attempt-unsupported');
    const businessId = `oneshot:${input.source}:${input.invocationKey}`;
    const prefix = businessId + ':author-attempt:';
    const mappings = tx.allSync<{ conversation_id: string; business_id: string }>(
      "SELECT conversation_id,business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND (business_id=? OR substr(business_id,1,?)=?) LIMIT 129",
      projectPath,
      businessId,
      prefix.length,
      prefix,
    );
    if (mappings.length > 128) return sessionRefusal('native-model-retry-window-exhausted');
    const rows: Array<{
      request_id: string;
      binding_json: string;
      conversationId: string;
      businessId: string;
    }> = [];
    for (const mapping of mappings) {
      if (
        mapping.business_id !== businessId &&
        !/^[2-9][0-9]*$|^1[0-9]+$/.test(mapping.business_id.slice(prefix.length))
      )
        return sessionRefusal('native-model-retry-map-unqualified');
      if (
        tx.getSync(
          'SELECT 1 FROM closure_pi_occurrences WHERE session_id IN (?,?) LIMIT 1',
          mapping.business_id,
          mapping.conversation_id,
        ) ||
        tx.getSync(
          "SELECT 1 FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')!='pi.generation' LIMIT 1",
          Number(mapping.conversation_id),
        )
      )
        return sessionRefusal('native-model-retry-effect-or-window-unqualified');
      const own = tx.allSync<{ request_id: string; binding_json: string }>(
        'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
        mapping.conversation_id,
      );
      rows.push(
        ...own.map((row) => ({
          ...row,
          conversationId: mapping.conversation_id,
          businessId: mapping.business_id,
        })),
      );
    }
    if (!rows.length) return { attempt: input.attempt };
    if (rows.length > 128) return sessionRefusal('native-model-retry-window-exhausted');
    const providers = new Set<string>();
    let maximum = 0;
    const bases = new Set<number>();
    const selection = parseNativeConfiguredRole(root.snapshot.roles[input.role]);
    for (const row of rows) {
      const binding = JSON.parse(row.binding_json) as Record<string, unknown>;
      if (
        !isPlainObject(binding.authority) ||
        !isPlainObject(binding.authority.revisions) ||
        !isPlainObject(binding.authority.model) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== projectPath
      )
        return sessionRefusal('native-model-retry-binding-unqualified');
      const refs = binding.authority.revisions;
      const snapshot = parseNativeOperationSnapshot(refs[OPERATION_REVISION]);
      const budget = readRunBudgetFromBindingJson(row.binding_json);
      const controls = readTurnControls<NativeTurnControls>(refs[TURN_CONTROLS_REVISION], {
        projectPath,
      });
      if (
        snapshot.rootSource !== input.source ||
        (snapshot.rootInvocationKey !== input.invocationKey &&
          snapshot.rootInvocationKey !==
            `${input.invocationKey}:author-attempt:${snapshot.rootAttempt}`) ||
        snapshot.rootRole !== input.role ||
        snapshot.originalRequestId !== row.request_id ||
        row.request_id !== `${row.businessId}#${snapshot.rootAttempt}` ||
        budget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(budget.block, root.block) ||
        !isPlainObject(controls) ||
        !Array.isArray(controls.toolManifest) ||
        controls.toolManifest.length !== 0 ||
        canonicalJsonHash(controls.modelRef as Json) !==
          canonicalJsonHash(selection.modelRef as unknown as Json) ||
        canonicalJsonHash(snapshot.parentOperation?.operation as unknown as Json) !==
          canonicalJsonHash(input.operation as unknown as Json)
      )
        return sessionRefusal('native-model-retry-source-unqualified');
      providers.add(String(binding.authority.model.provider));
      maximum = Math.max(maximum, snapshot.rootAttempt);
      const submissions = tx.allSync<{ record: string }>(
        "SELECT record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' AND json_extract(record,'$.requestId')=? LIMIT 2",
        Number(row.conversationId),
        row.request_id,
      );
      if (submissions.length !== 1) return sessionRefusal('native-model-retry-input-not-retired');
      const submission = JSON.parse(submissions[0].record);
      const user =
        typeof submission.entry === 'number'
          ? JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM entries WHERE id=?',
                submission.entry,
              )?.record ?? 'null',
            )
          : undefined;
      if (
        !isPlainObject(submission) ||
        !['unanswered', 'done'].includes(submission.status as string) ||
        submission.requestId !== row.request_id ||
        String(submission.conversationId) !== row.conversationId ||
        !isPlainObject(user) ||
        user.kind !== 'pi.user' ||
        String(user.conversationId) !== row.conversationId ||
        user.id !== submission.entry
      )
        return sessionRefusal('native-model-retry-input-not-retired');
      if (refs[MODEL_RETRY_REVISION] !== undefined) {
        const action = JSON.parse(String(refs[MODEL_RETRY_REVISION]));
        if (
          !isPlainObject(action) ||
          action.version !== 1 ||
          action.logicalInvocationKey !== input.invocationKey ||
          typeof action.actionId !== 'string' ||
          !Number.isSafeInteger(action.baseAttempt) ||
          (action.baseAttempt as number) < 1 ||
          ![1, 2].includes(action.relativeAttempt as number) ||
          snapshot.rootAttempt !==
            (action.baseAttempt as number) + (action.relativeAttempt as number) - 1
        )
          return sessionRefusal('native-model-retry-action-corrupt');
        if (action.actionId === captured.actionId) bases.add(action.baseAttempt as number);
      }
    }
    const attempts = mappings.flatMap((mapping) =>
      tx.allSync<{
        actor: string;
        phase: string;
        conversation_id: string;
        task_id: string;
        model_provider: string;
        model_id: string;
        status: string;
      }>(
        "SELECT actor,phase,conversation_id,task_id,model_provider,model_id,status FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 129",
        mapping.conversation_id,
      ),
    );
    if (attempts.length > 128) return sessionRefusal('native-model-retry-attempt-window-exhausted');
    for (const attempt of attempts) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          Number(attempt.task_id),
        )?.record ?? 'null',
      );
      if (
        attempt.actor !== actor ||
        attempt.phase !== 'generation' ||
        !providers.has(attempt.model_provider) ||
        attempt.model_id !== selection.modelRef.modelId ||
        !['settled', 'unknown', 'aborted'].includes(attempt.status) ||
        !isPlainObject(task) ||
        task.id !== Number(attempt.task_id) ||
        task.kind !== 'pi.generation' ||
        String(task.conversationId) !== attempt.conversation_id ||
        !isPlainObject(task.state) ||
        task.state.status !== 'terminal'
      )
        return sessionRefusal('native-model-retry-attempt-not-retired');
    }
    if (bases.size > 1 || (input.attempt === 2 && !bases.size))
      return sessionRefusal('native-model-retry-action-unprovable');
    if (input.source === 'source-update')
      assertSourceUpdateFamilyRetiredInTx(tx, input.operation, actor);
    const base = bases.size ? [...bases][0] : maximum + 1;
    const attempt = base + input.attempt - 1;
    if (!Number.isSafeInteger(attempt))
      return sessionRefusal('native-model-retry-ordinal-unsupported');
    return {
      attempt,
      revision: JSON.stringify({
        version: 1,
        actionId: captured.actionId,
        baseAttempt: base,
        relativeAttempt: input.attempt,
        logicalInvocationKey: input.invocationKey,
      }),
    };
  };
  return { configuredRoleCap, resolveExplicitModelRetryInTx };
}
