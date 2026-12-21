import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
const quitControl = vi.hoisted(() => {
  let release!: () => void;
  let joined!: () => void;
  const close = new Promise<void>((resolve) => {
    release = resolve;
  });
  const terminal = new Promise<void>((resolve) => {
    joined = resolve;
  });
  return {
    close: vi.fn(() => close),
    release,
    joined,
    terminal,
    on: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(),
  };
});
vi.mock('../main/runtime/piDurable/globalMaterialOwner', () => ({
  closeAllGlobalMaterialOwners: quitControl.close,
  readGlobalMaterialOwnerBinding: () => {
    throw new Error('existing journal absent in isolated wiring fixture');
  },
  openGlobalMaterialOwner: vi.fn(),
}));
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
// E9.2 W2（D-2）：main/index.ts registerAllIpc 装配序列——wireBundledSkillsDir() 调用行
// 在位钉死（mirror mainIndexTextAgentWiring.test.ts 的 import '../main/index' 先例）。
//
// 病根面：wireBundledSkillsDir() 调用块若被删（重构/合并冲突），bundled 方法论库根永不
// 注入 catalog → 新项目零官方方法论可发现，用户面零信号且零测试红。本套把
// process.resourcesPath 指向带 skills/ 子目录的临时目录（打包候选 existsSync 命中），
// 断言 setBundledSkillsRoots 恰被调用一次。删调用行 → spy 零调用 → 红。
// ─────────────────────────────────────────────────────────────────────────────

const {
  setBundledSkillsRootsSpy,
  setPromptsBaseDirSpy,
  setRestoreRunCheckerSpy,
  restoreRunActiveStub,
  wireBackupSchedulerSpy,
  packagedResourcesDir,
  windowLoadSpy,
  startup,
  fatalSpy,
  registerGitSpy,
  captureRestoreStub,
} = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  // wireBundledSkillsDir / wireAgentPromptsDir 打包态候选取 process.resourcesPath——
  // plain Node 无此全局，不设则 path.join(undefined) 抛。指向带 skills/ 子目录的临时
  // 目录使打包候选命中（cwd 无关）。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orison-bundled-skills-wiring-'));
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'user-data'), { recursive: true });
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: dir, configurable: true } }),
  );
  return {
    setBundledSkillsRootsSpy: vi.fn(),
    setPromptsBaseDirSpy: vi.fn(),
    setRestoreRunCheckerSpy: vi.fn(),
    registerGitSpy: vi.fn(),
    captureRestoreStub: vi.fn(),
    restoreRunActiveStub: vi.fn(() => false),
    wireBackupSchedulerSpy: vi.fn(),
    packagedResourcesDir: dir,
    windowLoadSpy: vi.fn(),
    startup: { completion: undefined as Promise<unknown> | undefined },
    fatalSpy: vi.fn(),
  };
});

afterAll(() => {
  vi.unstubAllGlobals();
  // Retain the owned fixture under the runner's private TEMP for inspection.
});

// 基础面（mirror mainIndexTextAgentWiring：打包态跳过 CDP 块 + db/updater 隔离）。
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: () => ({
      then: (ready: () => unknown) => {
        const completion = Promise.resolve().then(ready);
        startup.completion = completion;
        void completion.catch(() => {}); // Assertions below retain the actual startup error.
        return completion;
      },
    }),
    getVersion: () => '0.0.0-test',
    getPath: (name: string) =>
      name === 'userData' ? path.join(packagedResourcesDir, 'user-data') : process.cwd(),
    getAppPath: () => process.cwd(),
    on: quitControl.on,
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
    loadURL = vi.fn();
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
    error: vi.fn((fields: { phase?: string }, message?: string) => {
      if (
        (fields.phase === 'drain' || fields.phase === 'deadline') &&
        message === 'native shutdown failed; native receipts retained'
      )
        quitControl.joined();
    }),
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
vi.mock('../main/windowState', () => ({ loadWindowState: () => null, trackWindowState: vi.fn() }));
vi.mock('../main/orisonFileProtocol', () => ({
  fetchOrisonFile: vi.fn(),
  fetchClosureFile: vi.fn(),
}));

