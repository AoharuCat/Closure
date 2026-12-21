import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const harness = await vi.hoisted(async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const tempRoot = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-p1m3-main-idx-'));
  const userDataDir = pathMod.join(tempRoot, 'user-data');
  fsMod.mkdirSync(userDataDir, { recursive: true });
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: tempRoot, configurable: true } }),
  );

  const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const protocolHandlers = new Map<string, (req: { url: string; method?: string }) => unknown>();
  const fetchClosureFile = vi.fn(async () => new Response(null, { status: 200 }));
  const windowState = {
    destroyed: false,
    minimized: false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  };
  const unwatchProject = vi.fn();
  const exitApp = vi.fn();
  let startup: Promise<unknown> | undefined;

  return {
    tempRoot,
    userDataDir,
    appListeners,
    protocolHandlers,
    fetchClosureFile,
    windowState,
    unwatchProject,
    exitApp,
    getStartup: () => startup,
    setStartup: (p: Promise<unknown>) => {
      startup = p;
    },
  };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    requestSingleInstanceLock: vi.fn(() => true),
    getVersion: () => '0.5.0-test',
    getAppPath: () => process.cwd(),
    getPath: (name: string) => (name === 'userData' ? harness.userDataDir : process.cwd()),
    whenReady: () => ({
      then: (ready: () => unknown) => {
        const p = Promise.resolve().then(ready);
        harness.setStartup(p);
        void p.catch(() => {});
        return p;
      },
    }),
    on: (event: string, cb: (...args: unknown[]) => void) => {
      const list = harness.appListeners.get(event) ?? [];
      list.push(cb);
      harness.appListeners.set(event, list);
    },
    once: vi.fn(),
    removeListener: vi.fn(),
    quit: vi.fn(() => {
      for (const fn of harness.appListeners.get('will-quit') ?? []) {
        fn({ preventDefault: vi.fn() });
      }
      for (const fn of harness.appListeners.get('quit') ?? []) {
        fn();
      }
    }),
    exit: harness.exitApp,
    commandLine: { appendSwitch: vi.fn() },
  },
  BrowserWindow: class {
    webContents = {
      on: vi.fn(),
      once: vi.fn(),
      isDestroyed: () => false,
      isLoading: () => false,
      setWindowOpenHandler: vi.fn(),
      setZoomFactor: vi.fn(),
    };
    isDestroyed = () => harness.windowState.destroyed;
    isMinimized = () => harness.windowState.minimized;
    restore = harness.windowState.restore;
    show = harness.windowState.show;
    focus = harness.windowState.focus;
    on = vi.fn();
    once = vi.fn();
    maximize = vi.fn();
    loadFile = vi.fn();
    loadURL = vi.fn();
  },
  dialog: { showErrorBox: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  Tray: vi.fn(),
  nativeImage: { createFromPath: vi.fn(), createEmpty: vi.fn() },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn(), removeHandler: vi.fn() },
  protocol: {
    handle: vi.fn((scheme: string, handler: (req: { url: string; method?: string }) => unknown) => {
      harness.protocolHandlers.set(scheme, handler);
    }),
    registerSchemesAsPrivileged: vi.fn(),
  },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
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
    warn: vi.fn(),
    fatal: vi.fn(),
    error: vi.fn(),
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
  closeDb: vi.fn(),
  closeAllDbs: vi.fn(),
  isDbOpen: () => false,
  registerManagedDbCloser: vi.fn(),
}));
vi.mock('../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission: vi.fn(),
  setVectorIntegrationColdStartHook: vi.fn(),
  closeVectorIntegration: vi.fn(async (onBeforeClose: () => Promise<void>) => {
    await onBeforeClose();
  }),
}));
vi.mock('../main/db/craftKbWatcher', () => ({
  startCraftKbWatcher: vi.fn(),
  stopCraftKbWatcher: vi.fn(),
}));
vi.mock('../main/db/materialWatcher', () => ({
  startGlobalMaterialWatcher: vi.fn(),
  stopGlobalMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({ stopAssetCardsWatcher: vi.fn() }));
vi.mock('../main/db/settingMdWatcher', () => ({ stopSettingMdWatcher: vi.fn() }));
vi.mock('../main/db/chapterChunkWatcher', () => ({ stopChapterChunkWatcher: vi.fn() }));
vi.mock('../main/fs/projectWatcher', () => ({
  watchProject: vi.fn(),
  unwatchProject: harness.unwatchProject,
  registerSelfWrite: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  closeAllDialogueHosts: vi.fn(async () => {}),
  sealNativeDialogueForRestore: vi.fn(),
  readProjectDocumentParseIndex: vi.fn(),
  setNativeLocalDecisionRuntimeResolver: vi.fn(),
  routeNativeDocSummaryForProject: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/globalMaterialOwner', () => ({
  closeAllGlobalMaterialOwners: vi.fn(async () => {}),
}));
vi.mock('../main/runtime/cliBridge/antigravityAcpHostPool', () => ({
  disposeAntigravityAcpHostPool: vi.fn(async () => {}),
}));
vi.mock('../main/research/browserHost', () => ({
  browserResearchHost: { closeAll: vi.fn(async () => {}), register: vi.fn() },
}));
vi.mock('../main/model/embeddingSettingsProduction', () => ({
  createProductionEmbeddingSettings: () => ({
    sharedLocalResources: {},
    restoreStartup: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    stopAdmission: vi.fn(),
    prepareQuit: vi.fn(async () => {}),
    finishQuit: vi.fn(async () => {}),
    ensureLoadedForCall: vi.fn(async () => true),
    sweepStaleArtifactDebris: vi.fn(async () => ({ removed: [], skipped: [] })),
  }),
}));
vi.mock('../main/bootstrap/mineruInstallation', () => ({
  createMainMineruInstallation: () => ({
    current: undefined,
    install: vi.fn(async () => {}),
    seal: vi.fn(),
    retire: vi.fn(async (drain: Promise<void>) => {
      await drain;
    }),
  }),
}));
vi.mock('../main/model/mineruRuntimeProduction', () => ({
  supplyProductionMineruRuntimeResources: vi.fn(async () => ({ supplied: false, reason: 'test' })),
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
vi.mock('../main/model/localLlama/h2oResourceService', () => ({
  createH2oResourceService: () => ({
    close: vi.fn(async () => {}),
    getDecisionRuntime: vi.fn(),
    getTrackedDecisionRuntime: vi.fn(),
    getColdStartDecisionRuntime: vi.fn(),
    getActiveRegistration: vi.fn(),
    isDownloadActive: () => false,
  }),
}));
vi.mock('../main/model/rerankerResourcesProduction', () => ({
  createProductionRerankerResources: () => ({
    close: vi.fn(async () => {}),
    sweepStaleArtifactDebris: vi.fn(async () => ({ removed: [], skipped: [] })),
    getCallableProvider: vi.fn(),
  }),
}));
vi.mock('../main/graphRag/applicationProduction', () => ({
  createProductionSdkNwmApplication: () => ({
    close: vi.fn(async () => {}),
    embeddingChanged: vi.fn(async () => {}),
  }),
  scheduleBestEffortSdkNwmPostWriteRefresh: vi.fn(),
  cancelAllSdkNwmPendingPostWriteRefreshes: vi.fn(),
}));
vi.mock('../main/net/appProxyManager', () => ({
  initAppProxyManager: vi.fn(async () => {}),
  shutdownAppProxy: vi.fn(async () => {}),
}));
vi.mock('../main/ipc/tavernCompatIpc', () => ({
  registerTavernCompatIpc: vi.fn(),
  shutdownTavernCompatRuntime: vi.fn(async () => {}),
}));
vi.mock('../main/research/managedResearchEngine', () => ({
  stopManagedResearchEngine: vi.fn(async () => {}),
}));
vi.mock('../main/workers/computeWorkerClient', () => ({
  hasActiveClosureComputeWorker: () => false,
  disposeClosureComputeWorker: vi.fn(async () => {}),
}));
vi.mock('../main/ipc/sdkNwmIpc', () => ({ registerSdkNwmIpc: vi.fn(() => vi.fn()) }));
vi.mock('../main/ipc/openrouterIpc', () => ({ registerOpenRouterIpc: vi.fn(() => vi.fn()) }));
vi.mock('../main/ipc/localLlamaResourcesIpc', () => ({
  registerLocalLlamaResourcesIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/rerankerResourcesIpc', () => ({
  registerRerankerResourcesIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/embeddingSettingsIpc', () => ({ registerEmbeddingSettingsIpc: vi.fn() }));
vi.mock('../main/ipc/configIpc', () => ({
  registerConfigIpc: vi.fn(),
  readUserPreferencesFromDisk: () => ({}),
  setUserPreferencesChangedListener: vi.fn(),
  applyResearchProxyFromDisk: vi.fn(),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
  updateModelConfigFromMain: vi.fn(),
  getModelDir: vi.fn(() => harness.userDataDir),
}));
vi.mock('../main/auth/chatgpt/production', () => ({
  createProductionChatGPTAuth: () => ({ getService: vi.fn(), close: vi.fn(async () => {}) }),
}));
vi.mock('../main/ipc/chatgptIpc', () => ({ registerChatGPTIpc: vi.fn() }));
vi.mock('../main/auth/openrouter/service', () => ({
  createProductionOpenRouterService: () => ({ cancelSignIn: vi.fn(async () => ({ ok: true })) }),
}));
vi.mock('../main/windowState', () => ({ loadWindowState: () => null, trackWindowState: vi.fn() }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  rememberAppliedMaterial: vi.fn(),
  resolveInitialWindowMaterial: () => ({ options: {}, resolution: {}, state: {} }),
}));
vi.mock('@closure/desktop-agent', () => ({
  disposeAllSessionTranscriptSinks: vi.fn(),
  setBundledSkillsRoots: vi.fn(),
  setPromptsBaseDir: vi.fn(),
  setPostWorldMergeUndercurrentReconciler: vi.fn(),
  getPostWorldMergeUndercurrentReconciler: vi.fn(),
  setWorldSimTickScheduler: vi.fn(),
  getWorldSimTickScheduler: vi.fn(),
  closeAllDbs: vi.fn(),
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
vi.mock('../main/db/embeddingIndexReconcile', () => ({
  reconcileEmbeddingIndexOnStartup: async () => {},
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  registerModelGatewayIpc: vi.fn(),
  resolveModel: vi.fn(),
  resolveDefaultNativeModelRef: vi.fn(() => null),
  wasAntigravityCliUsed: () => false,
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
vi.mock('../main/ipc/visualDirectorIpc', () => ({
  registerVisualDirectorIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/creditsIpc', () => ({ registerCreditsIpc: vi.fn() }));
vi.mock('../main/imageStudio/studioPreferencesStore', () => ({
  scrubLegacyStudioPreferencesOnStartup: () => ({ scrubbedFiles: [], migratedFields: [] }),
}));
vi.mock('../main/ipc/scenePlanIpc', () => ({ registerScenePlanIpc: vi.fn() }));
vi.mock('../main/characterGraph/registration', () => ({
  registerCharacterGraphIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/atlas/registration', () => ({
  registerAtlasSyncConflictInboxIpc: vi.fn(() => vi.fn()),
  registerAtlasWorkspaceIpc: vi.fn(() => vi.fn()),
  registerAtlasEcosystemIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/promiseWorkspaceIpc', () => ({ registerPromiseWorkspaceIpc: vi.fn() }));
vi.mock('../main/ipc/characterGraphExportIpc', () => ({
  registerCharacterGraphExportIpc: vi.fn(),
}));
vi.mock('../main/ipc/projectIpc', () => ({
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
vi.mock('../main/ipc/pathGuard', () => ({ initProjectsRoot: vi.fn() }));
vi.mock('../main/ipc/windowIpc', () => ({ registerWindowIpc: vi.fn() }));
vi.mock('../main/ipc/fieldSyncIpc', () => ({ registerFieldSyncIpc: vi.fn() }));
vi.mock('../main/ipc/toolNotify', () => ({ notifyUI: vi.fn() }));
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
vi.mock('../main/ipc/researchAuthorIpc', () => ({ registerResearchAuthorIpc: vi.fn() }));
vi.mock('../main/ipc/deepInquiryIpc', () => ({ registerDeepInquiryIpc: vi.fn() }));
vi.mock('../main/runtime/deepInquiry/resumabilityBridge', () => ({
  reconcileAllStaleDeepInquiryWorkOnStartup: () => ({
    reconciledRuns: 0,
    reconciledReadingSessions: 0,
  }),
}));
vi.mock('../main/runtime/deepInquiry/sqliteStore', () => ({ closeAllDeepInquiryStores: vi.fn() }));
vi.mock('../main/runtime/deepInquiry/inquiryGraphV20', () => ({
  stopAndDrainAllInquiryRuns: vi.fn(async () => {}),
}));
vi.mock('../main/runtime/deepInquiry/readingEngine', () => ({
  stopAndDrainAllReadingSessions: vi.fn(async () => {}),
}));
vi.mock('../main/imageStudio/visualPipelineService', () => ({
  createControlledVisualPipelineExecutor: vi.fn(),
  createNovelAiAnlasBalanceReader: vi.fn(),
  disposeSharedVisualPipelineService: vi.fn(async () => {}),
}));
vi.mock('../main/ipc/closureCraftIpc', () => ({ registerClosureCraftIpc: vi.fn() }));
vi.mock('../main/ipc/craftKbAndPresetHubIpc', () => ({
  registerCraftKbAndPresetHubIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/cocreationKernelIpc', () => ({
  registerCocreationKernelIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/closureIndexIpc', () => ({ registerClosureIndexIpc: vi.fn() }));
vi.mock('../main/ipc/closureChainIpc', () => ({ registerClosureChainIpc: vi.fn() }));
vi.mock('../main/ipc/authorProfileIpc', () => ({ registerAuthorProfileIpc: vi.fn() }));
vi.mock('../main/ipc/researchConfigIpc', () => ({ registerResearchConfigIpc: vi.fn() }));
vi.mock('../main/ipc/lintIpc', () => ({ registerLintIpc: vi.fn() }));
vi.mock('../main/ipc/worldIpc', () => ({ registerWorldIpc: vi.fn() }));
vi.mock('../main/ipc/worldSimV2Ipc', () => ({ registerWorldSimV2Ipc: vi.fn(() => vi.fn()) }));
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
vi.mock('../main/orisonFileProtocol', () => ({ fetchClosureFile: harness.fetchClosureFile }));
vi.mock('../main/db/derivedIndexBus', () => ({ disposeDerivedIndexBus: vi.fn(async () => {}) }));

describe('Micro Batch 3 — main/index.ts second-instance & Phase 1 unwatchProject (Items 5 & 6)', () => {
  const prevBg = process.env.CLOSURE_BACKGROUND_WINDOW;
  const prevLegacyBg = process.env.ORISON_BACKGROUND_WINDOW;

  afterEach(() => {
    if (prevBg === undefined) delete process.env.CLOSURE_BACKGROUND_WINDOW;
    else process.env.CLOSURE_BACKGROUND_WINDOW = prevBg;
    if (prevLegacyBg === undefined) delete process.env.ORISON_BACKGROUND_WINDOW;
    else process.env.ORISON_BACKGROUND_WINDOW = prevLegacyBg;
    harness.windowState.destroyed = false;
    harness.windowState.minimized = false;
    harness.windowState.restore.mockClear();
    harness.windowState.show.mockClear();
    harness.windowState.focus.mockClear();
  });

  afterAll(() => {
    for (const fn of harness.appListeners.get('quit') ?? []) fn();
    vi.unstubAllGlobals();
    rmBestEffort(harness.tempRoot);
  });

  it('registers app.on("second-instance") to restore/show/focus main window unless CLOSURE_BACKGROUND_WINDOW=1, and calls unwatchProject() in Phase 1 quit', async () => {
    const mod = await import('../main/index');
    await harness.getStartup();

    // 0. closure-file & orison-file protocol handlers forward the FULL request object (preserving method for GET/HEAD/405 guard)
    for (const scheme of ['closure-file', 'orison-file']) {
      const handler = harness.protocolHandlers.get(scheme);
      expect(handler).toBeTypeOf('function');
      const req = { url: `${scheme}:///C:/projects/cover.png`, method: 'POST' };
      harness.fetchClosureFile.mockClear();
      await handler!(req);
      expect(harness.fetchClosureFile).toHaveBeenCalledExactlyOnceWith(req);
    }

    // 1. second-instance listener is registered
    const secondInstanceListeners = harness.appListeners.get('second-instance') ?? [];
    expect(secondInstanceListeners.length).toBeGreaterThanOrEqual(1);

    // 2. When CLOSURE_BACKGROUND_WINDOW !== '1' and window is minimized -> restore(), show(), focus()
    delete process.env.CLOSURE_BACKGROUND_WINDOW;
    delete process.env.ORISON_BACKGROUND_WINDOW;
    harness.windowState.minimized = true;
    secondInstanceListeners[0]!();
    expect(harness.windowState.restore).toHaveBeenCalledOnce();
    expect(harness.windowState.show).toHaveBeenCalledOnce();
    expect(harness.windowState.focus).toHaveBeenCalledOnce();

    // 3. When CLOSURE_BACKGROUND_WINDOW === '1' -> does NOT restore/show/focus
    harness.windowState.restore.mockClear();
    harness.windowState.show.mockClear();
    harness.windowState.focus.mockClear();
    process.env.CLOSURE_BACKGROUND_WINDOW = '1';
    expect(mod.focusMainWindowOnSecondInstance()).toBe(false);
    secondInstanceListeners[0]!();
    expect(harness.windowState.restore).not.toHaveBeenCalled();
    expect(harness.windowState.show).not.toHaveBeenCalled();
    expect(harness.windowState.focus).not.toHaveBeenCalled();

    // 4. Phase 1 will-quit invokes unwatchProject() inside stopSyncWatchersAndRuntimes and settles cleanly
    const willQuitListeners = harness.appListeners.get('will-quit') ?? [];
    expect(willQuitListeners.length).toBeGreaterThanOrEqual(1);
    willQuitListeners[0]!({ preventDefault: vi.fn() });
    expect(harness.unwatchProject).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(harness.exitApp).toHaveBeenCalledExactlyOnceWith(0));
  });
});
