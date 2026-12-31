import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  authorApplicationLaneFor,
  type ClosureAuthorApplicationLane,
} from '../../../researchAuthor';
import { isClosurePiRuntimeAdapterClosed } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { assertNativeRestoreStoreQuiescent } from '../../nativeRestoreMaintenance';
import { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
import {
  invalidateDormantWorkbenchRestoreOwners,
  invalidateWorkbenchRestoreOwners,
} from '../../workbenchRestore';
import { registerDialogueHostLifecycleControl } from '../kernel/kernelState';
import { liveNativeChapterChainChecks, liveNativeChapterClaimChecks } from '../types/ownerGuards';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { ClosureDialogueHost } from '../types/publicContracts';
import { createMcpLaneAndRetainEnhancedPorts, type HostFacadeDeps } from './mcpLaneService';
import { createFacadeSdkNwmAndAtlasMethods } from './hostFacadeSdkNwmAndAtlas';
import { createFacadeAtlasToolOpsMethods } from './hostFacadeAtlasToolOps';
import { createFacadeAtlasInstallAndReadMethods } from './hostFacadeAtlasInstallAndReads';

export function createHostFacadeAndMcp(deps: HostFacadeDeps): ClosureDialogueHost {
  const k = deps.kernel;
  const {
    assertProject,
    characterGraphLifetime,
    documentToolDeliveries,
    drainSdkNwm,
    enhancedPreflightConversations,
    ensureHost,
    localSessionInitializations,
    mutable,
    options,
    projectPath,
    readMappedConversationId,
    resolveConversation,
    sourceUpdateAdmissions,
    sourceUpdateExecutions,
    sourceUpdateReconciliations,
  } = deps.kernel;
  const {
    chapterCancellationCaptures,
    enhancedActivities,
    enhancedConversationHooks,
    enhancedConversationIntakes,
    enhancedConversations,
    enhancedDecisionLifetime,
    enhancedForceEffectiveRefs,
    enhancedGoalContinuationControllers,
    enhancedGoalControllers,
    hasActiveChapterClaimInHost,
    isParentChainLiveInHost,
    normalizedHostProjectKey,
  } = deps.enhanced;
  const { drainDocumentParser } = deps.tools;
  const { currentRecallReadSetOwner, withCurrentRecallReadSet } = deps.workflow;
  const { ports } = deps;
  const mcp = createMcpLaneAndRetainEnhancedPorts(deps);
  const sdkNwmAndAtlas = createFacadeSdkNwmAndAtlasMethods(deps);
  const atlasToolOps = createFacadeAtlasToolOpsMethods(deps);
  const atlasInstallAndReads = createFacadeAtlasInstallAndReadMethods(deps);

  const host: ClosureDialogueHost = {
    ...sdkNwmAndAtlas,
    ...atlasToolOps,
    ...atlasInstallAndReads,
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
    async reconcileOrphanedChapterCheckpoints(parentSessionId) {
      const hostState = await ensureHost();
      if (!k.late.reconcileOrphanedChapterCheckpointsInTx) return 0;
      return hostState.runtime.adapter.transactionSyncQueued((tx) =>
        k.late.reconcileOrphanedChapterCheckpointsInTx!(tx, parentSessionId),
      );
    },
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
      const claimChecks = liveNativeChapterClaimChecks.get(normalizedHostProjectKey);
      claimChecks?.delete(hasActiveChapterClaimInHost);
      if (claimChecks?.size === 0) liveNativeChapterClaimChecks.delete(normalizedHostProjectKey);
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
