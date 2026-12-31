import { resolveVerifiedContextWindowTokens } from '../../../cocreationRuntimeHooks';
import { currentChatgptPlanTurn } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { nativeSourceHash } from '../../nativeOperationTool';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { qualifyNativeToolInputScope } from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import { estimatePreparedContextUsage } from '@closure/pi-runtime-host/runtime/piDurable/preparedContextUsage';
import { captureWorkbenchInputOrigin, readWorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import { evaluateAdmittedTurnFacts } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/guards/admittedTurnFacts';
import { buildVerifiedGatewayModelInput } from '../hostRuntimeHelpers';
import {
  AGENT_TOOLS_EXTENSION_NAME,
  type ProjectHostState,
  type TurnToolErrorPolicy,
  type TurnToolVisibility,
} from '../types/internalHostState';
import { exactToolSubset } from '../types/ownerGuards';
import type { PiNativeToolSpec } from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import {
  type EntryRecord,
  type GenerationCheckpoint,
  type GenerationHooks,
  type HookApi,
  LiveDoc,
} from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { createToolRegistrationBuilder } from './toolRegistrationBuilder';

export function createMcpAndToolPolicyGuards(
  kernel: HostKernel,
  deps: {
    buildToolRegistration: ReturnType<typeof createToolRegistrationBuilder>;
  },
) {
  const { actor, externalTurns, log, now, projectPath, toolOriginalRequests } = kernel;
  const { buildToolRegistration } = deps;
  const mcpResidentToolNames = (host: ProjectHostState): Set<string> => {
    const names = new Set<string>();
    if (host.mcpService === undefined) return names;
    for (const server of host.mcpService.listServers()) {
      if (!server.connected) continue;
      for (const entry of host.mcpService.listEntries(server.serverId)) {
        names.add(entry.providerSafeName);
      }
    }
    return names;
  };

  const mcpSelectionRevision = 'closure-mcp-selection-v1:';
  const nativeMcpCatalog = (host: ProjectHostState) => {
    const service = host.mcpService;
    return service
      ? service
          .listServers()
          .filter((server) => server.connected)
          .flatMap((server) => service.listEntries(server.serverId))
      : [];
  };
  const nativeMcpToolSpec = (
    entry: ReturnType<typeof nativeMcpCatalog>[number],
  ): PiNativeToolSpec => ({
    id: entry.providerSafeName,
    description: entry.description ?? entry.remoteName,
    parametersJson: structuredClone(entry.inputSchema) as Record<string, unknown>,
    manifestRevision:
      mcpSelectionRevision +
      nativeSourceHash({
        hostId: entry.hostId,
        catalogRevision: entry.catalogRevision,
        connectionGeneration: entry.connectionGeneration,
        inputFingerprint: entry.inputFingerprint,
      }),
  });
  const partitionNativeMcpTools = (
    host: ProjectHostState,
    candidates: readonly PiNativeToolSpec[],
  ) => {
    const catalog = nativeMcpCatalog(host);
    const remote: PiNativeToolSpec[] = [],
      local: PiNativeToolSpec[] = [];
    for (const spec of candidates) {
      if (!spec.manifestRevision?.startsWith(mcpSelectionRevision)) {
        local.push(spec);
        continue;
      }
      const matches = catalog.filter(
        (entry) =>
          entry.providerSafeName === spec.id &&
          JSON.stringify(nativeMcpToolSpec(entry)) === JSON.stringify(spec),
      );
      if (matches.length !== 1) throw new Error('native-enhanced-mcp-selection-not-current');
      remote.push(spec);
    }
    return { remote, local };
  };

  const qualifyWorkbenchToolInputs =
    (host: ProjectHostState, api: HookApi, context: Context, requestId: string) =>
    async (inputs: readonly number[], candidate?: unknown) =>
      host.runtime.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
          Number(api.taskId),
          Number(api.conversationId),
        );
        const task = row ? JSON.parse(row.record) : undefined;
        const memo = task?.memos?.[PREPARATION_ORIGIN_MEMO];
        const common = {
          conversationId: String(api.conversationId),
          taskId: String(api.taskId),
          originalRequestId: requestId,
          projectPath,
        };
        let origin =
          candidate === undefined && task?.state?.checkpoint?.phase === 'request'
            ? captureWorkbenchInputOrigin(tx, {
                ...common,
                memo,
                cutoff: task.state.checkpoint.cutoff,
              })
            : readWorkbenchInputOrigin(tx, { ...common, candidate });
        if (candidate === undefined && task?.state?.checkpoint?.phase !== 'request') {
          const rows = tx.allSync<{ outcome_json: string }>(
            "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status='settled' LIMIT 129",
            String(api.conversationId),
            String(api.taskId),
          );
          if (rows.length > 128) throw new Error('tool-refresh-preparation-window');
          const prepared = rows
            .map((row) =>
              readWorkbenchInputOrigin(tx, {
                ...common,
                candidate: JSON.parse(row.outcome_json)?.workbenchInputOrigin,
              }),
            )
            .filter((value) => value !== undefined);
          if (prepared.length === 1) origin = prepared[0];
        }
        if (
          !origin ||
          JSON.stringify(origin.inputs.map((item) => item.submissionId)) !== JSON.stringify(inputs)
        )
          throw new Error('tool-error-rounds:workbench-input-origin-unsupported');
        return origin;
      });

  const qualifyToolPolicyNaturalAnswer =
    (host: ProjectHostState, requestId: string) =>
    async (
      entry: import('@earendil-works/pi-durable').EntryRecord,
      task: import('@earendil-works/pi-durable').TaskRecord<JsonValue, JsonValue, JsonValue>,
    ) =>
      host.runtime.adapter.transactionSyncQueued((tx) => {
        const originalRow = tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(entry.conversationId),
          requestId,
        );
        const original = originalRow ? JSON.parse(originalRow.record) : undefined;
        if (original?.status === 'done' && original.answer === entry.id) {
          qualifyNativeOriginalAnswer({
            conversationId: String(entry.conversationId),
            originalRequestId: requestId,
            submission: original,
            answer: entry,
            task,
          });
          return true;
        }
        const rows = tx.allSync<{ outcome_json: string }>(
          "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' AND status='settled' LIMIT 129",
          String(entry.conversationId),
          String(task.id),
        );
        if (rows.length > 128)
          throw new Error('tool-error-rounds:natural-answer-preparation-window');
        const origins = rows
          .map((row) =>
            readWorkbenchInputOrigin(tx, {
              conversationId: String(entry.conversationId),
              taskId: String(task.id),
              originalRequestId: requestId,
              projectPath,
              candidate: JSON.parse(row.outcome_json)?.workbenchInputOrigin,
            }),
          )
          .filter((value) => value !== undefined);
        if (origins.length !== 1) return false;
        for (const input of origins[0].inputs) {
          const row = tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE id=?',
            input.submissionId,
          );
          const submission = row ? JSON.parse(row.record) : undefined;
          if (submission?.entry !== input.entryId) return false;
          qualifyNativeOriginalAnswer({
            conversationId: String(entry.conversationId),
            originalRequestId: input.requestId,
            submission,
            answer: entry,
            task,
          });
        }
        return true;
      });

  const qualifyToolVisibility = async (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    api: HookApi,
    context: Context,
  ): Promise<void> => {
    const conversationId = String(api.conversationId);
    const [live, submission] = await Promise.all([
      api.snapshot(LiveDoc, visibility.conversation.id, context),
      host.runtime.storage.submissionByRequest(
        visibility.conversation.id,
        visibility.requestId,
        context,
      ),
    ]);
    if (
      String(visibility.conversation.id) !== conversationId ||
      live?.run?.taskId !== api.taskId ||
      submission?.type !== 'input' ||
      !['placed', 'done'].includes(submission.status)
    )
      throw new Error('tool-refresh-origin-unsupported');
    if (live.run.inputs.length !== 1 || live.run.inputs[0] !== submission.id) {
      await qualifyNativeToolInputScope({
        storage: host.runtime.storage,
        api,
        context,
        requestId: visibility.requestId,
        qualifyInputs: qualifyWorkbenchToolInputs(host, api, context, visibility.requestId),
      });
    } else if (submission.status !== 'placed') throw new Error('tool-refresh-origin-unsupported');
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    ) {
      throw new Error('tool-refresh-owner-unsupported');
    }
  };

  const assertToolVisibilityAuthority = (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
  ): void => {
    const conversationId = String(visibility.conversation.id);
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    ) {
      throw new Error('tool-refresh-owner-unsupported');
    }
    if (visibility.abort.aborted) throw new Error('tool-refresh-aborted');
    const facts = host.admittedFacts.get(conversationId);
    if (facts === undefined) throw new Error('tool-refresh-state-unsupported');
    const verdict = evaluateAdmittedTurnFacts({
      conversationId,
      facts,
      authority: host.runtime.authority,
      actor,
      projectPath,
    });
    if (!verdict.ok) throw new Error(verdict.reason);
  };

  const retainToolRefreshFailure = (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    error: unknown,
  ): void => {
    const conversationId = String(visibility.conversation.id);
    if (
      host.activeTurns.get(conversationId) !== visibility.token ||
      host.toolVisibility.get(conversationId) !== visibility
    )
      return;
    const message = error instanceof Error ? error.message : String(error);
    visibility.failure =
      message.startsWith('tool-refresh-') || message.startsWith('turn-')
        ? message
        : `tool-refresh-failed: ${message}`;
  };

  const refreshToolVisibility = async (
    host: ProjectHostState,
    visibility: TurnToolVisibility,
    api: HookApi,
    context: Context,
  ): Promise<void> => {
    const conversationId = String(api.conversationId);
    let qualified = false;
    try {
      await qualifyToolVisibility(host, visibility, api, context);
      qualified = true;
      assertToolVisibilityAuthority(host, visibility);
      if (visibility.preparedTask !== String(api.taskId))
        throw new Error('tool-refresh-owner-unsupported');
      if (visibility.failure !== undefined) throw new Error(visibility.failure);
      const selection = exactToolSubset(visibility.candidates, await visibility.resolveTools());
      assertToolVisibilityAuthority(host, visibility);
      await visibility.conversation.configure(
        { tools: selection.map((spec) => buildToolRegistration(host, spec)) },
        context,
      );
      assertToolVisibilityAuthority(host, visibility);
      visibility.selection = selection;
      await externalTurns.get(conversationId)?.refreshTools(selection);
      visibility.refreshedTask = String(api.taskId);
    } catch (error) {
      if (qualified) retainToolRefreshFailure(host, visibility, error);
      throw error;
    }
  };
  function assertToolErrorPolicyOwner(
    host: ProjectHostState,
    conversationId: string,
    policy: TurnToolErrorPolicy,
  ): void {
    if (host.activeTurns.get(conversationId) !== policy.token || policy.abort.aborted)
      throw new Error('tool-error-rounds:owner-or-abort-unsupported');
    const facts = host.admittedFacts.get(conversationId);
    if (facts === undefined) throw new Error('tool-error-rounds:admitted-facts-missing');
    const verdict = evaluateAdmittedTurnFacts({
      conversationId,
      facts,
      authority: host.runtime.authority,
      actor,
      projectPath,
    });
    if (!verdict.ok) throw new Error(verdict.reason);
  }

  async function publishPreparedContextUsage(
    host: ProjectHostState,
    request: Parameters<GenerationHooks['beforeRequest']>[0],
    api: HookApi,
    context: Context,
    precomputedWindowTokens?: number,
  ): Promise<void> {
    const conversationId = String(api.conversationId);
    const target = host.contextUsageEvents.get(conversationId);
    if (
      target === undefined ||
      target.abort.aborted ||
      host.activeTurns.get(conversationId) !== target.token
    )
      return;
    try {
      const task = await host.runtime.harness.getTask(api.taskId, context);
      if (
        task?.kind !== 'pi.generation' ||
        task.conversationId !== api.conversationId ||
        task.abortRequested ||
        !('checkpoint' in task.state) ||
        task.state.checkpoint === undefined
      )
        return;
      const checkpoint = task.state.checkpoint as unknown as GenerationCheckpoint;
      if (checkpoint.phase !== 'request' || !Number.isSafeInteger(checkpoint.cutoff)) return;
      const facts = host.admittedFacts.get(conversationId);
      if (
        facts === undefined ||
        checkpoint.model.provider !== facts.providerId ||
        checkpoint.model.modelId !== facts.modelId
      )
        return;
      const verdict = evaluateAdmittedTurnFacts({
        conversationId,
        facts,
        authority: host.runtime.authority,
        actor,
        projectPath,
      });
      if (!verdict.ok) return;
      const conversation = await host.runtime.harness.conversation(api.conversationId, context);
      if (conversation === undefined) return;
      const agent = await conversation.agent(context);
      const observers = agent.extensions.filter((extension) =>
        extension.hooks?.some(
          (registration) =>
            registration.task === 'pi.generation' && 'beforeRequest' in registration.handlers,
        ),
      );
      if (observers.at(-1)?.name !== AGENT_TOOLS_EXTENSION_NAME) return;
      if (target.abort.aborted || host.activeTurns.get(conversationId) !== target.token) return;
      const verifiedWindowTokens =
        precomputedWindowTokens ??
        resolveVerifiedContextWindowTokens({
          gatewayModel: buildVerifiedGatewayModelInput(
            host,
            checkpoint.model.provider,
            checkpoint.model.modelId,
          ),
          planHardLimitsContextWindow:
            currentChatgptPlanTurn(conversationId)?.registration.hardLimits?.contextWindow,
          modelId: checkpoint.model.modelId,
        });
      const compactionCfg = (
        agent as { compaction?: { enabled?: boolean; reserveTokens?: number } }
      ).compaction;
      const compaction =
        compactionCfg &&
        typeof compactionCfg.enabled === 'boolean' &&
        typeof compactionCfg.reserveTokens === 'number'
          ? { enabled: compactionCfg.enabled, reserveTokens: compactionCfg.reserveTokens }
          : undefined;
      target.onEvent({
        kind: 'context_usage',
        ...estimatePreparedContextUsage({
          messages: request.messages,
          ...(verifiedWindowTokens !== undefined ? { verifiedWindowTokens } : {}),
          ...(compaction !== undefined ? { compaction } : {}),
        }),
      });
    } catch (error) {
      log(
        `native prepared-context estimate unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return {
    mcpResidentToolNames,
    mcpSelectionRevision,
    nativeMcpCatalog,
    nativeMcpToolSpec,
    partitionNativeMcpTools,
    qualifyWorkbenchToolInputs,
    qualifyToolPolicyNaturalAnswer,
    qualifyToolVisibility,
    assertToolVisibilityAuthority,
    retainToolRefreshFailure,
    refreshToolVisibility,
    assertToolErrorPolicyOwner,
    publishPreparedContextUsage,
  };
}
