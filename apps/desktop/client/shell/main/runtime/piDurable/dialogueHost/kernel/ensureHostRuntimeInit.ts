import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { ConversationId } from '@earendil-works/pi-durable';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { loadProject } from '../../../../sync';
import { createAgyCompactionSettings as agySettings } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSessionPolicy';
import { DEFAULT_HOST_MAX_VIEW_TOKENS } from '@closure/pi-runtime-host/runtime/lcm';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import {
  isClosurePiRuntimeAdapterClosed,
  openClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import {
  createGatewayModels,
  realKeyIdOf,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createNativeAuthorActionWriter } from '../../nativeAuthorActionWrite';
import { projectNativeEnhancedCompaction } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedContext';
import { assertNativeModelBillingCurrent } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedModelBilling';
import {
  type NativeModelBudgetFacts,
  prepareNativeModelBudget,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeModelBudget';
import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { assertWorkbenchInheritedEffect } from '../../workbenchInheritance';
import { type ProjectHostState, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { nativeId } from '../types/ownerGuards';
import {
  createEnsureHostBudgetHooks,
  type EnsureHostBudgetHookDeps,
} from './ensureHostBudgetHooks';
import { wireOpenedKernelRuntime } from './kernelRuntimePostOpen';

export function createEnsureHost(deps: EnsureHostBudgetHookDeps) {
  const { core } = deps;
  const {
    options,
    mutable,
    late,
    projectPath,
    actor,
    ownerId,
    work,
    log,
    now,
    context,
    codeModeOptions,
    externalTurns,
  } = core;

  return async (): Promise<ProjectHostState> => {
    if (mutable.restoreOwner) throw new Error('native-project-restore-sealed');
    if (
      mutable.closing ||
      mutable.runtimeFailed ||
      mutable.state?.closed ||
      (mutable.state !== undefined && isClosurePiRuntimeAdapterClosed(mutable.state.runtime))
    )
      throw new Error('native-project-host-closed');
    assertNotShowcaseSandboxWrite({ projectDir: projectPath });
    if (mutable.state !== undefined) return mutable.state;
    if (mutable.opening === undefined) {
      mutable.opening = (async () => {
        assertNotShowcaseSandboxWrite({ projectDir: projectPath });
        const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
        await mkdir(dirname(dbPath), { recursive: true });
        const gateway = options.gateway ?? createGatewayModels({ log });
        const hooks = createEnsureHostBudgetHooks(deps);
        assertNotShowcaseSandboxWrite({ projectDir: projectPath });
        const runtime = await openClosurePiDurableRuntime({
          dbPath,
          openMode: 'create',
          ownerId,
          actor,
          projectPath,
          ...(work === undefined
            ? {}
            : {
                ownerScope: {
                  kind: 'project' as const,
                  projectPath,
                  workId: work.workId,
                  registryId: work.registryId,
                },
              }),
          models: gateway.models,
          projectCompactionRequest: async (carrier, compactionContext) => {
            const hostState = mutable.state;
            if (!hostState) throw new Error('native-enhanced-context-host-unavailable');
            const task = await runtime.adapter.get<{ record: string }>(
              'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
              Number(carrier.task),
              Number(carrier.conversationId),
            );
            const actual = JSON.parse(task?.record ?? 'null');
            const checkpoint = actual?.state?.checkpoint;
            if (
              actual?.kind !== 'pi.compaction' ||
              checkpoint?.phase !== 'summarize' ||
              String(checkpoint.firstKept) !== carrier.firstKept
            )
              throw new Error('native-enhanced-context-compaction-task-mismatch');
            const conversation = await runtime.harness.conversation(
              nativeId(carrier.conversationId) as ConversationId,
              hostState.context,
            );
            if (!conversation) throw new Error('native-enhanced-context-conversation-unavailable');
            const view = await conversation.context(hostState.context, { at: checkpoint.tail });
            const visibilities = [];
            const enhancedSvc = await late.enhancedConversationService(hostState);
            for (const id of new Set([
              carrier.conversationId,
              ...view.entries.map((entry) => String(entry.conversationId)),
            ]))
              visibilities.push(await enhancedSvc.readConversationVisibility(id));
            return projectNativeEnhancedCompaction(
              compactionContext,
              view,
              Number(carrier.firstKept),
              visibilities,
            );
          },
          settings: agySettings(
            externalTurns,
            options.resolveExternalModel ?? resolveModel,
            realKeyIdOf,
          ),
          boundaryPolicy: hooks.policy,
          modelAdmissionGuard: hooks.modelAdmissionGuard,
          workbenchLeafGuard: (tx, input, targets) => {
            const mappings = tx.allSync<{ business_id: string }>(
              "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
              projectPath,
              input.sessionId,
            );
            if (mappings.length !== 1) throw new Error('workbench-local-writer-owner-unavailable');
            const current = runtime.authority.adjudicateInTx(tx, 'conversation', input.sessionId, {
              actor,
              expectedProjectPath: projectPath,
            });
            const originalRequestId = current.ok
              ? JSON.parse(current.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null')
                  ?.originRequestId
              : undefined;
            const workId = loadProject(projectPath)?.meta.id;
            if (!originalRequestId || !workId)
              throw new Error('workbench-local-writer-operation-unavailable');
            assertWorkbenchInheritedEffect(tx, runtime.authority, {
              projectPath,
              sessionId: mappings[0].business_id,
              conversationId: input.sessionId,
              workId,
              actor,
              originalRequestId,
              effect: { taskId: originalRequestId, toolId: input.toolId, targets },
            });
          },
          attemptRunBudget: hooks.attemptRunBudget,
          prepareModelBudgetInTx: (tx, { carrier, target }) => {
            const current = runtime.authority.adjudicateInTx(
              tx,
              'conversation',
              carrier.conversationId,
              { actor, expectedProjectPath: projectPath },
            );
            if (!current.ok) throw new Error(`native-model-budget-authority:${current.code}`);
            const snapshot = parseNativeOperationSnapshot(
              current.binding.revisions[OPERATION_REVISION],
            );
            const ref = target?.modelRef ?? {
              keyId: realKeyIdOf(carrier.model.provider),
              modelId: carrier.model.modelId,
            };
            const frozen = snapshot.modelBilling?.find(
              (item) => item.modelRef.keyId === ref.keyId && item.modelRef.modelId === ref.modelId,
            );
            if (!frozen)
              throw new Error(
                'run-budget-no-justifiable-request-bound: frozen billing selection missing',
              );
            assertNativeModelBillingCurrent(
              frozen,
              readModelConfigFromDisk(),
              options.resolveExternalModel ?? resolveModel,
            );
            if (target && frozen.protocol !== target.protocol)
              throw new Error('native-model-budget-target-protocol-changed');
            const declaredLimits = target?.hardLimits ?? carrier.modelHardLimits;
            const limits =
              declaredLimits?.provenance === 'configured-model-settings-v1'
                ? undefined
                : declaredLimits;
            const tokenUpperBound = limits && limits.contextWindow + limits.maxOutputTokens;
            const facts: NativeModelBudgetFacts =
              limits && Number.isSafeInteger(tokenUpperBound)
                ? {
                    provenance: `${limits.provenance}/native-physical-billing-v1`,
                    tokenUpperBound,
                    usageUpperBound: {
                      measurement: 'estimated',
                      inputTokens: limits.contextWindow,
                      outputTokens: limits.maxOutputTokens,
                    },
                    zeroDecisions: true,
                  }
                : {
                    provenance: 'native-physical-billing-v1/unknown-wire-bound',
                    zeroDecisions: true,
                  };
            return { snapshot: frozen, facts, envelope: prepareNativeModelBudget(frozen, facts) };
          },
          runBudgetOf: hooks.runBudgetOf,
          ...(options.onAttemptSettled === undefined
            ? {}
            : { onAttemptSettled: options.onAttemptSettled }),
          ...(options.lcm === undefined
            ? {}
            : {
                lcm: {
                  projectPath,
                  budgets: {
                    ...(options.lcm.budgets ?? {}),
                    maxViewTokens:
                      options.lcm.budgets?.maxViewTokens ??
                      options.lcm.budgets?.pinnedTokenBudget ??
                      DEFAULT_HOST_MAX_VIEW_TOKENS,
                  },
                  ...(options.lcm.projectKbSearch === undefined
                    ? {}
                    : { projectKbSearch: options.lcm.projectKbSearch }),
                  ...(options.lcm.rerank === undefined ? {} : { rerank: options.lcm.rerank }),
                },
              }),
          now,
          context,
        });
        await wireOpenedKernelRuntime(runtime, deps);
        const fresh: ProjectHostState = {
          runtime,
          authorActionWriter: createNativeAuthorActionWriter({
            adapter: runtime.adapter,
            authority: runtime.authority,
            gate: runtime.gate,
            services: runtime.services,
            actor,
            projectPath,
            now,
          }),
          gateway,
          context,
          conversations: new Map(),
          toolSpecs: new Map(),
          toolExecute: new Map(),
          rawToolExecute: new Map(),
          occurrenceByCall: new Map(),
          anyTerminalRound: hooks.anyTerminalRound,
          activeTurns: new Map(),
          toolVisibility: new Map(),
          turnIdentity: new Map(),
          admittedFacts: new Map(),
          externalOwnerAuthority: new Map(),
          cardRunExecutors: new Map(),
          cardRunCommandLocks: new Map(),
          stopMarkers: hooks.turnStopMarkers,
          markerHit: hooks.markerHit,
          turnRoundBudget: hooks.turnRoundBudget,
          turnAssistantRounds: hooks.turnAssistantRounds,
          activeRunBudget: hooks.activeRunBudget,
          toolErrorPolicies: hooks.toolErrorPolicies,
          contextUsageEvents: hooks.contextUsageEvents,
          mcpService: undefined,
          mcpExtensions: new Map(),
          mcpSeededConversations: new Set(),
          agentToolsNamesKey: '',
          codeModeInstalled: codeModeOptions !== undefined,
          closed: false,
        };
        mutable.state = fresh;
        if (late.reconcileOrphanedChapterCheckpointsInTx) {
          try {
            const recovered = await fresh.runtime.adapter.transactionSyncQueued((tx) =>
              late.reconcileOrphanedChapterCheckpointsInTx!(tx),
            );
            if (recovered > 0) {
              log(
                `pi dialogue host: reconciled ${recovered} orphaned consumed chapter checkpoint(s) on open`,
              );
            }
          } catch (err) {
            log(
              `pi dialogue host: orphaned consumed chapter checkpoint reconcile skipped: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        return fresh;
      })();
      mutable.opening = mutable.opening.finally(() => {
        mutable.opening = undefined;
      });
    }
    return mutable.opening;
  };
}
