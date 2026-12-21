import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
const restoreAssembly = vi.hoisted(() => {
  const order: string[] = [];
  return {
    order,
    execute: vi.fn(),
    factory: vi.fn(),
    setReconciler: vi.fn(),
    reconcile: vi.fn(() => ({ observed: {}, failures: [] as string[] })),
    agent: vi.fn(() => {
      order.push('agent');
    }),
    native: vi.fn(() => {
      order.push('native');
    }),
    backup: vi.fn(() => {
      order.push('backup');
    }),
    watchers: vi.fn(() => {
      order.push('watchers');
    }),
    materials: vi.fn(() => {
      order.push('materials');
    }),
    transcripts: vi.fn(() => {
      order.push('transcripts');
    }),
  };
});
vi.mock('../main/ipc/gitRestoreCoordinator', () => ({
  createGitRestoreCoordinator: (services: unknown) => {
    restoreAssembly.factory(services);
    return restoreAssembly.execute;
  },
  createGitBranchSwitchCoordinator: () => vi.fn(),
}));
vi.mock('../main/ipc/safeDeleteCoordinator', () => ({ registerSafeDeleteIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/cardSchemaAndGraphHandlers', () => ({
  registerCardSchemaIpc: vi.fn(),
}));
vi.mock('../main/ipc/deepInquiryIpc', () => ({ registerDeepInquiryIpc: vi.fn() }));
vi.mock('../main/runtime/deepInquiry/resumabilityBridge', () => ({
  reconcileAllStaleDeepInquiryWorkOnStartup: () => ({
    reconciledRuns: 0,
    reconciledReadingSessions: 0,
  }),
}));
vi.mock('../main/runtime/deepInquiry/sqliteStore', () => ({ closeAllDeepInquiryStores: vi.fn() }));
vi.mock('../main/observability/runtime', () => ({
  startObservability: vi.fn(),
  stopObservability: vi.fn(),
}));
vi.mock('../main/observability/startup', () => ({ writeStartupSummary: vi.fn(() => 'written') }));
vi.mock('../main/ipc/showcaseSandboxIpc', () => ({ registerShowcaseSandboxIpc: vi.fn() }));
vi.mock('../main/ipc/projectOpenCoordinator', () => ({
  cancelAllProjectOpenSessions: vi.fn(),
  isAnyProjectHydratingCriticalStage: () => false,
}));
vi.mock('../main/runtime/cliBridge/antigravityAcpHostPool', () => ({
  disposeAntigravityAcpHostPool: vi.fn(async () => {}),
}));
vi.mock('../main/fs/sourceObserver', () => ({
  reconcileProjectSources: restoreAssembly.reconcile,
}));
vi.mock('../main/runtime/restoreResourceHolds', () => ({
  sealProjectWatchersForRestore: restoreAssembly.watchers,
  sealProjectTranscriptsForRestore: restoreAssembly.transcripts,
}));

// ─────────────────────────────────────────────────────────────────────────────
// 09-19 CLI 白名单 CR-8 → 09-25 工作区通道切换改锚：main/index.ts whenReady 装配序列
// ——文本 Agent 遗留全局文件一次性迁移调用在位钉死（mirror registryInitFailure.test.ts
// 的 import '../main/index' 先例）。
//
// 病根面：`migrateLegacyGlobalTextAgentProduction()` 调用块若被删除（重构/合并冲突），
// 「α 遗留全局文件清理」的 R6 承诺静默失效——旧装机用户的全局 closure-text/ 永不清理
//（agent 列表可见性 + 卫生问题），用户面零信号且零测试红。本套直跑 whenReady 全序列
//（whenReady 立即 resolve）——除被断言的两点外全部装配面 mock 成 spy（不触 db/native/
// fs/网络），断言迁移恰被调用一次 + registerAllIpc 的注册行同在。删调用块 → spy 零调用
// → 红。
// ─────────────────────────────────────────────────────────────────────────────

