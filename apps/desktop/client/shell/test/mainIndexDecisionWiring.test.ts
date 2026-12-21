import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaOwner,
  LocalLlamaRegistration,
} from '../main/model/localLlama/owner';
import type {
  H2oResourceService,
  H2oResourceServiceOptions,
} from '../main/model/localLlama/h2oResourceService';
import type {
  OpenRouterService,
  ProductionOpenRouterOptions,
} from '../main/auth/openrouter/service';
import type {
  OptionalDecisionLocalRuntimeHandle,
  OptionalDecisionLocalRuntimeSource,
} from '../main/model/optionalDecisionRunner';

type Gate = { promise: Promise<void>; resolve(): void; reject(err: Error): void };

function deferred(): Gate {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const harness = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const tempRoot = fs.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-main-s6-wiring-'));
  const userDataDir = pathMod.join(tempRoot, 'user-data');
  fs.mkdirSync(pathMod.join(tempRoot, 'skills'), { recursive: true });
  fs.mkdirSync(userDataDir, { recursive: true });

  const { createLocalResources } = await import('../main/runtime/localResources');
  const sharedLocalResources = createLocalResources();

  const events: string[] = [];
  const listeners = new Map<string, (...args: unknown[]) => void>();

  const state = {
    startup: undefined as Promise<unknown> | undefined,
    userDataDir,
    modelDir: pathMod.join(tempRoot, 'model-dir'),
    llamaSupplied: false,
    h2oRuntime: undefined as LocalLlamaDecisionRuntime | undefined,
    h2oRegistration: undefined as LocalLlamaRegistration | undefined,
    h2oThrowOnCreate: false,
    openRouterThrowOnCreate: false,
    h2oCloseGate: undefined as Gate | undefined,
    openRouterCancelGate: undefined as Gate | undefined,
  };

  const embeddingCore = {
    sharedLocalResources,
    restoreStartup: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    stopAdmission: vi.fn(() => {
      events.push('embedding.stop');
    }),
    prepareQuit: vi.fn(async () => {
      events.push('embedding.prepareQuit');
    }),
    finishQuit: vi.fn(async () => {
      events.push('embedding.finishQuit');
    }),
    ensureLoadedForCall: vi.fn(async () => true),
    sweepStaleArtifactDebris: vi.fn(async () => ({ removed: [], skipped: [] })),
  };

  const rerankerService = {
    currentProvider: undefined as unknown,
    getCallableProvider: vi.fn(() => rerankerService.currentProvider),
    sweepStaleArtifactDebris: vi.fn(async () => ({ removed: [], skipped: [] })),
    close: vi.fn(async () => {
      events.push('reranker.close');
    }),
  };

  const fallbackLlamaOwner = {
    open: vi.fn(async () => {
      events.push('llamaOwner.open');
    }),
    stopAdmission: vi.fn(() => {
      events.push('llamaOwner.stop');
    }),
    close: vi.fn(async () => {
      events.push('llamaOwner.close');
    }),
    assertSelection: vi.fn(),
    runDecision: vi.fn(),
  };

  const h2oServiceStub = {
    getDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getTrackedDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getColdStartDecisionRuntime: vi.fn(() => state.h2oRuntime),
    getActiveRegistration: vi.fn(() => state.h2oRegistration),
    ensureLoadedForCall: vi.fn(async () =>
      state.h2oRuntime && state.h2oRegistration
        ? { runtime: state.h2oRuntime, registration: state.h2oRegistration }
        : undefined,
    ),
    isDownloadActive: vi.fn(() => false),
    close: vi.fn(async () => {
      events.push('h2o.close.start');
      await state.h2oCloseGate?.promise;
      events.push('h2o.close.done');
    }),
    getStatus: vi.fn(),
    download: vi.fn(),
    cancelDownload: vi.fn(),
    load: vi.fn(),
    unload: vi.fn(),
    bindDefault: vi.fn(),
    subscribeProgress: vi.fn(() => () => {}),
  };

  const openRouterServiceStub = {
    getSnapshot: vi.fn(),
    signIn: vi.fn(),
    cancelSignIn: vi.fn(async () => {
      events.push('openrouter.cancelSignIn.start');
      await state.openRouterCancelGate?.promise;
      events.push('openrouter.cancelSignIn.done');
      return { ok: true };
    }),
    signOut: vi.fn(),
    listDecisionModels: vi.fn(),
    syncConnection: vi.fn(),
    cancelOwner: vi.fn(),
    forOwner: vi.fn(),
  };

  return {
    tempRoot,
    sharedLocalResources,
    events,
    listeners,
    state,
    embeddingCore,
    rerankerService,
    fallbackLlamaOwner,
    h2oServiceStub,
    openRouterServiceStub,
    readModelConfigFromDisk: vi.fn<() => ModelConfig>(() => ({
      keys: [{ id: 'k1', name: 'K1', protocol: 'openai-compatible', models: [] }],
    })),
    updateModelConfigFromMain: vi.fn<(mutator: (cur: ModelConfig) => ModelConfig) => ModelConfig>(
      (mutator) => mutator({ keys: [] }),
    ),
    getModelDir: vi.fn(() => state.modelDir),
    createH2oResourceService: vi.fn((options: H2oResourceServiceOptions) => {
      if (state.h2oThrowOnCreate) {
        throw new Error('synthetic-h2o-init-failure');
      }
      void options;
      return h2oServiceStub as unknown as H2oResourceService;
    }),
    localLlamaIpcOff: vi.fn(() => {
      events.push('h2o.ipc.off');
    }),
    registerLocalLlamaResourcesIpc: vi.fn(() => harness.localLlamaIpcOff),
    createProductionOpenRouterService: vi.fn((options?: ProductionOpenRouterOptions) => {
      if (state.openRouterThrowOnCreate) {
        throw new Error('synthetic-openrouter-init-failure');
      }
      void options;
      return openRouterServiceStub as unknown as OpenRouterService;
    }),
    openRouterIpcOff: vi.fn(() => {
      events.push('openrouter.ipc.off');
    }),
    registerOpenRouterIpc: vi.fn(() => harness.openRouterIpcOff),
    setNativeLocalDecisionRuntimeResolver:
      vi.fn<(resolve: () => LocalLlamaDecisionRuntime | undefined) => void>(),
    setOptionalDecisionLocalRuntimeResolver:
      vi.fn<(resolve: (() => OptionalDecisionLocalRuntimeSource) | undefined) => void>(),
    setVectorIntegrationColdStartHook:
      vi.fn<(hook?: (signal?: AbortSignal) => Promise<boolean>) => void>(),
    supplyLlama: vi.fn(async () =>
      state.llamaSupplied
        ? { supplied: true as const, owner: fallbackLlamaOwner as unknown as LocalLlamaOwner }
        : { supplied: false as const, reason: 'manifest-missing' },
    ),
    windowLoad: vi.fn(),
    warn: vi.fn(),
    fatal: vi.fn(),
    error: vi.fn(),
    closeDb: vi.fn(() => {
      events.push('sqlite.closeDb');
    }),
    exit: vi.fn((code: number) => {
      events.push(`app.exit.${code}`);
      listeners.get('quit')?.();
    }),
    quit: vi.fn(() => {
      listeners.get('will-quit')?.({ preventDefault: vi.fn() });
      listeners.get('quit')?.();
    }),
  };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '0.5.0-test',
    getAppPath: () => process.cwd(),
    getPath: (name: string) => (name === 'userData' ? harness.state.userDataDir : process.cwd()),
    whenReady: () => ({
      then: (ready: () => unknown) => {
        const p = Promise.resolve().then(ready);
        harness.state.startup = p;
        void p.catch(() => {});
        return p;
      },
    }),
    on: (event: string, cb: (...args: unknown[]) => void) => {
      harness.listeners.set(event, cb);
    },
    quit: harness.quit,
    exit: harness.exit,
    commandLine: { appendSwitch: vi.fn() },
  },
  BrowserWindow: class {
    webContents = {
      on: vi.fn(),
      once: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      setZoomFactor: vi.fn(),
    };
    on = vi.fn();
    once = vi.fn();
    maximize = vi.fn();
    loadFile = harness.windowLoad;
    loadURL = harness.windowLoad;
  },
  dialog: { showErrorBox: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn(), removeHandler: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
  Menu: { buildFromTemplate: vi.fn(() => ({})), setApplicationMenu: vi.fn() },
  Tray: class {
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    setImage = vi.fn();
    on = vi.fn();
    destroy = vi.fn();
    isDestroyed = () => false;
  },
  nativeImage: {
    createFromPath: vi.fn(() => ({
      isEmpty: () => true,
      resize: vi.fn(() => ({ isEmpty: () => true })),
    })),
    createEmpty: vi.fn(() => ({ isEmpty: () => true })),
  },
  powerMonitor: { on: vi.fn(), off: vi.fn(), removeListener: vi.fn() },
}));

