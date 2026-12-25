import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import type { DomainBoundaryPolicy } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import { externalAuthorityRowMatches } from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import type { GatewayServicesOptions } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { TOOL_ERROR_ROUNDS_WAIT_REASON } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import { evaluateAdmittedTurnFacts } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/guards/admittedTurnFacts';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TOOL_VISIBILITY_REVISION,
  TURN_CONTROLS_REVISION,
  type TurnToolErrorPolicy,
} from '../types/internalHostState';
import { createAttemptRunBudgetHook, type EnsureHostBudgetHookDeps } from './attemptRunBudgetHook';

export type { EnsureHostBudgetHookDeps };

export function createEnsureHostBudgetHooks(deps: EnsureHostBudgetHookDeps) {
  const { core } = deps;
  const {
    mutable,
    projectPath,
    actor,
    externalTurns,
    enhancedPreflightConversations,
    sourceValidators,
  } = core;

  const anyTerminalRound = new Map<string, boolean>();
  const turnStopMarkers = new Map<string, readonly string[]>();
  const markerHit = new Map<string, boolean>();
  const turnRoundBudget = new Map<string, number>();
  const turnAssistantRounds = new Map<string, number>();
  const activeRunBudget = new Map<string, PiRunBudgetBindingBlock | null>();
  const toolErrorPolicies = new Map<string, TurnToolErrorPolicy>();
  const contextUsageEvents: ProjectHostState['contextUsageEvents'] = new Map();

  const attemptRunBudget = createAttemptRunBudgetHook(deps);

  const runBudgetOf = (conversationId: string): PiRunBudgetBindingBlock | undefined =>
    activeRunBudget.get(conversationId) ?? undefined;

  const policy: DomainBoundaryPolicy = (decision) => {
    const conversationId = String(decision.conversationId);
    if (decision.kind === 'admission') {
      anyTerminalRound.delete(conversationId);
      return undefined;
    }
    if (decision.kind === 'tools') {
      if (anyTerminalRound.get(conversationId) === true) {
        anyTerminalRound.delete(conversationId);
        return { action: 'end' };
      }
      if (markerHit.get(conversationId) === true) {
        markerHit.delete(conversationId);
        return { action: 'end' };
      }
      const errorPolicy = toolErrorPolicies.get(conversationId);
      if (errorPolicy !== undefined) {
        const observation = errorPolicy.observation;
        if (errorPolicy.failure !== undefined)
          return { action: 'wait', reason: errorPolicy.failure };
        if (
          errorPolicy.abort.aborted ||
          mutable.state?.activeTurns.get(conversationId) !== errorPolicy.token ||
          observation === undefined ||
          observation.scope.taskId !== Number(decision.taskId) ||
          observation.scope.assistantId !== Number(decision.assistant) ||
          observation.scope.requestId !== errorPolicy.requestId ||
          observation.scope.resultEntryIds.length !== decision.results.length ||
          observation.scope.resultEntryIds.some(
            (id, index) => id !== Number(decision.results[index]),
          )
        ) {
          return {
            action: 'wait',
            reason: 'tool-error-rounds:boundary-evidence-unsupported',
          };
        }
        if (observation.verdict.kind === 'unsupported')
          return { action: 'wait', reason: observation.verdict.reason };
        if (observation.verdict.kind === 'stop')
          return { action: 'wait', reason: TOOL_ERROR_ROUNDS_WAIT_REASON };
      }
    }
    return undefined;
  };

  // Revalidate live turn qualification inside beginModelAttempt before any provider I/O.
  const modelAdmissionGuard: NonNullable<GatewayServicesOptions['modelAdmissionGuard']> = (
    carrier,
    reader,
  ) => {
    if (
      (carrier.phase === 'generation' || carrier.phase === 'generation-poll') &&
      enhancedPreflightConversations.has(String(carrier.conversationId))
    ) {
      return { ok: false, reason: 'enhanced-preflight' };
    }
    if (externalTurns.has(carrier.conversationId)) {
      const original = mutable.state?.externalOwnerAuthority.get(carrier.conversationId);
      const current = reader?.getSync(
        'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
        'conversation',
        carrier.conversationId,
      );
      if (!original || !externalAuthorityRowMatches(original, current))
        return { ok: false, reason: 'external-owner-authority-drift' };
    }
    if (carrier.phase === 'compaction-summary') {
      const current = mutable.state?.runtime.authority.adjudicateMirror(
        'conversation',
        carrier.conversationId,
        { actor, expectedProjectPath: projectPath },
      );
      if (
        current?.ok &&
        current.binding.revisions['closure.maintenance-kind'] === 'manual-compaction'
      ) {
        const validate = sourceValidators.get(carrier.conversationId);
        if (!validate || !mutable.state?.activeTurns.has(carrier.conversationId))
          return { ok: false, reason: 'native-compaction-source-validator-unavailable' };
        try {
          if (validate() instanceof Promise)
            return {
              ok: false,
              reason: 'native-compaction-source-validator-async-unsupported',
            };
        } catch (error) {
          return {
            ok: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { ok: true };
    }
    if (carrier.phase !== 'generation' && carrier.phase !== 'generation-poll') return { ok: true };
    const hostState = mutable.state;
    if (
      !hostState?.activeTurns.has(String(carrier.conversationId)) &&
      reader?.getSync(
        "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-input-accepted' LIMIT 1",
        Number(carrier.conversationId),
      )
    ) {
      return { ok: false, reason: 'workbench-recovery-explicit-continuation-required' };
    }
    if (hostState === undefined || hostState.closed) return { ok: true };
    const conversationId = String(carrier.conversationId);
    const errorPolicy = hostState.toolErrorPolicies.get(conversationId);
    if (errorPolicy !== undefined) {
      if (
        hostState.activeTurns.get(conversationId) !== errorPolicy.token ||
        errorPolicy.abort.aborted
      )
        return { ok: false, reason: 'tool-error-rounds:owner-or-abort-unsupported' };
      if (errorPolicy.failure !== undefined) return { ok: false, reason: errorPolicy.failure };
      if (errorPolicy.preparedTask !== carrier.task)
        return { ok: false, reason: 'tool-error-rounds:required-request-evidence-missing' };
    } else {
      const current = hostState.runtime.authority.adjudicateMirror('conversation', conversationId, {
        actor,
        expectedProjectPath: projectPath,
      });
      const controlsText = current.ok
        ? current.binding.revisions?.[TURN_CONTROLS_REVISION]
        : undefined;
      if (controlsText !== undefined) {
        try {
          if ((JSON.parse(controlsText) as NativeTurnControls).toolErrorPolicy !== undefined)
            return { ok: false, reason: 'tool-error-rounds:recovery-owner-unsupported' };
        } catch {
          return { ok: false, reason: 'tool-error-rounds:recovery-controls-unsupported' };
        }
      }
    }
    const visibility = hostState.toolVisibility.get(conversationId);
    if (visibility !== undefined) {
      if (
        hostState.activeTurns.get(conversationId) !== visibility.token ||
        !hostState.admittedFacts.has(conversationId)
      ) {
        return { ok: false, reason: 'tool-refresh-owner-unsupported' };
      }
      if (visibility.abort.aborted) return { ok: false, reason: 'tool-refresh-aborted' };
      if (visibility.failure !== undefined) return { ok: false, reason: visibility.failure };
      if (visibility.preparedTask !== carrier.task)
        return { ok: false, reason: 'tool-refresh-required' };
    } else {
      const current = hostState.runtime.authority.adjudicateMirror('conversation', conversationId, {
        actor,
        expectedProjectPath: projectPath,
      });
      if (current.ok && current.binding.revisions?.[TOOL_VISIBILITY_REVISION] !== undefined) {
        return { ok: false, reason: 'tool-refresh-state-unsupported' };
      }
    }
    const facts = hostState.admittedFacts.get(conversationId);
    if (facts === undefined) return { ok: true };
    const verdict = evaluateAdmittedTurnFacts({
      conversationId,
      facts,
      authority: hostState.runtime.authority,
      actor,
      projectPath,
    });
    return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason };
  };

  return {
    anyTerminalRound,
    turnStopMarkers,
    markerHit,
    turnRoundBudget,
    turnAssistantRounds,
    activeRunBudget,
    toolErrorPolicies,
    contextUsageEvents,
    attemptRunBudget,
    runBudgetOf,
    policy,
    modelAdmissionGuard,
  };
}