const {
  migrateSpy,
  registerTextAgentIpcSpy,
  bridgeSweepSpy,
  windowLoadSpy,
  registerManuscriptExportIpcSpy,
  registerSourceLifecycleIpcSpy,
  registerSourceUpdatesIpcSpy,
  registerWorkbenchIpcSpy,
  registerAgentIpcSpy,
  getAgentRuntimeSpy,
  nativeOneShotSpy,
  startup,
  fatalSpy,
} = vi.hoisted(() => {
  // wireAgentPromptsDir 打包态候选取 process.resourcesPath——plain Node 无此全局，
  // 不设则 path.join(undefined) 抛（本套跑真 registerAllIpc，该分支非 mock 面）。
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: process.cwd(), configurable: true } }),
  );
  return {
    migrateSpy: vi.fn(),
    registerTextAgentIpcSpy: vi.fn(),
    bridgeSweepSpy: vi.fn(async () => ({ removed: [], skipped: [] })),
    windowLoadSpy: vi.fn(),
    registerManuscriptExportIpcSpy: vi.fn(),
    registerSourceLifecycleIpcSpy: vi.fn(),
    registerSourceUpdatesIpcSpy: vi.fn(),
    registerWorkbenchIpcSpy: vi.fn<(deps: { runtime: () => unknown }) => void>(),
    registerAgentIpcSpy: vi.fn(),
    getAgentRuntimeSpy: vi.fn(() => ({ fixture: 'current-runtime' })),
    nativeOneShotSpy: vi.fn(),
    fatalSpy: vi.fn(),
    startup: { completion: undefined as Promise<unknown> | undefined },
  };
});

afterAll(() => vi.unstubAllGlobals());

// 基础面（mirror registryInitFailure：打包态跳过 CDP 块 + db/updater 隔离）。
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    // 立即 resolve：whenReady 装配序列真跑（本套的断言对象就在序列里）。
    whenReady: () => ({
      then: (ready: () => unknown) => {
        const completion = Promise.resolve().then(ready);
        startup.completion = completion;
        void completion.catch(() => {}); // Assertions await the original promise and report its actual failure.
        return completion;
      },
    }),
    getVersion: () => '0.0.0-test',
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    on: vi.fn(),
    exit: vi.fn(),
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
    loadFile = windowLoadSpy;
    loadURL = windowLoadSpy;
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