vi.mock('../main/bootstrap/privateProfile', () => ({
  privateProfileBootstrapResult: { active: false },
}));
vi.mock('../main/bootstrap/ordinaryGlobalMaterialStartup', () => ({
  ordinaryAppInstanceAcquired: true,
  ordinaryGlobalMaterialStartup: {},
}));
vi.mock('../main/bootstrap/globalMaterialFirstRelease', () => ({
  openAndBindGlobalMaterialOwner: vi.fn(),
  openAndBindGlobalMaterialOwnerForAuthor: vi.fn(),
  initializeAndBindGlobalMaterialLibrary: vi.fn(),
}));
vi.mock('../main/bootstrap/globalMaterialLegacyState', () => ({}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: harness.warn,
    fatal: harness.fatal,
    error: harness.error,
  }),
  getLogsDirPath: () => process.cwd(),
  installGlobalErrorHandlers: vi.fn(),
  closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
}));
vi.mock('../main/observability/runtime', () => ({
  startObservability: vi.fn(),
  stopObservability: vi.fn(),
}));
vi.mock('../main/observability/startup', () => ({ writeStartupSummary: vi.fn(() => 'written') }));
vi.mock('../main/db', () => ({
  getDb: () => ({}),
  closeDb: harness.closeDb,
  registerManagedDbCloser: vi.fn(),
}));
vi.mock('../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission: vi.fn(),
  setVectorIntegrationColdStartHook: harness.setVectorIntegrationColdStartHook,
  closeVectorIntegration: async (drain: () => Promise<void>) => {
    await drain();
    harness.events.push('vector.closed');
  },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  closeAllDialogueHosts: vi.fn(async () => {}),
  sealNativeDialogueForRestore: vi.fn(),
  readProjectDocumentParseIndex: vi.fn(),
  setNativeLocalDecisionRuntimeResolver: harness.setNativeLocalDecisionRuntimeResolver,
  routeNativeDocSummaryForProject: vi.fn(),
}));
vi.mock('../main/runtime/cliBridge/antigravityAcpHostPool', () => ({
  disposeAntigravityAcpHostPool: vi.fn(async () => {}),
}));
vi.mock('../main/runtime/piDurable/globalMaterialOwner', () => ({
  closeAllGlobalMaterialOwners: vi.fn(async () => {}),
}));
vi.mock('../main/model/embeddingSettingsProduction', () => ({
  createProductionEmbeddingSettings: vi.fn(() => harness.embeddingCore),
}));
vi.mock('../main/model/localLlama/production', () => ({
  createProductionLocalLlama: harness.supplyLlama,
}));
vi.mock('../main/model/localLlama/h2oResourceService', () => ({
  createH2oResourceService: harness.createH2oResourceService,
}));
vi.mock('../main/ipc/localLlamaResourcesIpc', () => ({
  registerLocalLlamaResourcesIpc: harness.registerLocalLlamaResourcesIpc,
}));
vi.mock('../main/model/optionalDecisionRunner', () => ({
  setOptionalDecisionLocalRuntimeResolver: harness.setOptionalDecisionLocalRuntimeResolver,
}));
vi.mock('../main/auth/openrouter/service', () => ({
  createProductionOpenRouterService: harness.createProductionOpenRouterService,
}));
vi.mock('../main/ipc/openrouterIpc', () => ({
  registerOpenRouterIpc: harness.registerOpenRouterIpc,
}));
vi.mock('../main/ipc/configIpc', () => ({
  registerConfigIpc: vi.fn(),
  setUserPreferencesChangedListener: vi.fn(),
  readUserPreferencesFromDisk: () => ({}),
  applyResearchProxyFromDisk: vi.fn(),
  readModelConfigFromDisk: harness.readModelConfigFromDisk,
  updateModelConfigFromMain: harness.updateModelConfigFromMain,
  getModelDir: harness.getModelDir,
}));
vi.mock('../main/graphRag/applicationProduction', () => ({
  createProductionSdkNwmApplication: () => ({
    close: async () => {},
    embeddingChanged: async () => {},
  }),
  scheduleBestEffortSdkNwmPostWriteRefresh: vi.fn(),
}));
vi.mock('../main/ipc/sdkNwmIpc', () => ({ registerSdkNwmIpc: () => () => {} }));
vi.mock('../main/model/mineruRuntimeProduction', () => ({
  supplyProductionMineruRuntimeResources: vi.fn(async () => ({
    supplied: false,
    reason: 'manifest-missing',
  })),
}));
vi.mock('../main/research/documentParseService', () => ({
  withDocumentParseLocalQuiescence: vi.fn(async <T>(_ep: string, work: () => Promise<T>) => work()),
  getDocumentParseIndexResources: vi.fn(),
  sealDocumentParseIntake: () => ({
    stopWaiting: vi.fn(),
    drain: vi.fn(async () => {}),
    resume: vi.fn(),
    rebind: vi.fn(async <T>(open: () => Promise<T>) => open()),
  }),
  withDocumentParseNativeOwnerOpening: <T>(open: () => T) => open(),
}));
vi.mock('../main/ipc/embeddingSettingsIpc', () => ({ registerEmbeddingSettingsIpc: vi.fn() }));
vi.mock('../main/model/rerankerResourcesProduction', () => ({
  createProductionRerankerResources: vi.fn(() => harness.rerankerService),
}));
vi.mock('../main/ipc/rerankerResourcesIpc', () => ({
  registerRerankerResourcesIpc: vi.fn(() => () => {
    harness.events.push('reranker.ipc.off');
  }),
}));
vi.mock('../main/db/closureRerank', () => ({ setLocalRerankResolver: vi.fn() }));
vi.mock('../main/ipc/rerankAssignmentResolver', () => ({
  createRerankAssignmentResolver: vi.fn(() => vi.fn()),
}));
vi.mock('../main/auth/chatgpt/production', () => ({
  createProductionChatGPTAuth: () => ({
    getService: vi.fn(),
    close: vi.fn(async () => {
      harness.events.push('chatgpt.close');
    }),
  }),
}));
vi.mock('../main/ipc/chatgptIpc', () => ({ registerChatGPTIpc: vi.fn() }));
vi.mock('../main/windowState', () => ({ loadWindowState: () => null, trackWindowState: vi.fn() }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  rememberAppliedMaterial: vi.fn(),
  resolveInitialWindowMaterial: () => ({ options: {}, resolution: {}, state: {} }),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  disposeAllSessionTranscriptSinks: vi.fn(),
  setBundledSkillsRoots: vi.fn(),
  setPromptsBaseDir: vi.fn(),
  setPostWorldMergeUndercurrentReconciler: vi.fn(),
  getPostWorldMergeUndercurrentReconciler: vi.fn(),
  setWorldSimTickScheduler: vi.fn(),
  getWorldSimTickScheduler: vi.fn(),
  setFocusedWorldAmendmentBridge: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  disposeAgyBridgeRuntime: vi.fn(),
}));
vi.mock('../main/ipc/showcaseSandboxIpc', () => ({ registerShowcaseSandboxIpc: vi.fn() }));
vi.mock('../main/ipc/projectOpenCoordinator', () => ({
  cancelAllProjectOpenSessions: vi.fn(),
  isAnyProjectHydratingCriticalStage: () => false,
}));
vi.mock('../main/ipc/toolGatewayInstall', () => ({ installToolGatewayShellCore: vi.fn() }));
vi.mock('../main/ipc/durableGatewayInstall', () => ({
  installDurableGatewayShellCore: vi.fn(),
  runDurableStartupRecovery: async () => {},
  stopDurableRuntimeAdmission: vi.fn(),
  closeDurableGatewayOnQuit: vi.fn(),
}));
vi.mock('../main/ipc/backupScheduler', () => ({
  wireBackupScheduler: vi.fn(),
  sealBackupSchedulerForRestore: vi.fn(),
  hasBackupSchedulerPendingWork: () => false,
  flushAllForQuitWithBudget: vi.fn(),
  AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS: 2000,
}));
vi.mock('../main/db/materialIndexer', () => ({
  bindGlobalMaterialOwner: vi.fn(),
  captureGlobalMaterialOwnerReadWitness: vi.fn(),
  readGlobalDocumentParseIndex: vi.fn(),
  sealGlobalMaterialResourcesForMaintenance: vi.fn(),
  sealMaterialResourcesForRestore: vi.fn(),
  backfillGlobalMaterials: async () => {},
}));
vi.mock('../main/db/closureCraftIndexer', () => ({ scanAndReindexCraftKb: async () => {} }));
vi.mock('../main/db/embeddingIndexReconcile', () => ({
  reconcileEmbeddingIndexOnStartup: async () => {},
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  registerModelGatewayIpc: vi.fn(),
  resolveDefaultNativeModelRef: vi.fn(),
  resolveModel: vi.fn(),
  createSsrfGuardedImageDownloadFetch: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/agyBridgeIpc', () => ({
  registerAgyBridgeIpc: vi.fn(),
  wasAgyBridgeUsed: () => false,
}));
vi.mock('../main/ipc/agyBridge', () => ({
  getProductionAgyBridgeRegistry: () => undefined,
  installShellAgyBridgeCore: () => ({}),
  setProductionAgyBridgeRuntime: vi.fn(),
}));
vi.mock('../main/studioProtocol', () => ({
  fetchStudioResource: vi.fn(),
  STUDIO_CSP: '',
  STUDIO_ORIGIN: 'closure-studio://local',
}));
vi.mock('../main/ipc/imageStudioIpc', () => ({ registerImageStudioIpc: vi.fn() }));
vi.mock('../main/ipc/scenePlanIpc', () => ({ registerScenePlanIpc: vi.fn() }));
vi.mock('../main/characterGraph/registration', () => ({
  registerCharacterGraphIpc: () => () => {},
}));
vi.mock('../main/atlas/registration', () => ({
  registerAtlasSyncConflictInboxIpc: vi.fn(() => vi.fn()),
  registerAtlasWorkspaceIpc: () => () => {},
  registerAtlasEcosystemIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/promiseWorkspaceIpc', () => ({ registerPromiseWorkspaceIpc: vi.fn() }));
vi.mock('../main/ipc/characterGraphExportIpc', () => ({
  registerCharacterGraphExportIpc: vi.fn(),
}));
vi.mock('../main/ipc/projectIpc', () => ({
  setUnwatchProjectRunChecker: vi.fn(),
  registerProjectIpc: vi.fn(),
  getSenderWatchedProjectAssociation: vi.fn(),
  getSenderWatchedProjectRegistrationIdentity: vi.fn(),
}));
vi.mock('../main/ipc/manuscriptExportIpc', () => ({ registerManuscriptExportIpc: vi.fn() }));
vi.mock('../main/ipc/sourceLifecycleIpc', () => ({ registerSourceLifecycleIpc: vi.fn() }));
vi.mock('../main/ipc/sourceUpdatesIpc', () => ({ registerSourceUpdatesIpc: vi.fn() }));
vi.mock('../main/ipc/register05xIpc', () => ({ register05xIpc: vi.fn() }));
vi.mock('../main/ipc/cloudSyncIpc', () => ({
  registerCloudSyncMainWiring: vi.fn(() => ({
    hasPendingWork: () => false,
    flushWithBudget: vi.fn(async () => {}),
    dispose: vi.fn(),
  })),
}));
vi.mock('../main/ipc/styleExemplarIpc', () => ({ registerStyleExemplarIpc: vi.fn() }));
vi.mock('../main/ipc/preWriteStyleContextBridge', () => ({
  registerTextModelReadinessProbeBridge: vi.fn(),
}));
vi.mock('../main/ipc/pathGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/pathGuard')>()),
  initProjectsRoot: vi.fn(),
}));
vi.mock('../main/ipc/windowIpc', () => ({ registerWindowIpc: vi.fn() }));
vi.mock('../main/ipc/fieldSyncIpc', () => ({ registerFieldSyncIpc: vi.fn() }));
vi.mock('../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../main/sync', () => ({
  subscribeProjectSaved: vi.fn(),
  saveProject: vi.fn(),
  loadProject: vi.fn(),
}));
vi.mock('../main/ipc/modelProviderIpc', () => ({ registerModelProviderIpc: vi.fn() }));
vi.mock('../main/ipc/agyTextAgentIpc', () => ({
  migrateLegacyGlobalTextAgentProduction: vi.fn(),
  registerAgyTextAgentIpc: vi.fn(),
}));
vi.mock('../main/ipc/usageIpc', () => ({
  installBudgetGateProduction: vi.fn(),
  installUsageMeteringProduction: vi.fn(),
  registerUsageIpc: vi.fn(),
}));
vi.mock('../main/ipc/enhancedGenerationRuntimeIpc', () => ({
  registerEnhancedGenerationRuntimeIpc: vi.fn(),
}));
vi.mock('../main/runtime/codeMode/resources', () => ({ configureCodeModeResources: vi.fn() }));
vi.mock('../main/db/llmUsageLedgerRepository', () => ({ pruneExpiredLedger: vi.fn(() => 0) }));
vi.mock('../main/ipc/taskIpc', () => ({ registerTaskIpc: vi.fn() }));
vi.mock('../main/ipc/assetIpc', () => ({ registerAssetIpc: vi.fn() }));
vi.mock('../main/ipc/logIpc', () => ({ registerLogIpc: vi.fn() }));
vi.mock('../main/ipc/updateIpc', () => ({
  registerUpdateIpc: vi.fn(),
  checkForUpdateOnStartup: vi.fn(),
}));
vi.mock('../main/ipc/gitIpc', () => ({
  isGitRepo: vi.fn(async () => false),
  registerGitIpc: vi.fn(),
  setRestoreProjectRunChecker: vi.fn(),
  setRestoreSourceReconciler: vi.fn(),
}));
vi.mock('../main/ipc/gitRestoreCoordinator', () => ({
  createGitRestoreCoordinator: () => vi.fn(),
  createGitBranchSwitchCoordinator: () => vi.fn(),
}));
vi.mock('../main/ipc/safeDeleteCoordinator', () => ({ registerSafeDeleteIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/cardSchemaAndGraphHandlers', () => ({
  registerCardSchemaIpc: vi.fn(),
}));
vi.mock('../main/fs/sourceObserver', () => ({ reconcileProjectSources: vi.fn() }));
vi.mock('../main/runtime/restoreResourceHolds', () => ({
  sealProjectWatchersForRestore: vi.fn(),
  sealProjectTranscriptsForRestore: vi.fn(),
}));
vi.mock('../main/ipc/nativeProjectAuthority', () => ({ captureAuthorizedNativeProject: vi.fn() }));
vi.mock('../main/ipc/agentIpc', () => ({
  getAgentRuntime: vi.fn(),
  isProjectLeaderRunActive: vi.fn(() => false),
  registerAgentIpc: vi.fn(),
  sealAgentRunsForRestore: vi.fn(),
}));
vi.mock('../main/ipc/workbenchIpc', () => ({ registerWorkbenchIpc: vi.fn() }));
vi.mock('../main/ipc/mcpEntryIpc', () => ({ registerMcpEntryIpc: vi.fn() }));
vi.mock('../main/ipc/researchActivityIpc', () => ({ registerResearchActivityIpc: vi.fn() }));
vi.mock('../main/ipc/researchDomainIpc', () => ({ registerResearchDomainIpc: vi.fn() }));
vi.mock('../main/ipc/researchMaterialIpc', () => ({ registerResearchMaterialIpc: vi.fn() }));
vi.mock('../main/ipc/browserResearchIpc', () => ({ registerBrowserResearchIpc: vi.fn() }));
vi.mock('../main/research/browserHost', () => ({
  browserResearchHost: { closeAll: vi.fn(async () => {}) },
}));
vi.mock('../main/ipc/researchAuthorIpc', () => ({ registerResearchAuthorIpc: vi.fn() }));
vi.mock('../main/ipc/deepInquiryIpc', () => ({ registerDeepInquiryIpc: vi.fn() }));
vi.mock('../main/runtime/deepInquiry/inquiryGraphV20', () => ({
  stopAndDrainAllInquiryRuns: vi.fn(async () => {}),
}));
vi.mock('../main/runtime/deepInquiry/readingEngine', () => ({
  stopAndDrainAllReadingSessions: vi.fn(async () => {}),
}));
vi.mock('../main/db/derivedIndexBus', () => ({
  disposeDerivedIndexBus: vi.fn(async () => {}),
}));
vi.mock('../main/workers/computeWorkerClient', () => ({
  hasActiveClosureComputeWorker: () => false,
  disposeClosureComputeWorker: vi.fn(async () => {}),
}));
vi.mock('../main/runtime/deepInquiry/resumabilityBridge', () => ({
  reconcileAllStaleDeepInquiryWorkOnStartup: () => ({
    reconciledRuns: 0,
    reconciledReadingSessions: 0,
  }),
}));
vi.mock('../main/runtime/deepInquiry/sqliteStore', () => ({ closeAllDeepInquiryStores: vi.fn() }));
vi.mock('../main/ipc/closureCraftIpc', () => ({ registerClosureCraftIpc: vi.fn() }));
vi.mock('../main/ipc/closureIndexIpc', () => ({ registerClosureIndexIpc: vi.fn() }));
vi.mock('../main/ipc/closureChainIpc', () => ({ registerClosureChainIpc: vi.fn() }));
vi.mock('../main/ipc/authorProfileIpc', () => ({ registerAuthorProfileIpc: vi.fn() }));
vi.mock('../main/ipc/researchConfigIpc', () => ({ registerResearchConfigIpc: vi.fn() }));
vi.mock('../main/ipc/lintIpc', () => ({ registerLintIpc: vi.fn() }));
vi.mock('../main/ipc/worldIpc', () => ({ registerWorldIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/parseDocumentHandlers', () => ({
  registerInboxAttachmentIpc: vi.fn(),
}));
vi.mock('../main/ipc/materialIpc', () => ({ registerMaterialIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/materialLLMCore', () => ({
  installMaterialLLMCoreProduction: vi.fn(),
}));
vi.mock('../main/ipc/toolHandlers/craftDistillLlmCore', () => ({
  installCraftDistillLlmCoreProduction: vi.fn(),
}));
vi.mock('../main/decon/deconLlmCore', () => ({ installDeconLlmCoreProduction: vi.fn() }));
vi.mock('../main/db/docSummaryNativeRoute', () => ({ setDocSummaryNativeRouter: vi.fn() }));
vi.mock('../main/decon/deconJob', () => ({ reconcileStaleDeconJobsOnStartup: () => 0 }));
vi.mock('../main/db/closureCraftDistillRepository', () => ({ closeStaleRunningDistills: () => 0 }));
vi.mock('../main/ipc/craftIpc', () => ({ registerCraftIpc: vi.fn() }));
vi.mock('../main/ipc/deconIpc', () => ({ registerDeconIpc: vi.fn() }));
vi.mock('../main/db/materialWatcher', () => ({
  startGlobalMaterialWatcher: vi.fn(),
  stopGlobalMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/orisonFileProtocol', () => ({ fetchClosureFile: vi.fn() }));
vi.mock('../main/db/craftKbWatcher', () => ({
  startCraftKbWatcher: vi.fn(),
  stopCraftKbWatcher: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({ stopAssetCardsWatcher: vi.fn() }));
vi.mock('../main/db/settingMdWatcher', () => ({ stopSettingMdWatcher: vi.fn() }));
vi.mock('../main/db/chapterChunkWatcher', () => ({ stopChapterChunkWatcher: vi.fn() }));

async function bootstrapMain() {
  await import('../main/index');
  expect(harness.state.startup).toBeDefined();
  await harness.state.startup;
  expect(harness.fatal).not.toHaveBeenCalled();
  expect(harness.windowLoad).toHaveBeenCalledOnce();
}

function triggerWillQuit() {
  const preventDefault = vi.fn();
  const willQuit = harness.listeners.get('will-quit');
  if (!willQuit) throw new Error('will-quit listener not registered');
  willQuit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
}

describe('Slice S6 — main/index.ts wiring for H2O localLlama, OptionalDecisionRunner & OpenRouter', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    harness.listeners.clear();
    harness.events.length = 0;
    harness.state.startup = undefined;
    harness.state.llamaSupplied = false;
    harness.state.h2oRuntime = undefined;
    harness.state.h2oRegistration = undefined;
    harness.state.h2oThrowOnCreate = false;
    harness.state.openRouterThrowOnCreate = false;
    harness.state.h2oCloseGate = undefined;
    harness.state.openRouterCancelGate = undefined;
    vi.stubGlobal(
      'process',
      Object.create(process, { resourcesPath: { value: harness.tempRoot, configurable: true } }),
    );
  });

  afterEach(() => {
    harness.listeners.get('quit')?.();
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    const fs = await import('node:fs');
    fs.rmSync(harness.tempRoot, { recursive: true, force: true });
  });

  it('constructs H2O & OpenRouter with shared configPort + userData/modelDir, without auto-downloading or spawning on startup', async () => {
    await bootstrapMain();

    expect(harness.createH2oResourceService).toHaveBeenCalledOnce();
    const h2oOptions = harness.createH2oResourceService.mock.calls[0]![0];
    expect(h2oOptions.modelsDir).toBe(
      path.join(harness.state.userDataDir, 'local-llama', 'models'),
    );
    expect(h2oOptions.localResources).toBe(harness.sharedLocalResources);
    expect(h2oOptions.autoEnableWhenUnconfigured).toBe(true);
    expect(typeof h2oOptions.reclaimStaleLease).toBe('function');
    expect(h2oOptions.configPort).toBeDefined();

    expect(harness.registerLocalLlamaResourcesIpc).toHaveBeenCalledExactlyOnceWith(
      harness.h2oServiceStub,
      expect.any(Function),
      expect.any(String),
    );
    expect(harness.h2oServiceStub.download).not.toHaveBeenCalled();
    expect(harness.h2oServiceStub.load).not.toHaveBeenCalled();
    expect(harness.h2oServiceStub.getStatus).not.toHaveBeenCalled();

    expect(harness.createProductionOpenRouterService).toHaveBeenCalledOnce();
    const openRouterOptions = harness.createProductionOpenRouterService.mock.calls[0]![0]!;
    expect(openRouterOptions.configPort).toBe(h2oOptions.configPort);
    expect(typeof openRouterOptions.modelDir).toBe('function');
    expect((openRouterOptions.modelDir as () => string)()).toBe(harness.state.modelDir);
    expect(harness.getModelDir).toHaveBeenCalledOnce();

    expect(harness.registerOpenRouterIpc).toHaveBeenCalledExactlyOnceWith(
      harness.openRouterServiceStub,
      expect.any(Function),
      expect.any(String),
    );

    const readResult = h2oOptions.configPort!.readModelConfig();
    expect(harness.readModelConfigFromDisk).toHaveBeenCalledOnce();
    expect(readResult.keys[0]?.id).toBe('k1');

    const nextConfig: ModelConfig = {
      keys: [{ id: 'k2', name: 'K2', protocol: 'openai-compatible', models: [] }],
    };
    await h2oOptions.configPort!.writeModelConfig(nextConfig);
    expect(harness.updateModelConfigFromMain).toHaveBeenCalledOnce();
    const mutator = harness.updateModelConfigFromMain.mock.calls[0]![0];
    expect(mutator({ keys: [] })).toBe(nextConfig);
  });

  it('keeps H2O in standby on startup (no eager boot owner.open), wires cold-start hooks in all resolvers, and fences on quit', async () => {
    harness.state.llamaSupplied = true;
    await bootstrapMain();

    // B1 lifecycle: Main must NOT unconditionally spawn/open a ~3 GB llama-server at boot.
    expect(harness.supplyLlama).not.toHaveBeenCalled();
    expect(harness.fallbackLlamaOwner.open).not.toHaveBeenCalled();
    expect(harness.h2oServiceStub.load).not.toHaveBeenCalled();

    expect(harness.setNativeLocalDecisionRuntimeResolver).toHaveBeenCalledOnce();
    expect(harness.setOptionalDecisionLocalRuntimeResolver).toHaveBeenCalledOnce();
    expect(harness.setVectorIntegrationColdStartHook).toHaveBeenCalledOnce();

    const resolveNative = harness.setNativeLocalDecisionRuntimeResolver.mock.calls[0]![0];
    const resolveOptional = harness.setOptionalDecisionLocalRuntimeResolver.mock.calls[0]![0]!;
    const vectorColdStartHook = harness.setVectorIntegrationColdStartHook.mock.calls[0]![0]!;

    expect(resolveNative()).toBeUndefined();
    const standbyOptional = resolveOptional() as OptionalDecisionLocalRuntimeHandle | undefined;
    expect(standbyOptional?.runtime).toBeUndefined();
    expect(standbyOptional?.registration).toBeUndefined();
    expect(typeof standbyOptional?.ensureLoaded).toBe('function');

    expect(await vectorColdStartHook()).toBe(true);
    expect(harness.embeddingCore.ensureLoadedForCall).toHaveBeenCalledOnce();

    const activeH2oRuntime: LocalLlamaDecisionRuntime = {
      assertSelection: vi.fn(),
      runDecision: vi.fn(),
    };
    const activeRegistration: LocalLlamaRegistration = {
      endpoint: 'http://127.0.0.1:38451/v1/systemone',
      modelRevision: 'main',
      resourceIdentity: 'local-llama:h2o-lightning-4b-q4_k_m',
      epoch: 1,
      llama: {
        modelId: 'h2o-lightning-4b-q4_k_m',
        serverRevision: 'closure-llama-rev',
        questionTypes: ['noul', 'choice', 'score'],
        maxChoices: 255,
      },
    };
    harness.state.h2oRuntime = activeH2oRuntime;
    harness.state.h2oRegistration = activeRegistration;

    expect(resolveNative()).toBe(activeH2oRuntime);
    const loadedOptional = resolveOptional() as OptionalDecisionLocalRuntimeHandle | undefined;
    expect(loadedOptional?.runtime).toBe(activeH2oRuntime);
    expect(loadedOptional?.registration).toBe(activeRegistration);
    expect(await loadedOptional?.ensureLoaded?.()).toEqual({
      runtime: activeH2oRuntime,
      registration: activeRegistration,
    });

    await vi.waitFor(() => {
      expect(harness.embeddingCore.sweepStaleArtifactDebris).toHaveBeenCalledOnce();
      expect(harness.rerankerService.sweepStaleArtifactDebris).toHaveBeenCalledOnce();
    });

    triggerWillQuit();
    expect(resolveNative()).toBeUndefined();
    expect(resolveOptional()).toBeUndefined();
    expect(harness.setVectorIntegrationColdStartHook).toHaveBeenLastCalledWith(undefined);

    await vi.waitFor(() => expect(harness.exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('degrades with logger.warn without blocking launch when OpenRouter or H2O bootstrap throws', async () => {
    harness.state.h2oThrowOnCreate = true;
    harness.state.openRouterThrowOnCreate = true;

    await bootstrapMain();

    expect(harness.registerLocalLlamaResourcesIpc).not.toHaveBeenCalled();
    expect(harness.registerOpenRouterIpc).not.toHaveBeenCalled();
    expect(harness.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'synthetic-h2o-init-failure' }) },
      'local llama resource service unavailable',
    );
    expect(harness.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'synthetic-openrouter-init-failure' }) },
      'OpenRouter bootstrap unavailable',
    );

    triggerWillQuit();
    await vi.waitFor(() => expect(harness.exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('joins localLlamaResourcesIpcOff, h2oResourceService.close, openRouterIpcOff & openRouterService.cancelSignIn into quit barrier', async () => {
    harness.state.h2oCloseGate = deferred();
    harness.state.openRouterCancelGate = deferred();

    await bootstrapMain();
    triggerWillQuit();

    await vi.waitFor(() => expect(harness.h2oServiceStub.close).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(harness.openRouterServiceStub.cancelSignIn).toHaveBeenCalledOnce(),
    );
    expect(harness.localLlamaIpcOff).toHaveBeenCalledOnce();
    expect(harness.openRouterIpcOff).toHaveBeenCalledOnce();

    // Stage B runs h2oResourceService.close and embeddingSettings.prepareQuit in parallel
    // inside nativeHostQuitBarrier, holding SQLite close and app.exit until all drains settle.
    await vi.waitFor(() => expect(harness.embeddingCore.prepareQuit).toHaveBeenCalledOnce());
    expect(harness.closeDb).not.toHaveBeenCalled();
    expect(harness.exit).not.toHaveBeenCalled();

    harness.state.h2oCloseGate.resolve();
    await Promise.resolve();
    expect(harness.closeDb).not.toHaveBeenCalled();
    expect(harness.exit).not.toHaveBeenCalled();

    harness.state.openRouterCancelGate.resolve();
    await vi.waitFor(() => expect(harness.closeDb).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(harness.exit).toHaveBeenCalledExactlyOnceWith(0));

    expect(harness.events.indexOf('h2o.ipc.off')).toBeLessThan(
      harness.events.indexOf('h2o.close.start'),
    );
    expect(harness.events.indexOf('h2o.close.done')).toBeLessThan(
      harness.events.indexOf('sqlite.closeDb'),
    );
    expect(harness.events.indexOf('openrouter.ipc.off')).toBeLessThan(
      harness.events.indexOf('openrouter.cancelSignIn.start'),
    );
    expect(harness.events.indexOf('openrouter.cancelSignIn.done')).toBeLessThan(
      harness.events.indexOf('sqlite.closeDb'),
    );
  });
});
