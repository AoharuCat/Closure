import { EXTERNAL_USAGE } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { PLAN_BINDING_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { externalTargetMatchesSelection } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { realKeyIdOf, resolveAssignmentProviderId } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { readExternalNativeCompletion } from '@closure/pi-runtime-host/runtime/piDurable/nativeCompletionFacts';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import {
  type GenerateFallbackEntry,
  isCliProtocol,
  type ModelRef,
  type PiNativeGenerationControls,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import { executeNativeOneShotRun } from './nativeOneShotExecute';

export function createRunNativeOneShotPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'runNativeOneShot'> {
  const { actor, projectPath } = deps.kernel;
  const { readAssistantEntryEvidence } = deps.turnEngine;
  return {
    async runNativeOneShot(initialInput) {
      const executed = await executeNativeOneShotRun(deps, initialInput);
      const { host, conversation, input, exactOriginal, requestId, events, outcome } = executed;
      const final = [...events]
        .reverse()
        .find(
          (event): event is Extract<PiNativeTurnEvent, { kind: 'assistant' }> =>
            event.kind === 'assistant',
        );
      const nativeEntryId = outcome.answerEntryId ?? final?.nativeEntryId ?? '';
      // Durable replay: no new projection event + existing answerEntryId => read stored answer.
      const replayed = final === undefined && nativeEntryId !== '';
      let content = final !== undefined ? final.text : '';
      let usage = final?.usage;
      let reasoning = final?.reasoning;
      let reasoningSignature = final?.reasoningSignature;
      let stopReason = final?.stopReason;
      if (final === undefined && nativeEntryId !== '') {
        const evidence = await readAssistantEntryEvidence(
          host,
          String(conversation.id),
          nativeEntryId,
        );
        content = evidence.text;
        usage = evidence.usage;
        reasoning = evidence.reasoning;
        reasoningSignature = evidence.reasoningSignature;
        stopReason = evidence.stopReason;
      }
      if (content === '' && nativeEntryId === '') {
        throw new Error('pi one-shot: completed without assistant projection (no entry evidence)');
      }
      // Attribution comes from this exact committed answer and physical attempt.
      // It does not change the original assignment, authority or held budget.
      const resultModelRef = await host.runtime.adapter.transactionSyncQueued((tx): ModelRef => {
        const refuse = (): never => {
          throw new Error('pi one-shot: result-model-provenance-unavailable');
        };
        const read = (table: 'entries' | 'tasks', id: number): Record<string, unknown> => {
          let record: unknown;
          try {
            record = JSON.parse(
              tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id=?`, id)
                ?.record ?? '',
            );
          } catch {
            return refuse();
          }
          if (
            !isPlainObject(record) ||
            record.id !== id ||
            String(record.conversationId) !== String(conversation.id)
          )
            return refuse();
          return record;
        };
        const answer = read('entries', Number(nativeEntryId));
        if (
          answer.kind !== 'pi.assistant' ||
          !Number.isSafeInteger(answer.byTaskId) ||
          !Array.isArray(answer.model) ||
          answer.model.length !== 1 ||
          !isPlainObject(answer.model[0]) ||
          answer.model[0].role !== 'assistant'
        )
          return refuse();
        const message = answer.model[0];
        const submissions = tx.allSync<{ record: string }>(
          "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.type')='input' AND json_extract(record,'$.answer')=? LIMIT 2",
          Number(conversation.id),
          Number(nativeEntryId),
        );
        if (submissions.length !== 1) return refuse();
        const submission: unknown = JSON.parse(submissions[0].record);
        const task = read('tasks', Number(answer.byTaskId));
        if (task.kind !== 'pi.generation') return refuse();
        qualifyNativeOriginalAnswer({
          conversationId: String(conversation.id),
          originalRequestId: requestId,
          submission,
          answer,
          task,
        });
        const frozen = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          String(conversation.id),
          requestId,
        );
        const binding: unknown = JSON.parse(frozen?.binding_json ?? 'null');
        if (
          !isPlainObject(binding) ||
          binding.requestId !== requestId ||
          String(binding.conversationId) !== String(conversation.id) ||
          !isPlainObject(binding.authority) ||
          binding.authority.actor !== actor ||
          binding.authority.projectPath !== projectPath ||
          !isPlainObject(binding.authority.revisions) ||
          !isPlainObject(binding.authority.model)
        )
          return refuse();
        const controls: unknown = JSON.parse(
          String(binding.authority.revisions[TURN_CONTROLS_REVISION] ?? 'null'),
        );
        if (!isPlainObject(controls) || controls.originRequestId !== requestId) return refuse();
        const diagnostics = Array.isArray(message.diagnostics)
          ? message.diagnostics.filter(
              (value) => isPlainObject(value) && value.type === EXTERNAL_USAGE,
            )
          : [];
        if (
          diagnostics.length > 1 ||
          (diagnostics.length === 1 &&
            (!isPlainObject(diagnostics[0]) ||
              !isPlainObject(diagnostics[0].details) ||
              typeof diagnostics[0].details.invocationAttemptId !== 'string'))
        )
          return refuse();
        const aliasId =
          diagnostics.length === 1
            ? (diagnostics[0] as { details: { invocationAttemptId: string } }).details
                .invocationAttemptId
            : undefined;
        const rows = tx.allSync<{
          attempt_id: string;
          task_id: string;
          actor: string;
          model_provider: string;
          model_id: string;
          status: string;
          outcome_json: string | null;
        }>(
          `SELECT attempt_id,task_id,actor,model_provider,model_id,status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' AND ${aliasId === undefined ? 'task_id' : 'attempt_id'}=? LIMIT 129`,
          String(conversation.id),
          aliasId ?? String(answer.byTaskId),
        );
        if (rows.length === 0 || rows.length > 128) return refuse();
        const candidates: ModelRef[] = [];
        let ordinaryOnly = true;
        for (const row of rows) {
          if (
            row.actor !== actor ||
            row.model_provider !== binding.authority.model.provider ||
            row.model_id !== binding.authority.model.modelId
          )
            return refuse();
          const facts: unknown = JSON.parse(row.outcome_json ?? 'null');
          if (isPlainObject(facts) && facts.cliInvocation !== undefined) {
            ordinaryOnly = false;
            if (
              !isPlainObject(facts.cliInvocation) ||
              facts.cliInvocation.version !== 1 ||
              facts.cliInvocation.originalRequestId !== requestId ||
              facts.cliInvocation.taskId !== row.task_id ||
              !externalTargetMatchesSelection(facts.cliInvocation.target, controls)
            )
              return refuse();
            if (facts.cliFallbackRetired !== undefined) continue;
            const target = facts.cliInvocation.target;
            if (aliasId !== undefined) {
              if (
                !['settled', 'unknown'].includes(row.status) ||
                readExternalNativeCompletion(tx, {
                  attemptId: row.attempt_id,
                  conversationId: String(conversation.id),
                  originalRequestId: requestId,
                  outcome: facts,
                })?.answerEntryId !== nativeEntryId
              )
                return refuse();
            } else if (
              row.status !== 'settled' ||
              isCliProtocol(target.protocol) ||
              typeof message.provider !== 'string' ||
              realKeyIdOf(message.provider) !== target.modelRef.keyId ||
              message.model !== target.modelRef.modelId
            )
              continue;
            candidates.push({ ...target.modelRef });
          } else if (aliasId === undefined && ['settled', 'unknown'].includes(row.status)) {
            const selected = controls.modelRef;
            if (
              !isPlainObject(selected) ||
              typeof selected.keyId !== 'string' ||
              !selected.keyId ||
              typeof selected.modelId !== 'string' ||
              row.model_id !== selected.modelId ||
              message.model !== selected.modelId
            )
              return refuse();
            // The physical carrier can report the configuration key or the exact
            // main-minted assignment alias. Reconstruct it from this original's
            // frozen controls and the exact replay-validated cap. An HTTP
            // exact-origin child inherits the original's qualified output cap
            // before executeTurn mints its assignment, even when this caller
            // omitted a cap. A standalone effective bound is not that suffix.
            const frozenGeneration = controls.generation == null ? undefined : controls.generation;
            if (frozenGeneration !== undefined && !isPlainObject(frozenGeneration)) return refuse();
            const isPlanTurn =
              typeof binding.authority.revisions[PLAN_BINDING_REVISION] === 'string';
            const assignmentOutputCap =
              exactOriginal !== undefined && exactOriginal.cliBudget === undefined
                ? exactOriginal.outputCapTokens
                : isPlanTurn
                  ? undefined
                  : input.maxOutputTokens;
            const expectedProvider = resolveAssignmentProviderId(
              selected.keyId,
              input.origin?.lane !== 'dialogue',
              controls.fallbacks as readonly GenerateFallbackEntry[],
              assignmentOutputCap,
              frozenGeneration as PiNativeGenerationControls | undefined,
            );
            if (
              row.model_provider !== expectedProvider ||
              (message.provider !== expectedProvider && message.provider !== selected.keyId)
            )
              return refuse();
            candidates.push({ keyId: selected.keyId, modelId: selected.modelId });
          }
        }
        // Ordinary HTTP retries share the task's fixed physical model. Unknown
        // accounting is retained and cannot make that unanimous model untrue.
        if (
          ordinaryOnly &&
          candidates.length > 1 &&
          candidates.every(
            (ref) => ref.keyId === candidates[0].keyId && ref.modelId === candidates[0].modelId,
          )
        )
          return candidates[0];
        if (candidates.length !== 1) return refuse();
        return candidates[0];
      });
      const finishReason = stopReason === 'length' ? ('length' as const) : undefined;
      return {
        content,
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
        ...(usage !== undefined ? { usage } : {}),
        modelRef: resultModelRef,
        nativeEntryId,
        replayed,
        ...(finishReason !== undefined ? { finishReason } : {}),
      };
    },
  };
}