// Keep native/runtime imports inert while exercising main's real wiring.
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  disposeAllSessionTranscriptSinks: vi.fn(),
  setPromptsBaseDir: setPromptsBaseDirSpy,
  setBundledSkillsRoots: setBundledSkillsRootsSpy,
  setPostWorldMergeUndercurrentReconciler: vi.fn(),
  getPostWorldMergeUndercurrentReconciler: vi.fn(),
  setWorldSimTickScheduler: vi.fn(),
  getWorldSimTickScheduler: vi.fn(),
  setFocusedWorldAmendmentBridge: vi.fn(),
}));
vi.mock('../main/bootstrap/privateProfile', () => ({
  privateProfileBootstrapResult: { active: false },
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  disposeAgyBridgeRuntime: vi.fn(),
}));
vi.mock('../main/model/localLlama/production', () => ({
  createProductionLocalLlama: vi.fn(async () => ({ supplied: false, reason: 'manifest-missing' })),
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
  closeAllDialogueHosts: vi.fn(async () => {}),
  sealNativeDialogueForRestore: restoreAssembly.native,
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
  runRoutedNativeOneShot: vi.fn(),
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

// ── whenReady 序列的装配面全量 spy（唯一真身 = 本套断言的注入缝）──
// （mock 键随 09-25 工作区通道切换换名：reconcileTextAgentAtStartupProduction →
// migrateLegacyGlobalTextAgentProduction——复审 F-02。）
vi.mock('../main/ipc/agyTextAgentIpc', () => ({
  migrateLegacyGlobalTextAgentProduction: vi.fn(),
  registerAgyTextAgentIpc: vi.fn(),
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
// notifyUI 仍被 main/index 的 outline:changed 订阅真消费；subscribeToolEventsInternal 随
// 模块导出面保留（backupScheduler 在本套被整体 mock，不真消费它）。
vi.mock('../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
  subscribeToolEventsInternal: () => () => {},
}));
// C4.2 W1：backupScheduler 装配钉死——main/index 的 wireBackupScheduler() 调用行若被删
//（重构/合并冲突），自动备份触发面（saveProject 汇聚点 + chapter/file 写盘事件）整体静默
// 失效且零测试红。mock 全导出面（will-quit 兜底三符号 + 装配函数），spy 断言删调用行 → 红。
vi.mock('../main/ipc/backupScheduler', () => ({
  sealBackupSchedulerForRestore: restoreAssembly.backup,
  wireBackupScheduler: wireBackupSchedulerSpy,
  hasBackupSchedulerPendingWork: () => false,
  flushAllForQuitWithBudget: vi.fn(async () => {}),
  AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS: 2_000,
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
  sweepStaleBridgeHomes: vi.fn(async () => {}),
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
vi.mock('../main/ipc/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: captureRestoreStub,
}));
vi.mock('../main/ipc/gitIpc', () => ({
  isGitRepo: vi.fn(async () => false),
  registerGitIpc: registerGitSpy,
  setRestoreProjectRunChecker: setRestoreRunCheckerSpy,
  setRestoreSourceReconciler: restoreAssembly.setReconciler,
}));
// C4.2 W2：agentIpc mock 同步 main/index 新消费的 isProjectLeaderRunActive 导出。
vi.mock('../main/ipc/agentIpc', () => ({
  sealAgentRunsForRestore: restoreAssembly.agent,
  registerAgentIpc: vi.fn(),
  getAgentRuntime: vi.fn(),
  isProjectLeaderRunActive: restoreRunActiveStub,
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

// 触发 whenReady 装配序列（import 即注册 .then 回调——promise 立刻 resolve）。
import '../main/index';
import { app } from 'electron';

describe('main/index whenReady 装配序列——bundled 方法论库根注入缝（E9.2 D-2）', () => {
  it('wireBundledSkillsDir 在装配序列在位（删调用块 → 零调用 → 红）', async () => {
    expect(startup.completion).toBeDefined();
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    await vi.waitFor(() => {
      expect(windowLoadSpy).toHaveBeenCalledTimes(1);
    });
    expect(setBundledSkillsRootsSpy).toHaveBeenCalledTimes(1);
    expect(setBundledSkillsRootsSpy).toHaveBeenCalledWith([
      path.join(packagedResourcesDir, 'skills'),
    ]);
  });
});

// C4.2 W2（design §2.2 / D5）：restore 在途 run 拦截的注入缝装配——main/index 把
// agentIpc.isProjectLeaderRunActive（生产判定单源）装进 gitIpc.setRestoreProjectRunChecker。
// 漏装配 = 拦截静默失效（gitIpc 侧 fail-open 放行），删装配行 → spy 零调用 → 红。
describe('main/index whenReady 装配序列——restore 在途 run 拦截注入缝（C4.2 W2 D5）', () => {
  it('restore admission receives the synchronous production capture factory', async () => {
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    expect(registerGitSpy).toHaveBeenCalledTimes(1);
    expect(registerGitSpy).toHaveBeenCalledWith(
      captureRestoreStub,
      expect.any(Function),
      expect.any(Function),
    );
  });
  it('restore coordinator receives all synchronous holds and the actual git-restore observer channel', async () => {
    await startup.completion;
    expect(restoreAssembly.factory).toHaveBeenCalledTimes(1);
    const services = restoreAssembly.factory.mock.calls[0][0] as {
      sealResources(owner: unknown): void;
    };
    services.sealResources({});
    expect(restoreAssembly.order).toEqual([
      'agent',
      'native',
      'backup',
      'watchers',
      'materials',
      'transcripts',
    ]);
    expect(restoreAssembly.setReconciler).toHaveBeenCalledTimes(1);
    const reconcile = restoreAssembly.setReconciler.mock.calls[0][0] as (
      project: string,
    ) => Promise<unknown>;
    expect(await reconcile('fixture-project')).toEqual({
      state: 'completed',
      totalFailures: 0,
      failures: [],
    });
    expect(restoreAssembly.reconcile).toHaveBeenCalledWith('fixture-project', {
      channel: 'git-restore',
    });
    restoreAssembly.reconcile.mockReturnValueOnce({
      observed: {},
      failures: ['failed actual source'],
    });
    expect(await reconcile('fixture-project')).toMatchObject({
      state: 'failed',
      totalFailures: 1,
      failures: ['failed actual source'],
      errorCode: 'reconcile-failed',
    });
  });
  it('setRestoreProjectRunChecker 收到 agentIpc 的 isProjectLeaderRunActive（删装配行 → 零调用 → 红）', async () => {
    expect(startup.completion).toBeDefined();
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    await vi.waitFor(() => {
      expect(windowLoadSpy).toHaveBeenCalledTimes(1);
    });
    expect(setRestoreRunCheckerSpy).toHaveBeenCalledTimes(1);
    expect(setRestoreRunCheckerSpy).toHaveBeenCalledWith(restoreRunActiveStub);
  });
});

// C4.2 W1（design §1）：备份调度器触发面装配——main/index registerAllIpc 调
// wireBackupScheduler（saveProject 汇聚点 + 内部事件面订阅，幂等守卫在模块内）。
// 漏装配 = 自动备份整体静默失效，删调用行 → spy 零调用 → 红。
describe('main/index whenReady 装配序列——备份调度器接线（C4.2 W1）', () => {
  it('wireBackupScheduler 在装配序列在位（删调用行 → 零调用 → 红）', async () => {
    expect(startup.completion).toBeDefined();
    await startup.completion;
    expect(fatalSpy.mock.calls).toEqual([]);
    await vi.waitFor(() => {
      expect(windowLoadSpy).toHaveBeenCalledTimes(1);
    });
    expect(wireBackupSchedulerSpy).toHaveBeenCalledTimes(1);
  });
});

it('CR158 the real will-quit entry reaches its overall deadline without claiming an unsettled drain completed', async () => {
  await startup.completion;
  const willQuit = quitControl.on.mock.calls.find(([event]) => event === 'will-quit')?.[1];
  if (!willQuit) throw new Error('will-quit callback missing');
  vi.useFakeTimers();
  try {
    const preventDefault = vi.fn();
    willQuit({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(quitControl.close).toHaveBeenCalledOnce();
    expect(app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
  } finally {
    quitControl.release();
    await quitControl.terminal;
    const didQuit = quitControl.on.mock.calls.find(([event]) => event === 'quit')?.[1];
    expect(didQuit, 'original quit watchdog cleanup callback missing').toBeDefined();
    didQuit?.();
    vi.useRealTimers();
  }
});
