import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BrowserWindow } from 'electron';
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  selectSessionTitleModel,
  setAgyBridgeModeResolver,
  setBridgeTurnFn,
  setContextPolicyProvider,
  setDefaultChapterChainPostWriteMode,
  setExecuteToolFn,
  setGenerateTextFn,
  setLeaderPersonaProvider,
  setModelPoolCatalogResolver,
  setModelPoolResolver,
  setSessionTitleModelResolver,
  setTaskSlotResolver,
  withProjectPersistenceAdmission,
  type ExecuteToolFn,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { isCliProtocol, type ModelRef } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readTaskModelPools, readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import { readUserPreferencesFromDisk } from '../../config/userPreferencesStore';
import {
  assertNotShowcaseSandboxBilling,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { withRetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  liveStudioDraftMirror,
  readLockedStylePackSummaryForProject,
} from '../../imageStudio/liveStudioDraftMirror';
import { getLogger } from '@closure/shell-core/logger';
import { runWithGuardedChatObservers } from '@closure/shell-core/model/runPhaseContext';
import {
  prepareOriginalVisionImage,
  prepareVisionImage,
} from '@closure/media-research/research/visionAnalysis';
import { installAntigravityCliAdapter } from '../../runtime/cliBridge/antigravityAdapter';
import { installClaudeCodeCliAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/claudeCode/adapter';
import { readCliBridgeConsent } from '@closure/pi-runtime-host/runtime/cliBridge/consent';
import {
  getCliProviderAdapter,
  qualifyCliExecution,
} from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { installStyleRevisionPairsChainArtifactInjector } from '../../runtime/cocreationRuntimeHooks';
import { resolveNativeModelRefForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import * as localPolicy from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  enrichSlotAssignment,
  resolveModel,
} from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { createNativeChapterSourceValidator } from '../../runtime/nativeChapterSourceReceipt';
import { prepareOrdinaryAuthorRunPlan } from '../../runtime/piDurable/dialogueHostRegistry';
import {
  extractOneShotPayload,
  oneShotResultToTextResponse,
  runRoutedNativePreparationOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { installAgentImagePartsCore } from '../agentImageParts';
import { installAgentIncidentBridge } from '../agentIncidentBridge';
import {
  createAgyBridgeLaneModeResolver,
  createAgyBridgeTurnProduction,
  agyBridgeProductionDeps,
} from '../agyBridgeIpc';
import { registerCodexLoginIpc } from '../codexLoginIpc';
import {
  buildProjectWorkStateSummary,
  resolveOrLoadSessionForWakeupWithRuntime,
} from '../projectWorkStateSummary';
import { handleToolExecute } from '../toolExecution';
import { resolveProjectEffectiveLeaderPersona } from '../toolHandlers/writingRulesAndBatchHandlers';
import { installWorldSimV2ChainArtifactInjector } from '../worldSimV2Ipc';
import { noteBgChildRuntimeEvent } from './bgRunReconciler';
import {
  installTextAgentDegradationEventFace,
  logBridgeNotice,
  sendStreamEventIfAlive,
} from './degradationFace';
import {
  acquireProjectRun,
  getAgentRuntime,
  hasActiveStreamAbortController,
  isProjectLeaderRunActive,
  registerStreamAbortController,
  setAgentRuntimeInternal,
  unregisterStreamAbortController,
} from './runLeaseRegistry';
import { createBackgroundRerankIdentity, createGenerateTextImpl } from './generateTextAdapter';
import { buildNativeDialoguePorts } from './nativeDialogueWiring';
import { createWorldBackfillPorts } from './worldBackfillWiring';

const logger = getLogger();

export function initWorkflowRuntime(getWin: () => BrowserWindow | null): {
  runtime: WorkflowRuntime;
  resolveExternalTurnMode: NonNullable<
    import('@closure/shared-contracts').NativeDialoguePorts['resolveExternalTurnMode']
  >;
} {
  setGenerateTextFn(createGenerateTextImpl());

  const agyBridgeDeps = agyBridgeProductionDeps({ agentRuntime: getAgentRuntime, getWin });
  installAntigravityCliAdapter(agyBridgeDeps);
  registerCodexLoginIpc();
  installClaudeCodeCliAdapter();
  setAgyBridgeModeResolver(createAgyBridgeLaneModeResolver(agyBridgeDeps));
  setBridgeTurnFn(createAgyBridgeTurnProduction(agyBridgeDeps));
  installTextAgentDegradationEventFace(notifyUI);

  installAgentImagePartsCore({
    prepareImage: prepareVisionImage,
    prepareOriginalImage: prepareOriginalVisionImage,
    resolveModelRef: resolveModel,
    readModelConfig: readModelConfigFromDisk,
    nativeRelay: async (input) => {
      const payload = extractOneShotPayload(input.request);
      if (payload === undefined)
        throw new ProtocolNotImplementedError('native image relay: request-shape-unsupported');
      return oneShotResultToTextResponse(
        await runRoutedNativePreparationOneShot({
          projectPath: input.projectPath,
          source: 'vision-relay',
          invocationKey: `${input.witness.conversationId}:${input.witness.taskId}:image:${input.imageHash}:target:${JSON.stringify(input.targetRef)}`,
          witness: input.witness,
          attempt: 1,
          systemPrompt: payload.system,
          userContent: payload.user,
          abort: input.signal,
        }),
      );
    },
    notifyRelayProgress: (progress) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w || w.isDestroyed?.() || !w.webContents || w.webContents.isDestroyed?.()) continue;
        try {
          w.webContents.send('image-relay-progress', progress);
        } catch {}
      }
    },
  });

  setTaskSlotResolver((slot) => enrichSlotAssignment(readTaskModelSlots()?.[slot]));
  setSessionTitleModelResolver(() => {
    try {
      const config = readModelConfigFromDisk();
      const slots = readTaskModelSlots();
      const fallbackRefs: ModelRef[] = [];
      for (const key of config.keys) {
        if (key.decision || isCliProtocol(key.protocol)) continue;
        for (const model of key.models) {
          if (model.enabled !== false && model.capability === 'text') {
            fallbackRefs.push({ keyId: key.id, modelId: model.id });
          }
        }
      }
      return selectSessionTitleModel({
        resolveSlot: (slot) => slots?.[slot],
        resolveModelMeta: (ref) => {
          try {
            const resolved = resolveModel(ref, config);
            return {
              keyId: resolved.keyId,
              modelId: resolved.modelId,
              protocol: resolved.protocol,
              capability: resolved.capability,
              enabled: true,
            };
          } catch {
            return undefined;
          }
        },
        fallbackRefs,
      });
    } catch {
      return undefined;
    }
  });
  setModelPoolResolver((name) => readTaskModelPools()?.[name]);
  setModelPoolCatalogResolver(() => readTaskModelPools());
  setContextPolicyProvider(() => readUserPreferencesFromDisk().contextCompaction);
  const initialDefaultPostWriteMode = readUserPreferencesFromDisk().defaultPostWriteMode;
  if (
    initialDefaultPostWriteMode === 'full_5axis' ||
    initialDefaultPostWriteMode === 'compact_budgeted'
  ) {
    setDefaultChapterChainPostWriteMode(initialDefaultPostWriteMode);
  }
  setLeaderPersonaProvider((ctx) => resolveProjectEffectiveLeaderPersona(ctx?.projectPath));

  const executeToolImpl: ExecuteToolFn = async (toolId, params, ctx) =>
    handleToolExecute({
      toolId,
      params: params as Record<string, unknown>,
      projectDir: ctx.projectDir,
      sessionId: ctx.sessionId,
      abort: ctx.abort,
      ...(ctx.nativeTurnReference !== undefined
        ? { nativeTurnReference: ctx.nativeTurnReference }
        : {}),
      ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
    });
  setExecuteToolFn(executeToolImpl);
  registerBuiltinTools();
  void import('@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates')
    .then(({ installDefaultHermesExpertSecurityScanner }) => {
      installDefaultHermesExpertSecurityScanner();
    })
    .catch(() => {});

  const { planWorldBackfill, publishWorldGeneration } = createWorldBackfillPorts(getAgentRuntime);
  const { nativeDialogueWithDefaults, resolveExternalTurnMode } = buildNativeDialoguePorts({
    agyBridgeDeps,
    planWorldBackfill,
  });

  const runtime = createWorkflowRuntime({
    nativeDialogue: nativeDialogueWithDefaults,
    planWorldBackfill,
    publishWorldGeneration,
    runLeaderEventTurn: async ({
      sessionId,
      projectPath: rawProjectPath,
      kind,
      abortController,
      sendEvent,
      executeStream,
    }) => {
      const candidateProjectPath =
        typeof rawProjectPath === 'string' && rawProjectPath.trim()
          ? rawProjectPath
          : runtime.getSession(sessionId)?.projectPath;
      const resolvedProjectPath =
        typeof candidateProjectPath === 'string' && candidateProjectPath.trim()
          ? candidateProjectPath
          : undefined;
      assertNotShowcaseSandboxBilling({ projectPath: resolvedProjectPath });
      let gateRelease: (() => void) | null = null;
      if (resolvedProjectPath) {
        const gate = acquireProjectRun(resolvedProjectPath, sessionId);
        if (!gate.ok) {
          logger.info(
            { projectPath: resolvedProjectPath, sessionId, kind, heldBy: gate.held.sessionId },
            'leader event turn deferred: another run active in this project',
          );
          throw new Error(`project_run_active|heldBy=${gate.held.sessionId}`);
        }
        gateRelease = gate.release;
      }
      registerStreamAbortController(sessionId, abortController);
      let leaderTerminalSent = false;
      try {
        const execute = async () => {
          const ordinaryRunPlan =
            resolvedProjectPath !== undefined
              ? prepareOrdinaryAuthorRunPlan(resolvedProjectPath)
              : undefined;
          const backgroundRerankIdentity = createBackgroundRerankIdentity({
            projectPath: resolvedProjectPath,
            requestId: `leader-event:${kind}:${sessionId}`,
            logicalQueryId: `leader-event:${kind}:${sessionId}`,
            signal: abortController.signal,
          });
          await runWithGuardedChatObservers(
            {
              targetId: sessionId,
              signal: abortController.signal,
              isTerminated: () => leaderTerminalSent,
              sendEvent,
            },
            () =>
              withRetrievalQuerySession(
                () =>
                  executeStream({
                    ...(ordinaryRunPlan !== undefined ? { runPlan: ordinaryRunPlan } : {}),
                    abortSignal: abortController.signal,
                  }),
                backgroundRerankIdentity,
              ),
          );
        };
        if (resolvedProjectPath)
          await withProjectPersistenceAdmission(resolvedProjectPath, execute);
        else await execute();
      } finally {
        leaderTerminalSent = true;
        gateRelease?.();
        unregisterStreamAbortController(sessionId, abortController);
      }
    },
    listStaleChapters: async (projPath) => {
      try {
        const { listStaleChaptersForProject } = await import('../closureChainIpc');
        return typeof listStaleChaptersForProject === 'function'
          ? await listStaleChaptersForProject(projPath)
          : [];
      } catch {
        return [];
      }
    },
    getLiveStudioDraftSummary: (projPath) => {
      try {
        const snapshot = liveStudioDraftMirror.getSnapshot(projPath);
        const tabCount = snapshot?.tabs.length ?? 0;
        const activeTab =
          snapshot?.tabs.find((t) => t.tabId === snapshot.activeTabId) ?? snapshot?.tabs[0];
        let lockedStylePackName: string | undefined;
        try {
          lockedStylePackName = readLockedStylePackSummaryForProject(
            projPath,
            resolveProjectEffectiveRatingTrack(projPath).allowAdult,
          )?.name;
        } catch {}
        if (tabCount === 0 && !lockedStylePackName) return null;
        return {
          tabCount,
          ...(activeTab?.title ? { activeTabTitle: activeTab.title } : {}),
          ...(lockedStylePackName ? { lockedStylePackName } : {}),
        };
      } catch {
        return null;
      }
    },
    getLiveInquiryTreeSummary: async (projPath) => {
      try {
        if (!projPath?.trim() || isShowcaseSandboxTarget({ projectDir: projPath })) return null;
        const [graphMod, treeMod, readMod] = await Promise.all([
          import('../../runtime/deepInquiry/inquiryGraphV20'),
          import('@closure/creative-domains/runtime/deepInquiry/livingGapTree'),
          import('../../runtime/deepInquiry/readingEngine'),
        ]);
        const snapshots = graphMod.listActiveLivingGapTreesForProject({
          projectPath: projPath,
          maxRuns: 3,
        });
        const reading = readMod.projectActiveReadingGraphSnapshot(projPath);
        const hasReading = reading.summaryLines.length > 0;
        if (snapshots.length === 0 && !hasReading) return null;
        return {
          activeRunCount: snapshots.length,
          runs: snapshots.map((snap) => treeMod.projectLivingGapTreeBriefForLeader(snap)),
          ...(hasReading
            ? {
                readingGraph: {
                  totalSessions: reading.totalSessions,
                  totalTurns: reading.totalTurns,
                  summaryLines: reading.summaryLines.slice(0, 4),
                },
              }
            : {}),
        };
      } catch {
        return null;
      }
    },
    getProjectWorkStateSummary: (projPath, currentSessionId) =>
      buildProjectWorkStateSummary(projPath, currentSessionId, {
        listSessions: (p) => runtime.listSessions(p).sessions,
        getRunState: (sid) => runtime.getRunState(sid),
        hasActiveStream: hasActiveStreamAbortController,
      }),
    resolveOrLoadSessionForWakeup: (targetSessionId, projPath) =>
      resolveOrLoadSessionForWakeupWithRuntime(runtime, targetSessionId, projPath),
    onRuntimeEvent: (sessionId, event) => {
      try {
        if (event.type === 'bridge-notice') logBridgeNotice(sessionId, event.data);
        const session = runtime.getSession(sessionId);
        const projectPath = session?.projectPath;
        noteBgChildRuntimeEvent(sessionId, event, session);
        sendStreamEventIfAlive(getWin, {
          ...event,
          sessionId,
          projectPath,
          ...(session?.sessionRole ? { sessionRole: session.sessionRole } : {}),
        });
      } catch {
        // Window may have been closed
      }
    },
  });
  setAgentRuntimeInternal(runtime);
  installWorldSimV2ChainArtifactInjector(runtime);
  installStyleRevisionPairsChainArtifactInjector(runtime);
  installAgentIncidentBridge({
    getRuntime: () => runtime,
    isProjectLeaderRunActive,
    emitStreamEvent: (payload) => sendStreamEventIfAlive(getWin, payload),
  });
  return { runtime, resolveExternalTurnMode };
}
