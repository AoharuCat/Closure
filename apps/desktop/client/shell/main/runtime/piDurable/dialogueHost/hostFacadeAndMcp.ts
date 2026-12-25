import { runSdkNwmNativeIndex } from '../sdkNwmIndexAction';
import { withNativeEnhancedSolverVisibility } from '../nativeEnhancedVisibility';
import { createSdkNwmNativeAuthority } from '../sdkNwmNative';
import {
  readSdkNwmGeneration,
  assertSdkNwmGenerationActive,
} from '../../../graphRag/generationRepository';
import { getDb } from '../../../db';
import { captureSdkNwmProjectBasis } from '../../../graphRag/nativeAuthorityBasis';
import { createSdkNwmRemoteAdmission } from '../sdkNwmRemote';
import type { installCharacterGraphNativeHost as InstallCharacterGraphNativeHostFn } from '../../../characterGraph/nativeOwner';
import { getPiDurableHostPorts } from '../../../core/piDurableHostPorts';
import {
  installAtlasNativeHost,
  readAtlasOuterRow,
  readAtlasSealedRefusalInTx,
  readCurrentRootAtlasGate,
  requireAtlasOperation,
} from '../atlasHostProxy';
import { hasAtlasChildConsumer } from '@closure/desktop-agent';
import type { installImageOperationProject as InstallImageOperationProjectFn } from '../../../imageStudio/imageOperation';
import { assertNativeRestoreStoreQuiescent } from '../nativeRestoreMaintenance';
import { readNativeSourceUpdateInTx } from '../sourceUpdateActions';
import { prepareSettingMdSummaryPublication } from '../../../db/settingMdIndexer';
import { prepareCraftSummaryPublication } from '../../../db/closureCraftIndexer';
import { readNativeEnhancedSummaryIntake } from '../nativeEnhancedSummary';
import {
  invalidateWorkbenchRestoreOwners,
  invalidateDormantWorkbenchRestoreOwners,
} from '../workbenchRestore';
import { assertWorkbenchInheritedEffect } from '../workbenchInheritance';
import {
  narrowReadContext,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  type PiAuthorityBinding,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { join } from 'node:path';
import { assertProjectRestoreAdmissionOpen } from '../../../fs/projectWriteLock';
import type { ConversationId } from '@earendil-works/pi-durable';
import { readSessionPresentationHistory } from '../sessionPresentationHistory';
import { normalizeProjectKey } from '../../../core/pathGuard';
import { captureNativeOriginalRequestRecord } from '../nativeOriginalRequestBookend';
import { parseNativeLiveToolOccurrence } from '../nativeOriginalRequestWitness';
import { nativeSubmissionBinding } from '../boundary';
import { isPlainObject } from '../runBudget';
import { PiAdmissionAuthorityError } from '../authority';
import {
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
  parseNativeOperationSnapshot,
} from '../nativeOperation';
import { nativeSourceHash } from '../../../core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import { McpProjectService } from '../../../mcp';
import { encrypt as mcpSecretEncrypt, decrypt as mcpSecretDecrypt } from '../../../ipc/configIpc';
import { resolveClosureDataDir } from '../../../bootstrap/closureUserDirs';
import { type ClosureAuthorApplicationLane, authorApplicationLaneFor } from '../../researchAuthor';
import {
  BUILTIN_ENHANCED_GOAL_RESTORERS,
  type ClosureDialogueHost,
  type ClosureDialogueMcpLane,
  type DialogueHostAllPorts,
  liveNativeChapterChainChecks,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from './typesAndGuards';
import { readTurnControls } from '../piBlobStore';
import { isClosurePiRuntimeAdapterClosed } from '../factory';
import { registerDialogueHostLifecycleControl, type HostKernel } from './hostKernel';
import type { HostEnhancedAndChapterSupport } from './hostEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from './hostToolsAndProjection';
import type { HostWorkflowSupport } from './hostWorkflowSupport';
export function createHostFacadeAndMcp(deps: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
  workflow: HostWorkflowSupport;
  ports: DialogueHostAllPorts;
}): ClosureDialogueHost {
  const k = deps.kernel;
  const {
    actor,
    assertProject,
    characterGraphLifetime,
    documentToolDeliveries,
    drainSdkNwm,
    enhancedPreflightConversations,
    ensureHost,
    exactOperationBindingInTx,
    localSessionInitializations,
    mutable,
    options,
    projectPath,
    readMappedConversationId,
    resolveConversation,
    sdkNwmCleanupErrors,
    sourceUpdateAdmissions,
    sourceUpdateExecutions,
    sourceUpdateReconciliations,
    trackSdkNwm,
  } = k;
  const {
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
    chapterCancellationCaptures,
    enhancedActivities,
    enhancedConversationHooks,
    enhancedConversationIntakes,
    enhancedConversations,
    enhancedDecisionLifetime,
    enhancedForceEffectiveRefs,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    enhancedGoalRestorers,
    enhancedSolverVisibility,
    isParentChainLiveInHost,
    normalizedHostProjectKey,
    readConfiguredOriginInTx,
    retainEnhancedActivity,
  } = deps.enhanced;
  const {
    admitDocumentParserStateRead,
    assertDocumentOwnerCurrent,
    documentParseIndexRead,
    documentWorkIdentity,
    drainDocumentParser,
    findAtlasOuterForCallInTx,
    getDocumentParseIndexResources,
    heldAtlasInstallation,
    nativeMcpCatalog,
    nativeMcpToolSpec,
    qualifyImageCaller,
    qualifyImageOwner,
    readHeldAtlasOperationSettlementInternal,
    registerDocumentParser,
  } = deps.tools;
  const {
    buildEnhancedSummaryConsumer,
    buildEnhancedWorldConsumer,
    currentRecallReadSetOwner,
    prepareNativeDocSummaryContext,
    readContextQuestions,
    readSourceUpdatePublication,
    routeNativeDocSummary,
    summaryOccurrenceInTx,
    withCurrentRecallReadSet,
  } = deps.workflow;
  const { ports } = deps;
  // Lazy per-project MCP service sharing the host actor, authority, and services.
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
  const host: ClosureDialogueHost = {
    readHeldAtlasOperationSettlement: readHeldAtlasOperationSettlementInternal,
    prepareNativeDocSummaryContext,
    routeNativeDocSummary,
    runSdkNwmIndex(input, runPlan, execute) {
      assertProject(input.projectPath);
      return trackSdkNwm(async () => {
        const held = await ensureHost(),
          identity = documentWorkIdentity();
        if (input.projectId !== identity.registryId)
          throw new Error('sdk-nwm/native-index-project-mismatch');
        assertDocumentOwnerCurrent(held, identity, true);
        const assertCurrent = () => {
          characterGraphLifetime.signal.throwIfAborted();
          if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
            throw new Error('sdk-nwm/native-owner-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        };
        assertCurrent();
        const plans = options.runBudgetPlans;
        if (!plans) throw new Error('sdk-nwm/native-index-plan-store-unavailable');
        try {
          return await runSdkNwmNativeIndex(
            {
              runtime: held.runtime,
              actor,
              context: held.context,
              gateway: held.gateway,
              plans,
              runPlan,
              signal: characterGraphLifetime.signal,
              assertCurrent,
            },
            input,
            execute,
          );
        } catch (error) {
          if (error instanceof Error && error.message === 'sdk-nwm/native-index-close-failed')
            sdkNwmCleanupErrors.push(error);
          throw error;
        }
      });
    },
    withSdkNwmQueryAuthority(input, execute) {
      assertProject(input.scope.host.projectDir);
      input = {
        ...input,
        binding: structuredClone(input.binding),
        embedding: { ...input.embedding },
      };
      return trackSdkNwm(async () => {
        const held = mutable.state;
        if (!held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('sdk-nwm/native-query-held-owner-required');
        const source = input.scope.host.nativeTurnReference;
        const allowedQueryTools = new Set<string>([
          'query_story',
          'query_relations',
          'write_chapter',
          ...UNIFIED_RETRIEVAL_TOOL_IDS,
        ]);
        if (
          !source?.originalRequestId ||
          !source.toolOccurrence ||
          !allowedQueryTools.has(source.toolOccurrence.toolName)
        ) {
          throw new Error('sdk-nwm/native-query-original-occurrence-required');
        }
        const operation = Object.freeze({
          projectPath,
          sessionId: source.sessionId ?? input.scope.host.sessionId,
          originalRequestId: source.originalRequestId,
        });
        const occurrence = parseNativeLiveToolOccurrence(source.toolOccurrence);
        const original = captureOriginalRequestBookend({
          ...operation,
          toolOccurrence: occurrence,
        });
        const identity = documentWorkIdentity();
        if (
          input.scope.projectId !== identity.registryId ||
          input.binding.projectId !== identity.registryId
        ) {
          throw new Error('sdk-nwm/native-query-project-mismatch');
        }
        const graph = readSdkNwmGeneration(getDb(), input.binding.generationId);
        const branch = captureSdkNwmProjectBasis({
          projectId: identity.registryId,
          projectPath,
          embeddingRecipeId: input.embedding.recipeId,
        });
        const graphBasis = graph?.payload.basis;
        const qualifiedBasis = isPlainObject(graphBasis) ? graphBasis.qualification : undefined;
        const graphContext = isPlainObject(qualifiedBasis) ? qualifiedBasis.context : undefined;
        const scopeContext = input.scope.archiveReadBasis().context;
        if (
          !graph ||
          !isPlainObject(graphContext) ||
          graph.payload.branchId !== branch.branchId ||
          graph.payload.recipes.extraction !== branch.recipes.extraction ||
          nativeSourceHash(graph.payload.binding) !== nativeSourceHash(input.binding) ||
          nativeSourceHash(graphContext) !==
            nativeSourceHash({
              ...scopeContext,
              projectPath: normalizeProjectKey(scopeContext.projectPath),
            })
        ) {
          throw new Error('sdk-nwm/native-query-view-scope-mismatch');
        }
        const signal = AbortSignal.any([
          characterGraphLifetime.signal,
          input.scope.host.abort,
          ...(input.signal ? [input.signal] : []),
        ]);
        const read = (tx: BetterSqliteTransactionContext) => {
          signal.throwIfAborted();
          held.runtime.owner.guard(tx);
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            operation.sessionId,
          );
          if (maps.length !== 1) throw new Error('sdk-nwm/native-query-map-unavailable');
          const row = tx.getSync<{
            binding_json: string;
            payload_hash: string;
            created_at_ms: number;
          }>(
            'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            operation.originalRequestId,
          );
          const binding = JSON.parse(row?.binding_json ?? 'null');
          if (
            !row ||
            !isPlainObject(binding) ||
            !isPlainObject(binding.authority) ||
            !isPlainObject(binding.authority.revisions)
          )
            throw new Error('sdk-nwm/native-query-binding-unavailable');
          const expected = binding.authority as unknown as PiAuthorityBinding;
          const verdict = held.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            maps[0].conversation_id,
            {
              actor,
              expectedProjectPath: projectPath,
              expectedOwnerScope: expected.ownerScope,
              expectedInputRevision: expected.inputRevision,
              expectedRole: expected.role,
              expectedModel: expected.model as { provider: string; modelId: string } | undefined,
              permissions: expected.permissions,
              expectedRevisions: expected.revisions,
            },
          );
          if (
            !verdict.ok ||
            nativeSourceHash(binding.authority) !==
              nativeSourceHash(
                nativeSubmissionBinding(
                  maps[0].conversation_id,
                  operation.originalRequestId,
                  row.payload_hash,
                  verdict.binding,
                  undefined,
                  row.created_at_ms,
                ).authority,
              )
          ) {
            throw new Error('sdk-nwm/native-query-original-authority-changed');
          }
          let rootOperation = operation;
          let rootOccurrence: PiNativeLiveToolOccurrence | undefined = occurrence;
          if (binding.authority.revisions[OPERATION_REVISION] === undefined) {
            const origin: unknown = JSON.parse(
              String(binding.authority.revisions[OPERATION_ORIGIN_REVISION] ?? 'null'),
            );
            if (
              !isPlainObject(origin) ||
              origin.kind !== 'operation' ||
              !isPlainObject(origin.operation)
            )
              throw new Error('sdk-nwm/native-query-operation-unavailable');
            rootOperation = origin.operation as unknown as PiNativeOperationRef;
            rootOccurrence =
              origin.toolOccurrence === undefined
                ? undefined
                : parseNativeLiveToolOccurrence(origin.toolOccurrence);
          }
          const root = exactOperationBindingInTx(held, tx, rootOperation, false, rootOccurrence);
          const queryRole = `sdk-retrieval:${occurrence.toolName}`;
          const isUnifiedFacade = UNIFIED_RETRIEVAL_TOOL_IDS.includes(
            occurrence.toolName as (typeof UNIFIED_RETRIEVAL_TOOL_IDS)[number],
          );
          const role = Object.hasOwn(root.snapshot.roles, queryRole)
            ? queryRole
            : isUnifiedFacade && Object.hasOwn(root.snapshot.roles, 'sdk-retrieval:query_story')
              ? 'sdk-retrieval:query_story'
              : isUnifiedFacade &&
                  Object.hasOwn(root.snapshot.roles, 'sdk-retrieval:query_relations')
                ? 'sdk-retrieval:query_relations'
                : 'writer-selfcheck';
          const configured = readConfiguredOriginInTx(held, tx, {
            kind: 'operation',
            operation: rootOperation,
            role,
            ...(rootOccurrence ? { toolOccurrence: rootOccurrence } : {}),
          });
          return {
            operation: rootOperation,
            toolOccurrence: rootOccurrence,
            role,
            block: configured.block,
            conversationId: maps[0].conversation_id,
            expectedAuthority: verdict.binding,
            bindingHash: nativeSourceHash(binding),
            selectionHash: nativeSourceHash(configured.selection),
          };
        };
        const captured = await held.runtime.adapter.transactionSyncQueued(read);
        const capturedHash = nativeSourceHash(captured);
        const assertCurrent = () => {
          signal.throwIfAborted();
          original.assertCurrent();
          if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
            throw new Error('sdk-nwm/native-query-owner-changed');
          if (held.runtime.services.isLatched())
            throw new Error('sdk-nwm/native-query-admission-latched');
          assertSdkNwmGenerationActive(getDb(), graph.id);
          branch.assertCurrent();
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
          held.runtime.adapter.transactionSync((tx) => {
            if (nativeSourceHash(read(tx)) !== capturedHash)
              throw new Error('sdk-nwm/native-query-original-changed');
          });
        };
        const revalidate = async () => {
          assertCurrent();
          const selected = await readContextQuestions.resolve({
            operation,
            toolOccurrence: occurrence,
          });
          if (
            selected.status !== 'qualified' ||
            !narrowReadContext(selected.context, input.scope.context).ok
          ) {
            throw new Error('sdk-nwm/native-query-read-context-unqualified');
          }
          assertCurrent();
        };
        await revalidate();
        const invocationKey = `sdk-query:${nativeSourceHash({ operation, occurrence, binding: input.binding })}`;
        const authority = createSdkNwmNativeAuthority({
          kind: 'query',
          ...input,
          signal,
          assertCurrent,
          revalidate,
          remote:
            input.embedding.provider.descriptor.mode === 'remote'
              ? createSdkNwmRemoteAdmission({
                  services: held.runtime.services,
                  gateway: held.gateway,
                  assertCurrent,
                  revalidate,
                  original: {
                    kind: 'query',
                    conversationId: captured.conversationId,
                    originalRequestId: operation.originalRequestId,
                    operation: captured.operation,
                    nativeTaskId: String(original.original.toolTaskId),
                    role: captured.role,
                    expectedAuthority: captured.expectedAuthority,
                    block: captured.block,
                    view: input.binding,
                    contextSha256: input.scope.context.contextSha256,
                    qualify(tx) {
                      signal.throwIfAborted();
                      original.assertCurrent();
                      branch.assertCurrent();
                      input.scope.assertSourcesCurrent();
                      if (nativeSourceHash(read(tx)) !== capturedHash)
                        throw new Error('sdk-nwm/native-query-original-changed');
                    },
                  },
                })
              : undefined,
          model: {
            operation: captured.operation,
            role: captured.role,
            source: 'sdk-nwm-retrieval',
            invocationKey,
            attempt: 1,
            ...(captured.toolOccurrence ? { toolOccurrence: captured.toolOccurrence } : {}),
            sourceRevisions: {
              sdk_nwm_view: JSON.stringify(input.binding),
              sdk_nwm_context: input.scope.context.contextSha256,
            },
            validateSource: revalidate,
          },
        });
        let outcome: { value: Awaited<ReturnType<typeof execute>> } | { error: unknown };
        try {
          const result = await execute(authority);
          await authority.revalidate();
          authority.assertCurrent();
          outcome = { value: result };
        } catch (error) {
          outcome = { error };
        }
        try {
          await authority.close();
        } catch (error) {
          sdkNwmCleanupErrors.push(error);
          if ('error' in outcome)
            throw new AggregateError(
              [outcome.error, error],
              'sdk-nwm/native-query-and-close-failed',
              { cause: error },
            );
          throw error;
        }
        if ('error' in outcome) throw outcome.error;
        return outcome.value;
      });
    },
    async readAtlasToolOperation(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        const actual = await installation.native.readRetainedAgentAtlasTool(ctx);
        const ref = ctx.nativeTurnReference;
        if (
          !ref?.originalRequestId ||
          !ref.toolOccurrence ||
          !['atlas_edit', 'atlas_operation'].includes(ref.toolOccurrence.toolName)
        )
          return undefined;
        const occurrence = ref.toolOccurrence;
        const found = await installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          installation.held.runtime.owner.guard(tx);
          const maps = tx.allSync<{ conversation_id: string }>(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
            projectPath,
            ref.sessionId ?? ctx.sessionId,
          );
          if (maps.length === 0) return undefined;
          requireAtlasOperation(maps.length === 1, 'business-parent-ambiguous');
          const found = findAtlasOuterForCallInTx(installation.held, tx, maps[0].conversation_id, {
            ...occurrence,
            args: ctx.params,
          });
          // The current outer is dispatched before Main creates its first inner
          // original. Only that exact live gate has no retained result yet.
          if (
            actual === undefined &&
            found?.row.status === 'dispatching' &&
            found.row.evidence_json === null &&
            found.row.result_json === null
          ) {
            const gate = readCurrentRootAtlasGate(ctx);
            if (
              gate &&
              found.row.occurrence_key === gate.proof.enclosing.occurrenceKey &&
              nativeSourceHash(found.producer) === nativeSourceHash(gate.producer)
            )
              return undefined;
          }
          return found;
        });
        if (!found) {
          requireAtlasOperation(actual === undefined, 'link-mismatch');
          return undefined;
        }
        // Even a zero-S refusal must pass the held S owner/source/absence read.
        const recovered = await readHeldAtlasOperationSettlementInternal(found.identity);
        if (recovered !== undefined) return recovered.response;
        installation.assertCurrent();
        return installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          const row = readAtlasOuterRow(tx, found.row.occurrence_key);
          requireAtlasOperation(row, 'link-mismatch');
          const seal = readAtlasSealedRefusalInTx(tx, found.producer, row);
          return { title: 'Atlas', output: seal.execution.output };
        });
      } finally {
        await installation.native.dispose();
      }
    },
    async executeAtlasToolOperation(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        return await installation.native.executeAgentAtlasTool(ctx, () => {
          installation.assertCurrent();
          ctx.abort.throwIfAborted();
          const ref = ctx.nativeTurnReference;
          requireAtlasOperation(
            ref?.originalRequestId &&
              ref.toolOccurrence &&
              ['atlas_edit', 'atlas_operation'].includes(ref.toolOccurrence.toolName),
            'current-tool-required',
          );
          return captureOriginalRequestBookend({
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
            toolOccurrence: ref.toolOccurrence,
          });
        });
      } finally {
        await installation.native.dispose();
      }
    },
    async readAtlasCapabilities(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const installation = heldAtlasInstallation();
      try {
        // Read capability from this actual accepted context's frozen controls.
        // This is exposure truth, not a new execution grant or variant policy.
        return await installation.held.runtime.adapter.transactionSyncQueued((tx) => {
          const ref = ctx.nativeTurnReference;
          requireAtlasOperation(
            ref?.originalRequestId && ref.toolOccurrence,
            'current-tool-required',
          );
          installation.held.runtime.owner.guard(tx);
          const operation = {
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
          };
          const original = captureNativeOriginalRequestRecord({
            ...operation,
            actor,
            toolOccurrence: ref.toolOccurrence,
          });
          original.assertCurrent();
          const conversationId = original.original.conversationId;
          const active = installation.held.activeTurns.get(conversationId);
          requireAtlasOperation(
            active?.requestId === operation.originalRequestId && !active.abort.aborted,
            'current-tool-required',
          );
          const row = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            conversationId,
            operation.originalRequestId,
          );
          const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
          requireAtlasOperation(
            isPlainObject(binding) &&
              isPlainObject(binding.authority) &&
              isPlainObject(binding.authority.revisions),
            'parent-binding-unavailable',
          );
          const revisions = binding.authority.revisions;
          const controlsText = revisions[TURN_CONTROLS_REVISION];
          requireAtlasOperation(typeof controlsText === 'string', 'parent-binding-unavailable');
          const controls: unknown = readTurnControls(controlsText, { projectPath });
          requireAtlasOperation(isPlainObject(controls), 'parent-binding-unavailable');
          const snapshot =
            revisions[OPERATION_REVISION] === undefined
              ? undefined
              : parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
          const h = installation.held;
          const manifest =
            h.toolVisibility.get(conversationId)?.selection ?? controls.toolManifest ?? [];
          requireAtlasOperation(Array.isArray(manifest), 'parent-binding-unavailable');
          const tools = manifest.map((tool: unknown) => {
            requireAtlasOperation(
              isPlainObject(tool) && typeof tool.id === 'string',
              'parent-binding-unavailable',
            );
            return tool.id;
          });
          const executor =
            h.rawToolExecute.get(conversationId) ?? h.toolExecute.get(conversationId);
          const consumer = executor !== undefined && hasAtlasChildConsumer(executor);
          const allowed = (toolId: 'atlas_edit' | 'atlas_operation') => {
            try {
              assertWorkbenchInheritedEffect(tx, h.runtime.authority, {
                ...operation,
                conversationId,
                workId: documentWorkIdentity().workId,
                actor,
                effect: {
                  taskId: operation.originalRequestId,
                  toolId,
                  targets: [{ domain: 'file', id: 'maps/atlas.json' }],
                },
              });
              return true;
            } catch (error) {
              if (
                error instanceof PiAdmissionAuthorityError &&
                error.code === 'policy-denied' &&
                ['workbench-discussion', 'workbench-revoked', 'workbench-scope-exceeded'].includes(
                  error.detail,
                )
              )
                return false;
              throw error;
            }
          };
          const writer =
            consumer &&
            tools.includes('atlas_operation') &&
            snapshot?.roles['atlas-authoring'] !== undefined &&
            allowed('atlas_operation');
          const edit =
            consumer &&
            tools.includes('atlas_edit') &&
            snapshot?.roles['atlas-design'] !== undefined &&
            allowed('atlas_edit');
          const availability = writer ? ('available' as const) : ('unavailable' as const);
          const reason = writer
            ? 'actual-frozen-atlas-operation-step'
            : 'current-selected-face-has-no-atlas-operation-step';
          return {
            tools,
            nativeEditing: edit ? ('available' as const) : ('unavailable' as const),
            nativeWriterEditing: edit ? ('available' as const) : ('unavailable' as const),
            operationGrantScope: 'tool:atlas_operation/all-five' as const,
            operations: {
              generate: { availability, reason },
              rebuild: { availability, reason },
              adopt: { availability, reason },
              undo: { availability, reason },
              redo: { availability, reason },
            },
          };
        });
      } finally {
        await installation.native.dispose();
      }
    },
    async readAtlasToolChange(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-agent-held-owner-required');
      const identity = documentWorkIdentity();
      const signal = AbortSignal.any([ctx.abort, characterGraphLifetime.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-agent-held-owner-changed');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertCurrent();
      const native = installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: { projectPath, signal, assertCurrent },
      });
      try {
        return await native.readRetainedAgentChange(ctx);
      } finally {
        native.dispose();
      }
    },
    async executeAtlasToolChange(ctx) {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-agent-held-owner-required');
      const identity = documentWorkIdentity();
      const signal = AbortSignal.any([ctx.abort, characterGraphLifetime.signal]);
      const assertCurrent = () => {
        signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-agent-held-owner-changed');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertCurrent();
      const native = installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: { projectPath, signal, assertCurrent },
      });
      try {
        return await native.executeAgentChange(ctx, () => {
          assertCurrent();
          const ref = ctx.nativeTurnReference;
          if (!ref?.originalRequestId || ref.toolOccurrence?.toolName !== 'atlas_edit')
            throw new Error('native-atlas-agent-current-tool-required');
          const original = captureOriginalRequestBookend({
            projectPath,
            sessionId: ref.sessionId ?? ctx.sessionId,
            originalRequestId: ref.originalRequestId,
            toolOccurrence: ref.toolOccurrence,
          });
          assertCurrent();
          return original;
        });
      } finally {
        native.dispose();
      }
    },
    async installAtlas(input) {
      assertProject(input.capture.projectPath);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const held = await ensureHost();
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const identity = documentWorkIdentity();
      if (input.projectId !== identity.registryId) throw new Error('atlas-project-mismatch');
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity, true);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const captured = input.capture;
      const signal = captured.signal
        ? AbortSignal.any([captured.signal, characterGraphLifetime.signal])
        : characterGraphLifetime.signal;
      const capture = {
        projectPath: captured.projectPath,
        signal,
        renewOwner: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity, true);
        },
        assertCurrent: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        },
      };
      capture.assertCurrent();
      return installAtlasNativeHost({
        ...input,
        capture,
        runtime: held.runtime,
        actor,
        context: held.context,
      });
    },
    async installCharacterGraph(input) {
      assertProject(input.capture.projectPath);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const held = await ensureHost();
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const identity = documentWorkIdentity();
      if (input.projectId !== identity.registryId)
        throw new Error('character-graph-project-mismatch');
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity, true);
      input.capture.signal?.throwIfAborted();
      input.capture.assertCurrent();
      const captured = input.capture;
      const signal = captured.signal
        ? AbortSignal.any([captured.signal, characterGraphLifetime.signal])
        : characterGraphLifetime.signal;
      const capture = {
        projectPath: captured.projectPath,
        signal,
        renewOwner: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity, true);
        },
        assertCurrent: () => {
          signal.throwIfAborted();
          captured.assertCurrent();
          if (mutable.closing || mutable.restoreOwner)
            throw new Error('native-project-host-closed');
          assertProjectRestoreAdmissionOpen(projectPath);
          assertDocumentOwnerCurrent(held, identity);
        },
      };
      capture.assertCurrent();
      // biome-ignore format: keep port dispatch within god-file line budget
      const installCharGraph = getPiDurableHostPorts().characterGraph?.installCharacterGraphNativeHost as typeof InstallCharacterGraphNativeHostFn | undefined;
      if (typeof installCharGraph !== 'function')
        throw new Error(
          'core-port-unregistered:piDurableHostPorts.characterGraph.installCharacterGraphNativeHost',
        );
      return installCharGraph({
        ...input,
        capture,
        runtime: held.runtime,
        actor,
        context: held.context,
        readAcceptedPublication: (selector, original, finalRead) =>
          readSourceUpdatePublication(
            selector,
            finalRead,
            {
              source: 'user',
              signal: original.signal,
              assertCurrent: async () => {
                capture.assertCurrent();
                await original.assertCurrent();
              },
            },
            original.work,
          ),
      });
    },
    async ensureImageOperationApi(caller) {
      qualifyImageCaller(caller);
      const held = await ensureHost();
      const { identity, assertHeld } = qualifyImageOwner(held, caller);
      // biome-ignore format: keep port dispatch within god-file line budget
      const installImgOp = () => { const fn = getPiDurableHostPorts().imageOperation?.installImageOperationProject as typeof InstallImageOperationProjectFn | undefined; if (typeof fn !== 'function') throw new Error('core-port-unregistered:piDurableHostPorts.imageOperation.installImageOperationProject'); return fn({ runtime: held.runtime, actor, projectPath, novelId: identity.workId, registryId: identity.registryId, context: held.context, assertCurrent: assertHeld }); };
      held.imageOperations ??= installImgOp();
      return held.imageOperations.forCaller(caller);
    },
    heldImageOperationApi(caller) {
      const held = mutable.state;
      if (held === undefined) throw new Error('image-operation-held-owner-unavailable');
      const { identity, assertHeld } = qualifyImageOwner(held, caller);
      // biome-ignore format: keep port dispatch within god-file line budget
      const installImgOp = () => { const fn = getPiDurableHostPorts().imageOperation?.installImageOperationProject as typeof InstallImageOperationProjectFn | undefined; if (typeof fn !== 'function') throw new Error('core-port-unregistered:piDurableHostPorts.imageOperation.installImageOperationProject'); return fn({ runtime: held.runtime, actor, projectPath, novelId: identity.workId, registryId: identity.registryId, context: held.context, assertCurrent: assertHeld }); };
      held.imageOperations ??= installImgOp();
      return held.imageOperations.forCaller(caller);
    },
    registerDocumentParser,
    admitDocumentParserStateRead,
    getDocumentParseIndexResources,
    documentParseIndexRead,
    captureOriginalRequestBookend,
    captureOriginalRequestBookendQueued,
    captureOriginalRequestParentQueued,
    readAuthorSourceUpdatePublication: (input, context, captureFinalRead) =>
      readSourceUpdatePublication(
        input,
        (assertCurrent) => captureFinalRead?.(assertCurrent),
        context,
      ),
    async readAtlasSourceUpdatePublication(selector, original, finalRead) {
      original.signal.throwIfAborted();
      const held = mutable.state;
      if (!held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-publication-held-owner-unavailable');
      const identity = documentWorkIdentity();
      const assertHeld = () => {
        original.signal.throwIfAborted();
        if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
          throw new Error('native-atlas-publication-held-owner-unavailable');
        assertProjectRestoreAdmissionOpen(projectPath);
        assertDocumentOwnerCurrent(held, identity);
      };
      assertHeld();
      const publication = await readSourceUpdatePublication(
        selector,
        (assertCurrent, assertSourcesCurrent) => {
          assertHeld();
          finalRead(
            () => {
              assertHeld();
              assertCurrent();
              assertHeld();
            },
            () => {
              assertHeld();
              assertSourcesCurrent();
              assertHeld();
            },
          );
        },
        {
          source: 'user',
          signal: original.signal,
          assertCurrent: async () => {
            assertHeld();
            await original.assertCurrent();
            assertHeld();
          },
        },
        original.work,
      );
      assertHeld();
      await original.assertCurrent();
      assertHeld();
      return publication;
    },
    ports,
    mcp,
    withCurrentRecallReadSet,
    currentRecallReadSetOwner,
    async ensureLocalSessionConversation(input, assertCurrent = () => {}) {
      assertProject(input.projectPath);
      if (!input.sessionId || input.sessionId.length > 256)
        throw new Error('workbench-local-session-invalid');
      assertCurrent();
      const prior = localSessionInitializations.get(input.sessionId);
      if (prior) {
        const result = await prior;
        assertCurrent();
        return result;
      }
      const pending = (async () => {
        const host = await ensureHost();
        const validate = async () => {
          assertCurrent();
          await ensureHost();
          await host.runtime.adapter.transactionSyncQueued((tx) => {
            const latch = tx.getSync<{ latched: number }>(
              'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
            );
            if (!latch || latch.latched)
              throw new Error('workbench-local-session-admission-sealed');
            const mappings = tx.allSync<{
              project_path: string;
              map_kind: string;
              conversation_id: string;
            }>(
              'SELECT project_path,map_kind,conversation_id FROM closure_pi_session_map WHERE business_id=?',
              input.sessionId,
            );
            if (
              mappings.length > 1 ||
              mappings.some((row) => row.project_path !== projectPath || row.map_kind !== 'session')
            ) {
              throw new Error('workbench-local-session-map-conflict');
            }
          });
          assertCurrent();
        };
        await validate();
        const conversation = await resolveConversation(host, 'session', input.sessionId);
        await validate();
        const mapped = await readMappedConversationId(host, 'session', input.sessionId);
        assertCurrent();
        if (mapped !== String(conversation.id))
          throw new Error('workbench-local-session-map-conflict');
        return { projectPath, sessionId: input.sessionId, conversationId: String(conversation.id) };
      })();
      localSessionInitializations.set(input.sessionId, pending);
      try {
        return await pending;
      } finally {
        if (localSessionInitializations.get(input.sessionId) === pending)
          localSessionInitializations.delete(input.sessionId);
      }
    },
    readSessionPresentationHistory: (input) =>
      normalizeProjectKey(input.projectPath) === normalizeProjectKey(projectPath)
        ? readSessionPresentationHistory({ ...input, projectPath })
        : Promise.resolve({ status: 'error', error: 'native-presentation-project-mismatch' }),
    ensureAuthorApplicationLane: async (): Promise<ClosureAuthorApplicationLane> => {
      if (options.authorApplication === undefined)
        throw new Error('author application lane not enabled');
      await ensureHost();
      const lane = authorApplicationLaneFor(projectPath);
      if (!lane) throw new Error('author application lane unavailable');
      return lane;
    },
    get authorApplication(): ClosureAuthorApplicationLane | undefined {
      return authorApplicationLaneFor(projectPath);
    },
    drainForRestore: async (owner) => {
      if (
        owner.projectPath !== projectPath ||
        (mutable.restoreOwner && mutable.restoreOwner !== owner)
      )
        throw new Error('native-restore-owner-conflict');
      mutable.restoreOwner = owner;
      characterGraphLifetime.abort(new Error('native-project-restore-sealed'));
      for (const controller of [
        ...enhancedGoalControllers.values(),
        ...enhancedGoalContinuationControllers.values(),
      ])
        controller.abort(new Error('native-project-restore-sealed'));
      enhancedDecisionLifetime.abort(new Error('native-project-restore-sealed'));
      await Promise.all([...enhancedActivities]);
      await drainSdkNwm();
      await drainDocumentParser();
      const host = mutable.state ?? (mutable.opening ? await mutable.opening : undefined);
      if (!host) return;
      if (host.closed || mutable.closing) throw new Error('native-restore-host-closing');
      const latch = await host.runtime.adapter.get<{ latched: number; reason: string | null }>(
        'SELECT latched,reason FROM closure_pi_admission_latch WHERE singleton=1',
      );
      if (latch?.latched && latch.reason !== owner.latchReason)
        throw new Error('native-restore-foreign-latch');
      host.runtime.services.latchAdmission(owner.latchReason);
      await invalidateWorkbenchRestoreOwners(
        host.runtime.adapter,
        host.runtime.authority,
        projectPath,
      );
      const turns = [...host.activeTurns.entries()];
      for (const [id] of turns) {
        const conversation = await host.runtime.harness.conversation(
          Number(id) as ConversationId,
          host.context,
        );
        if (conversation) await conversation.abort(host.context, { background: true });
      }
      const tasks = await host.runtime.harness.inspect(host.context);
      for (const task of tasks.tasks)
        await host.runtime.harness.abortTask(task.record.id, host.context);
      const results = await Promise.allSettled(
        [
          ...turns.map(([, token]) => token.settled),
          ...sourceUpdateAdmissions.values(),
          ...sourceUpdateExecutions.values(),
          ...sourceUpdateReconciliations.values(),
        ].map((value) =>
          value && 'promise' in value ? (value.promise ?? Promise.resolve()) : value,
        ),
      );
      const errors = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      const cleanupFailures = results.flatMap((result) =>
        result.status === 'fulfilled' &&
        result.value &&
        'error' in result.value &&
        result.value.error !== undefined
          ? [result.value.error]
          : [],
      );
      if (errors.length || cleanupFailures.length)
        throw new AggregateError(
          [...errors.map((result) => result.reason), ...cleanupFailures],
          'native-restore-drain-failed',
        );
      await Promise.all([...host.cardRunCommandLocks.values()]);
      await host.runtime.harness.waitForIdle(host.context);
      assertNativeRestoreStoreQuiescent(projectPath);
    },
    invalidateForSourceRestore: async () => {
      characterGraphLifetime.abort(new Error('native-project-restore-sealed'));
      await drainSdkNwm();
      return mutable.state && !mutable.state.closed
        ? invalidateWorkbenchRestoreOwners(
            mutable.state.runtime.adapter,
            mutable.state.runtime.authority,
            projectPath,
          )
        : invalidateDormantWorkbenchRestoreOwners(projectPath);
    },
    close: () => {
      if (mutable.closing) return mutable.closing;
      mutable.documentParserIntakeClosed = true;
      for (const controller of [
        characterGraphLifetime,
        ...enhancedGoalControllers.values(),
        ...enhancedGoalContinuationControllers.values(),
        enhancedDecisionLifetime,
      ])
        controller.abort(new Error('native-project-host-closed'));
      chapterCancellationCaptures.clear();
      const checks = liveNativeChapterChainChecks.get(normalizedHostProjectKey);
      checks?.delete(isParentChainLiveInHost);
      if (checks?.size === 0) liveNativeChapterChainChecks.delete(normalizedHostProjectKey);
      mutable.closing = (async () => {
        await Promise.all([...enhancedActivities]);
        await drainSdkNwm();
        await drainDocumentParser();
        const host = mutable.state ?? (mutable.opening ? await mutable.opening : undefined);
        if (!host) return;
        host.closed = true;
        const errors: unknown[] = [];
        if (host.mcpService !== undefined) {
          try {
            await host.mcpService.close();
          } catch (error) {
            errors.push(error);
          } finally {
            host.mcpExtensions.clear();
          }
        }
        try {
          await host.runtime.close();
        } catch (error) {
          errors.push(error);
        } finally {
          enhancedConversationHooks.get(host)?.();
          enhancedConversationHooks.delete(host);
          (await enhancedConversations.get(host))?.release();
          enhancedConversations.delete(host);
          enhancedConversationIntakes.clear();
          enhancedPreflightConversations.clear();
          enhancedForceEffectiveRefs.clear();
        }
        if (errors.length) throw new AggregateError(errors, 'native runtime strict close failed');
        releaseDocumentParserResources();
      })();
      return mutable.closing;
    },
  };
  const releaseDocumentParserResources = (): void => {
    for (const delivery of documentToolDeliveries.values()) delivery.release();
    documentToolDeliveries.clear();
    mutable.documentParserRegistration?.();
    mutable.documentParserRegistration = undefined;
    mutable.documentParserAssertCurrent = undefined;
    mutable.documentParserReadAdmission = undefined;
  };
  let unexpectedCloseListener: ((error: unknown) => void) | undefined;
  k.late.onRuntimeUnexpectedClose = (error) => {
    if (unexpectedCloseListener !== undefined) unexpectedCloseListener(error);
    else void host.close().catch(() => undefined);
  };
  registerDialogueHostLifecycleControl(host, {
    isUnavailable: () =>
      Boolean(mutable.closing || mutable.runtimeFailed || mutable.state?.closed) ||
      (mutable.state !== undefined && isClosurePiRuntimeAdapterClosed(mutable.state.runtime)),
    getFailureError: () => mutable.runtimeFailureError,
    releaseAfterEviction: releaseDocumentParserResources,
    setUnexpectedCloseListener: (listener) => {
      unexpectedCloseListener = listener;
      if (listener && mutable.runtimeFailed && !mutable.closing)
        queueMicrotask(() => !mutable.closing && listener(mutable.runtimeFailureError));
    },
  });
  return host;
}