vi.mock('electron-updater', () => ({ default: {} }));
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    fatal: fatalSpy,
    error: vi.fn(),
  }),
  getLogsDirPath: () => process.cwd(),
  installGlobalErrorHandlers: vi.fn(),
  closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
}));
vi.mock('../main/db', () => ({
  getDb: vi.fn(() => ({})),
  closeDb: vi.fn(),
  registerManagedDbCloser: vi.fn(),
}));
// SDK/NWM production resources are covered by their own lifecycle fixture.
vi.mock('../main/graphRag/applicationProduction', () => ({
  createProductionSdkNwmApplication: () => ({
    close: vi.fn(async () => {}),
    embeddingChanged: vi.fn(async () => {}),
  }),
  scheduleBestEffortSdkNwmPostWriteRefresh: vi.fn(),
}));
vi.mock('../main/ipc/sdkNwmIpc', () => ({ registerSdkNwmIpc: vi.fn(() => vi.fn()) }));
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
vi.mock('../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission: vi.fn(),
  closeVectorIntegration: vi.fn(),
}));
vi.mock('../main/studioProtocol', () => ({
  fetchStudioResource: vi.fn(),
  STUDIO_CSP: 'fixture-policy',
  STUDIO_ORIGIN: 'closure-studio://local',
}));
vi.mock('../main/ipc/imageStudioIpc', () => ({ registerImageStudioIpc: vi.fn() }));
vi.mock('../main/ipc/scenePlanIpc', () => ({ registerScenePlanIpc: vi.fn() }));
vi.mock('../main/ipc/chatgptIpc', () => ({ registerChatGPTIpc: vi.fn() }));
vi.mock('../main/windowState', () => ({ loadWindowState: () => null, trackWindowState: vi.fn() }));
vi.mock('../main/orisonFileProtocol', () => ({
  fetchOrisonFile: vi.fn(),
  fetchClosureFile: vi.fn(),
}));
// Keep main's real composition sequence, but never evaluate native adapters or SDKs.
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
vi.mock('../main/runtime/piDurable/globalMaterialOwner', () => ({
  closeAllGlobalMaterialOwners: vi.fn(),
}));
vi.mock('../main/model/mineruRuntimeProduction', () => ({
  supplyProductionMineruRuntimeResources: vi.fn(async () => ({
    supplied: false,
    reason: 'manifest-missing',
  })),
}));
vi.mock('../main/research/documentParseService', () => ({
  withDocumentParseLocalQuiescence: vi.fn(async <T>(_ep: string, work: () => Promise<T>) => work()),
  getDocumentParseIndexResources: vi.fn(),
  withDocumentParseNativeOwnerOpening: <T>(open: () => T): T => open(),
  sealDocumentParseIntake: vi.fn(() => {
    throw new Error('No quit/restore is executed by this startup fixture');
  }),
}));
vi.mock('../main/model/embeddingSettingsProduction', () => ({
  createProductionEmbeddingSettings: vi.fn(() => ({
    sharedLocalResources: {},
    restoreStartup: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    stopAdmission: vi.fn(),
    prepareQuit: vi.fn(async () => {}),
    finishQuit: vi.fn(async () => {}),
  })),
}));
vi.mock('../main/model/localLlama/production', () => ({
  createProductionLocalLlama: vi.fn(async () => ({ supplied: false, reason: 'manifest-missing' })),
}));
vi.mock('../main/ipc/embeddingSettingsIpc', () => ({ registerEmbeddingSettingsIpc: vi.fn() }));
vi.mock('../main/model/rerankerResourcesProduction', () => ({
  createProductionRerankerResources: vi.fn(() => ({
    currentProvider: undefined,
    close: vi.fn(async () => {}),
  })),
}));
vi.mock('../main/ipc/rerankerResourcesIpc', () => ({ registerRerankerResourcesIpc: vi.fn() }));
vi.mock('../main/db/closureRerank', () => ({ setLocalRerankResolver: vi.fn() }));
vi.mock('../main/ipc/rerankAssignmentResolver', () => ({
  createRerankAssignmentResolver: vi.fn(() => vi.fn()),
}));
vi.mock('../main/auth/chatgpt/production', () => ({
  createProductionChatGPTAuth: () => undefined,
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
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  rememberAppliedMaterial: vi.fn(),
  resolveInitialWindowMaterial: () => ({ options: {}, resolution: {}, state: {} }),
}));
vi.mock('../main/ipc/toolGatewayInstall', () => ({ installToolGatewayShellCore: vi.fn() }));
vi.mock('../main/ipc/durableGatewayInstall', () => ({
  closeDurableGatewayOnQuit: vi.fn(),
  installDurableGatewayShellCore: vi.fn(),
  runDurableStartupRecovery: vi.fn(async () => {}),
  stopDurableRuntimeAdmission: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  closeAllDialogueHosts: vi.fn(),
  sealNativeDialogueForRestore: restoreAssembly.native,
  readProjectDocumentParseIndex: vi.fn(),
  setNativeLocalDecisionRuntimeResolver: vi.fn(),
  routeNativeDocSummaryForProject: vi.fn(),
}));
vi.mock('../main/ipc/enhancedGenerationRuntimeIpc', () => ({
  registerEnhancedGenerationRuntimeIpc: vi.fn(),
}));
vi.mock('../main/runtime/codeMode/resources', () => ({ configureCodeModeResources: vi.fn() }));
vi.mock('../main/db/docSummaryNativeRoute', () => ({ setDocSummaryNativeRouter: vi.fn() }));
vi.mock('../main/db/docSummary', () => ({ DOC_SUMMARY_PROMPT: 'fixture-only' }));
vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot: nativeOneShotSpy,
}));
vi.mock('../main/ipc/manuscriptExportIpc', () => ({
  registerManuscriptExportIpc: registerManuscriptExportIpcSpy,
}));
vi.mock('../main/ipc/sourceLifecycleIpc', () => ({
  registerSourceLifecycleIpc: registerSourceLifecycleIpcSpy,
}));
vi.mock('../main/ipc/sourceUpdatesIpc', () => ({
  registerSourceUpdatesIpc: registerSourceUpdatesIpcSpy,
}));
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
vi.mock('../main/ipc/workbenchIpc', () => ({ registerWorkbenchIpc: registerWorkbenchIpcSpy }));
vi.mock('../main/ipc/mcpEntryIpc', () => ({ registerMcpEntryIpc: vi.fn() }));
vi.mock('../main/ipc/researchActivityIpc', () => ({ registerResearchActivityIpc: vi.fn() }));
vi.mock('../main/ipc/researchDomainIpc', () => ({ registerResearchDomainIpc: vi.fn() }));
vi.mock('../main/ipc/researchMaterialIpc', () => ({ registerResearchMaterialIpc: vi.fn() }));
vi.mock('../main/ipc/browserResearchIpc', () => ({ registerBrowserResearchIpc: vi.fn() }));
vi.mock('../main/research/browserHost', () => ({
  browserResearchHost: { closeAll: vi.fn(async () => {}) },
}));
vi.mock('../main/ipc/researchAuthorIpc', () => ({ registerResearchAuthorIpc: vi.fn() }));
vi.mock('../main/model/localLlama/h2oResourceService', () => ({
  createH2oResourceService: vi.fn(() => ({
    getDecisionRuntime: () => undefined,
    getActiveRegistration: () => undefined,
    close: vi.fn(async () => {}),
  })),
}));
vi.mock('../main/ipc/localLlamaResourcesIpc', () => ({
  registerLocalLlamaResourcesIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/model/optionalDecisionRunner', () => ({
  setOptionalDecisionLocalRuntimeResolver: vi.fn(),
}));
vi.mock('../main/auth/openrouter/service', () => ({
  createProductionOpenRouterService: vi.fn(() => ({
    cancelSignIn: vi.fn(async () => ({ ok: true })),
  })),
}));
vi.mock('../main/ipc/openrouterIpc', () => ({ registerOpenRouterIpc: vi.fn(() => vi.fn()) }));
vi.mock('../main/ipc/backupScheduler', () => ({
  sealBackupSchedulerForRestore: restoreAssembly.backup,
  wireBackupScheduler: vi.fn(),
  hasBackupSchedulerPendingWork: () => false,
  flushAllForQuitWithBudget: vi.fn(async () => {}),
  AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS: 2_000,
}));

