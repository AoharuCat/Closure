import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { prepareCraftSummaryPublication } from '../../../../db/closureCraftIndexer';
import { prepareSettingMdSummaryPublication } from '../../../../db/settingMdIndexer';
import {
  decrypt as mcpSecretDecrypt,
  encrypt as mcpSecretEncrypt,
} from '@closure/shell-core/config/configPathsAndSecrets';
import { McpProjectService } from '@closure/pi-runtime-host/mcp';
import { readNativeEnhancedSummaryIntake } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import { withNativeEnhancedSolverVisibility } from '../../nativeEnhancedVisibility';
import { readNativeSourceUpdateInTx } from '../../sourceUpdateActions';
import type { ProjectHostState } from '../types/internalHostState';
import { BUILTIN_ENHANCED_GOAL_RESTORERS } from '../types/publicContracts';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { HostWorkflowSupport } from '../workflow/createWorkflowSupport';
import type { ClosureDialogueMcpLane, DialogueHostAllPorts } from '../types/publicContracts';

export interface HostFacadeDeps {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
  workflow: HostWorkflowSupport;
  ports: DialogueHostAllPorts;
}

export function createMcpLaneAndRetainEnhancedPorts(deps: HostFacadeDeps): ClosureDialogueMcpLane {
  const { actor, ensureHost, mutable, options, projectPath } = deps.kernel;
  const {
    enhancedDecisionLifetime,
    enhancedGoalRestorers,
    enhancedSolverVisibility,
    retainEnhancedActivity,
  } = deps.enhanced;
  const { nativeMcpCatalog, nativeMcpToolSpec } = deps.tools;
  const { buildEnhancedSummaryConsumer, buildEnhancedWorldConsumer, summaryOccurrenceInTx } =
    deps.workflow;
  const { ports } = deps;
  const ensureMcpService = (hostState: ProjectHostState): McpProjectService => {
    if (hostState.mcpService === undefined) {
      hostState.mcpService = new McpProjectService({
        projectPath,
        actor,
        services: hostState.runtime.services,
        authority: hostState.runtime.authority,
        credentialRootDir: join(resolveClosureDataDir(), 'mcp'),
        codec: { encrypt: mcpSecretEncrypt, decrypt: mcpSecretDecrypt },
        ...(options.onMcpOAuthRedirect ? { onOAuthRedirect: options.onMcpOAuthRedirect } : {}),
      });
    }
    return hostState.mcpService;
  };
  // Retain admission/qualification work from entry, including awaits before a
  // goal/controller or physical attempt exists. Close must not overtake it and
  // tear down SQLite before its final settlement/save.
  const retainEnhancedRun = async <T>(run: () => Promise<T>): Promise<T> => {
    enhancedDecisionLifetime.signal.throwIfAborted();
    const release = retainEnhancedActivity();
    try {
      return await run();
    } finally {
      release();
    }
  };
  const runEnhancedGoal = ports.runNativeEnhancedGoal!;
  const builtinSettingSummaryRestorer = {
    family: 'setting-summary' as const,
    restore: async (
      input: Parameters<
        import('@closure/shared-contracts').PiNativeEnhancedGoalRestorer['restore']
      >[0],
      signal: AbortSignal,
    ) => {
      const host = await ensureHost();
      const intake = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const value = readNativeEnhancedSummaryIntake(tx, input.ref);
        if (!value || input.role !== 'setting-summary')
          throw new Error('native-summary-restore-input-unavailable');
        summaryOccurrenceInTx(host, tx, value);
        return value;
      });
      const context = { ...intake.context, abortSignal: signal };
      const publication =
        intake.target.kind === 'setting-md'
          ? await prepareSettingMdSummaryPublication(intake.target, context)
          : await prepareCraftSummaryPublication(intake.target, context);
      return buildEnhancedSummaryConsumer(host, intake, publication, signal);
    },
  };
  BUILTIN_ENHANCED_GOAL_RESTORERS.add(builtinSettingSummaryRestorer);
  enhancedGoalRestorers.set('setting-summary', builtinSettingSummaryRestorer);
  const builtinWorldExtractionRestorer = {
    family: 'world-extraction' as const,
    restore: async (
      input: Parameters<
        import('@closure/shared-contracts').PiNativeEnhancedGoalRestorer['restore']
      >[0],
      signal: AbortSignal,
    ) => {
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeSourceUpdateInTx(tx, { operation: input.ref.operation, actor }),
      );
      const selected = original.artifact.packet.selections.find(
        (item) => input.ref.goalKey === `world:${item.chapterId}`,
      );
      if (!selected || input.role !== 'source-update-world')
        throw new Error('native-source-update-enhanced-restore-locator-invalid');
      const prepared = await buildEnhancedWorldConsumer(
        host,
        input.ref.operation,
        selected.chapterId,
        signal,
      );
      return { validateSource: prepared.validateSource, consumer: prepared.consumer };
    },
  };
  BUILTIN_ENHANCED_GOAL_RESTORERS.add(builtinWorldExtractionRestorer);
  enhancedGoalRestorers.set('world-extraction', builtinWorldExtractionRestorer);
  ports.runNativeEnhancedGoal = (...args) => retainEnhancedRun(() => runEnhancedGoal(...args));
  const runEnhancedDecision = ports.runNativeEnhancedDecision!;
  ports.runNativeEnhancedDecision = (...args) =>
    retainEnhancedRun(() => runEnhancedDecision(...args));
  const continueEnhancedGoal = ports.continueNativeEnhancedGoal!;
  ports.continueNativeEnhancedGoal = (...args) =>
    retainEnhancedRun(() => continueEnhancedGoal(...args));
  const mcp: ClosureDialogueMcpLane = {
    async loadConfig(jsonText: string) {
      const hostState = await ensureHost();
      if (hostState.closed) throw new Error('pi dialogue host is closed');
      return ensureMcpService(hostState).loadConfig(jsonText);
    },
    async connectServer(serverId: string) {
      const hostState = await ensureHost();
      if (hostState.closed) throw new Error('pi dialogue host is closed');
      const service = ensureMcpService(hostState);
      const result = await service.connectServer(serverId);
      // Wrap installed MCP extension tools with enhanced-solver currentness fences.
      const extension = {
        ...result.extension,
        tools: result.extension.tools?.map((tool) => ({
          ...tool,
          execute: async (...args: Parameters<typeof tool.execute>) => {
            const visibility = enhancedSolverVisibility.get(String(args[1].conversationId));
            if (!visibility) return tool.execute(...args);
            return withNativeEnhancedSolverVisibility(visibility, async () => {
              await visibility.assertCurrent();
              const outcome = await tool.execute(...args);
              await visibility.assertCurrent();
              return outcome;
            });
          },
        })),
      };
      hostState.runtime.registry.install(extension);
      hostState.mcpExtensions.set(serverId, extension);
      return {
        status: result.status,
        extensionName: result.extension.name,
        entries: result.entries,
        diff: result.diff,
      };
    },
    async disconnectServer(serverId: string, reason?: string) {
      const hostState = mutable.state;
      const service = hostState?.mcpService;
      if (hostState === undefined || service === undefined) return;
      try {
        await service.disconnectServer(serverId, reason);
      } finally {
        const extension = hostState.mcpExtensions.get(serverId);
        if (extension !== undefined) {
          hostState.runtime.registry.uninstall(extension);
          hostState.mcpExtensions.delete(serverId);
        }
      }
    },
    listServers: () => mutable.state?.mcpService?.listServers() ?? [],
    listEntries(serverId) {
      return (mutable.state?.mcpService?.listEntries(serverId) ?? []).map((e) => ({
        hostId: e.hostId,
        providerSafeName: e.providerSafeName,
        ...(e.description !== undefined ? { description: e.description } : {}),
      }));
    },
    selectNativeTools(hostIds) {
      const hostState = mutable.state;
      if (!hostState || hostState.closed)
        throw new Error('mcp service not initialised (no config loaded / host closed)');
      const catalog = nativeMcpCatalog(hostState);
      const seen = new Set<string>();
      return hostIds.map((hostId) => {
        if (seen.has(hostId)) throw new Error('native-mcp-selection-duplicate');
        seen.add(hostId);
        const matches = catalog.filter((entry) => entry.hostId === hostId);
        if (matches.length !== 1) throw new Error('native-mcp-selection-unavailable');
        return nativeMcpToolSpec(matches[0]);
      });
    },
    approveToolCall(input) {
      const service = mutable.state?.mcpService;
      if (service === undefined)
        throw new Error('mcp service not initialised (no config loaded / host closed)');
      return service.approveToolCall(input);
    },
    oauthDiagnostics: async (serverId) => mutable.state?.mcpService?.oauthDiagnostics(serverId),
  };
  return mcp;
}