// ── whenReady 序列的装配面全量 spy（唯一真身 = 本套断言的两点）──
vi.mock('../main/ipc/agyTextAgentIpc', () => ({
  migrateLegacyGlobalTextAgentProduction: migrateSpy,
  registerAgyTextAgentIpc: registerTextAgentIpcSpy,
}));
vi.mock('../main/ipc/projectIpc', () => ({
  setUnwatchProjectRunChecker: vi.fn(),
  registerProjectIpc: vi.fn(),
  getSenderWatchedProjectAssociation: vi.fn(),
  getSenderWatchedProjectRegistrationIdentity: vi.fn(),
}));
vi.mock('../main/ipc/pathGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/pathGuard')>()),
  initProjectsRoot: vi.fn(),
}));
vi.mock('../main/ipc/windowIpc', () => ({ registerWindowIpc: vi.fn() }));
vi.mock('../main/ipc/configIpc', () => ({
  registerConfigIpc: vi.fn(),
  setUserPreferencesChangedListener: vi.fn(),
  readUserPreferencesFromDisk: () => ({}),
  applyResearchProxyFromDisk: vi.fn(),
  readModelConfigFromDisk: () => ({ keys: [] }),
  updateModelConfigFromMain: vi.fn((fn: (c: unknown) => unknown) => fn({ keys: [] })),
  getModelDir: () => process.cwd(),
}));
vi.mock('../main/ipc/fieldSyncIpc', () => ({ registerFieldSyncIpc: vi.fn() }));
// C4.2 W1：wireBackupScheduler 消费 subscribeToolEventsInternal——mock 同步新导出（返回退订函数）。
vi.mock('../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
  subscribeToolEventsInternal: () => () => {},
}));
vi.mock('../main/sync', () => ({
  subscribeProjectSaved: vi.fn(),
  saveProject: vi.fn(),
  loadProject: vi.fn(),
}));
vi.mock('../main/ipc/modelProviderIpc', () => ({ registerModelProviderIpc: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  registerModelGatewayIpc: vi.fn(),
  resolveDefaultNativeModelRef: vi.fn(),
  resolveModel: vi.fn(),
  createSsrfGuardedImageDownloadFetch: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/agyBridge', () => ({
  installShellAgyBridgeCore: vi.fn(() => ({ activeSessions: () => [] })),
  setProductionAgyBridgeRuntime: vi.fn(),
  sweepStaleBridgeHomes: bridgeSweepSpy,
  defaultAgyBridgeHomeRoot: () => process.cwd(),
  getProductionAgyBridgeRegistry: () => undefined,
}));
vi.mock('../main/ipc/agyBridgeIpc', () => ({
  registerAgyBridgeIpc: vi.fn(),
  wasAgyBridgeUsed: () => false,
}));
vi.mock('../main/ipc/usageIpc', () => ({
  installUsageMeteringProduction: vi.fn(),
  installBudgetGateProduction: vi.fn(),
  registerUsageIpc: vi.fn(),
}));
vi.mock('../main/db/llmUsageLedgerRepository', () => ({ pruneExpiredLedger: () => 0 }));
vi.mock('../main/ipc/taskIpc', () => ({ registerTaskIpc: vi.fn() }));
vi.mock('../main/ipc/assetIpc', () => ({ registerAssetIpc: vi.fn() }));
vi.mock('../main/ipc/logIpc', () => ({ registerLogIpc: vi.fn() }));
vi.mock('../main/ipc/updateIpc', () => ({
  registerUpdateIpc: vi.fn(),
  checkForUpdateOnStartup: vi.fn(),
}));
vi.mock('../main/ipc/nativeProjectAuthority', () => ({ captureAuthorizedNativeProject: vi.fn() }));
vi.mock('../main/ipc/gitIpc', () => ({
  isGitRepo: vi.fn(async () => false),
  registerGitIpc: vi.fn(),
  setRestoreProjectRunChecker: vi.fn(),
  setRestoreSourceReconciler: restoreAssembly.setReconciler,
}));
// C4.2 W2：agentIpc mock 同步 main/index 新消费的 isProjectLeaderRunActive 导出
//（mock 工厂缺导出 = 访问即抛——main/index registerAllIpc 装配行读该绑定）。
vi.mock('../main/ipc/agentIpc', () => ({
  sealAgentRunsForRestore: restoreAssembly.agent,
  registerAgentIpc: registerAgentIpcSpy,
  getAgentRuntime: getAgentRuntimeSpy,
  isProjectLeaderRunActive: vi.fn(() => false),
}));
vi.mock('../main/ipc/closureCraftIpc', () => ({ registerClosureCraftIpc: vi.fn() }));
vi.mock('../main/ipc/closureIndexIpc', () => ({ registerClosureIndexIpc: vi.fn() }));
vi.mock('../main/ipc/closureChainIpc', () => ({ registerClosureChainIpc: vi.fn() }));
vi.mock('../main/ipc/authorProfileIpc', () => ({ registerAuthorProfileIpc: vi.fn() }));
vi.mock('../main/ipc/researchConfigIpc', () => ({ registerResearchConfigIpc: vi.fn() }));
vi.mock('../main/ipc/lintIpc', () => ({ registerLintIpc: vi.fn() }));
vi.mock('../main/ipc/worldIpc', () => ({ registerWorldIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/parseDocumentHandlers', () => ({
  registerInboxAttachmentIpc: vi.fn(),
  parseDocumentHandler: vi.fn(),
}));
vi.mock('../main/ipc/materialIpc', () => ({ registerMaterialIpc: vi.fn() }));
vi.mock('../main/ipc/toolHandlers/materialLLMCore', () => ({
  installMaterialLLMCoreProduction: vi.fn(),
}));
vi.mock('../main/ipc/toolHandlers/craftDistillLlmCore', () => ({
  installCraftDistillLlmCoreProduction: vi.fn(),
}));
vi.mock('../main/decon/deconLlmCore', () => ({ installDeconLlmCoreProduction: vi.fn() }));
vi.mock('../main/decon/deconJob', () => ({ reconcileStaleDeconJobsOnStartup: () => 0 }));
vi.mock('../main/db/closureCraftDistillRepository', () => ({ closeStaleRunningDistills: () => 0 }));
vi.mock('../main/ipc/craftIpc', () => ({ registerCraftIpc: vi.fn() }));
vi.mock('../main/ipc/deconIpc', () => ({ registerDeconIpc: vi.fn() }));
vi.mock('../main/db/materialIndexer', () => ({
  backfillGlobalMaterials: vi.fn(async () => {}),
  bindGlobalMaterialOwner: vi.fn(),
  captureGlobalMaterialOwnerReadWitness: vi.fn(),
  readGlobalDocumentParseIndex: vi.fn(),
  sealGlobalMaterialResourcesForMaintenance: vi.fn(),
  sealMaterialResourcesForRestore: restoreAssembly.materials,
}));
vi.mock('../main/db/materialWatcher', () => ({
  startGlobalMaterialWatcher: vi.fn(),
  stopGlobalMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/db/closureCraftIndexer', () => ({ scanAndReindexCraftKb: vi.fn(async () => {}) }));
vi.mock('../main/db/embeddingIndexReconcile', () => ({
  reconcileEmbeddingIndexOnStartup: vi.fn(async () => {}),
}));
vi.mock('../main/db/craftKbWatcher', () => ({
  startCraftKbWatcher: vi.fn(),
  stopCraftKbWatcher: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({ stopAssetCardsWatcher: vi.fn() }));
vi.mock('../main/db/settingMdWatcher', () => ({ stopSettingMdWatcher: vi.fn() }));
vi.mock('../main/db/chapterChunkWatcher', () => ({ stopChapterChunkWatcher: vi.fn() }));

// Each case joins the actual Main startup, matching rerankerMainWiring's pattern.
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  startup.completion = undefined;
  await import('../main/index');
  expect(startup.completion).toBeDefined();
  await startup.completion;
}, 30_000);

describe('main/index whenReady 装配序列——文本 Agent 遗留迁移接线（CR-8 → 09-25 通道切换改锚）', () => {
  it('启动完成并保留迁移/IPC，同时不清扫未证明归属的残留目录', async () => {
    expect(startup.completion).toBeDefined();
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    // 窗口加载在旧清扫位置之后；仅断言零调用会把提前抛错误当作安全通过。
    await vi.waitFor(() => {
      expect(windowLoadSpy).toHaveBeenCalledTimes(1);
    });
    expect(migrateSpy).toHaveBeenCalledTimes(1);
    expect(registerTextAgentIpcSpy).toHaveBeenCalledTimes(1);
    expect(bridgeSweepSpy).not.toHaveBeenCalled();
  });

  it('registers export reads once and gives workbench the live runtime getter before renderer load', async () => {
    expect(startup.completion).toBeDefined();
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    await vi.waitFor(() => expect(windowLoadSpy).toHaveBeenCalledTimes(1));
    expect(registerManuscriptExportIpcSpy).toHaveBeenCalledExactlyOnceWith();
    expect(registerSourceLifecycleIpcSpy).toHaveBeenCalledExactlyOnceWith();
    expect(registerSourceUpdatesIpcSpy).toHaveBeenCalledExactlyOnceWith();
    expect(registerSourceUpdatesIpcSpy.mock.invocationCallOrder[0]).toBeLessThan(
      windowLoadSpy.mock.invocationCallOrder[0]!,
    );
    expect(registerSourceLifecycleIpcSpy.mock.invocationCallOrder[0]).toBeLessThan(
      windowLoadSpy.mock.invocationCallOrder[0]!,
    );
    expect(registerAgentIpcSpy).toHaveBeenCalledTimes(1);
    expect(registerWorkbenchIpcSpy).toHaveBeenCalledExactlyOnceWith({
      runtime: getAgentRuntimeSpy,
    });
    expect(registerAgentIpcSpy.mock.invocationCallOrder[0]).toBeLessThan(
      registerWorkbenchIpcSpy.mock.invocationCallOrder[0]!,
    );
    expect(registerManuscriptExportIpcSpy.mock.invocationCallOrder[0]).toBeLessThan(
      windowLoadSpy.mock.invocationCallOrder[0]!,
    );
    expect(registerWorkbenchIpcSpy.mock.invocationCallOrder[0]).toBeLessThan(
      windowLoadSpy.mock.invocationCallOrder[0]!,
    );
    expect(getAgentRuntimeSpy).not.toHaveBeenCalled();
    expect(nativeOneShotSpy).not.toHaveBeenCalled();
    // Replacing the runtime after startup must be visible to the registered factory.
    const runtime = { fixture: 'replacement-runtime' };
    getAgentRuntimeSpy.mockReturnValueOnce(runtime);
    expect(registerWorkbenchIpcSpy.mock.calls[0]![0].runtime()).toBe(runtime);
    expect(getAgentRuntimeSpy).toHaveBeenCalledExactlyOnceWith();
  });
});
