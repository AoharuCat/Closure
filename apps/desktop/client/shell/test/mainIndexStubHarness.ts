import { vi } from 'vitest';

export type MainIndexStubFactory = (importOriginal: <T = unknown>() => Promise<T>) => unknown;

export interface MainIndexStubOptions {
  /** UserData path (or live getter) used by default electron and configIpc stubs. */
  userDataDir?: string | (() => string | undefined);
  /** Module IDs intentionally left unmocked (e.g. real dialogueHostRegistry in quit-join suite). */
  exclude?: readonly string[];
  /** Per-module full override factories passed to vi.doMock (also registers extra modules). */
  overrides?: Readonly<Record<string, MainIndexStubFactory>>;
  /** Shallow-merged named export patches applied on top of default/override stubs. */
  patch?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface ElectronStubOptions {
  userDataDir?: string | (() => string | undefined);
  appVersion?: string;
  whenReady?: () => { then: (ready: () => unknown) => Promise<unknown> };
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  quit?: () => void;
  exit?: (code: number) => void;
  windowLoad?: (...args: unknown[]) => unknown;
  ipcHandle?: (...args: unknown[]) => unknown;
  protocolHandle?: (
    scheme: string,
    handler: (req: { url: string; method?: string }) => unknown,
  ) => void;
  windowState?: {
    destroyed?: boolean;
    minimized?: boolean;
    restore?: () => void;
    show?: () => void;
    focus?: () => void;
  };
}

const ud = (v?: string | (() => string | undefined)) =>
  (typeof v === 'function' ? v() : v) ?? process.cwd();
const n = () => vi.fn();
const an = () => vi.fn(async () => {});
const unsub = () => vi.fn(() => vi.fn());
const zero = () => 0;
const fal = () => false;
const undef = () => undefined;
const emptyObj = () => ({});
const emptySweep = async () => ({ removed: [], skipped: [] });
const emptyImg = () => ({ isEmpty: () => true });
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const kv = (keys: string, make: () => unknown) =>
  Object.fromEntries(keys.split(',').map((k) => [k, make()]));
const map =
  (keys: string, make: () => unknown = n, extra?: Record<string, unknown>) =>
  () => ({ ...kv(keys, make), ...extra });

export function createElectronStub(opts: ElectronStubOptions = {}) {
  const load = opts.windowLoad ?? n();
  const ws = opts.windowState;
  return {
    app: {
      isPackaged: true,
      requestSingleInstanceLock: () => true,
      getVersion: () => opts.appVersion ?? '0.5.0-test',
      getAppPath: () => process.cwd(),
      getPath: (k: string) => (k === 'userData' ? ud(opts.userDataDir) : process.cwd()),
      whenReady: opts.whenReady ?? (() => ({ then: () => Promise.resolve() })),
      on: opts.on ?? n(),
      once: n(),
      removeListener: n(),
      quit: opts.quit ?? n(),
      exit: opts.exit ?? n(),
      commandLine: { appendSwitch: n() },
    },
    BrowserWindow: class {
      webContents = {
        ...kv('on,once,setWindowOpenHandler,setZoomFactor', n),
        isDestroyed: fal,
        isLoading: fal,
      };
      constructor() {
        Object.assign(this, {
          ...kv('on,once,maximize', n),
          isDestroyed: () => ws?.destroyed ?? false,
          isMinimized: () => ws?.minimized ?? false,
          restore: ws?.restore ?? n(),
          show: ws?.show ?? n(),
          focus: ws?.focus ?? n(),
          loadFile: load,
          loadURL: load,
        });
      }
    },
    dialog: { showErrorBox: n() },
    ipcMain: { handle: opts.ipcHandle ?? n(), ...kv('on,removeListener,removeHandler', n) },
    protocol: { handle: opts.protocolHandle ?? n(), registerSchemesAsPrivileged: n() },
    session: { defaultSession: { webRequest: { onHeadersReceived: n() } } },
    Menu: { buildFromTemplate: vi.fn(emptyObj), setApplicationMenu: n() },
    Tray: class {
      constructor() {
        Object.assign(this, {
          ...kv('setToolTip,setContextMenu,setImage,on,destroy', n),
          isDestroyed: fal,
        });
      }
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({ isEmpty: () => true, resize: vi.fn(emptyImg) })),
      createEmpty: vi.fn(emptyImg),
    },
    powerMonitor: kv('on,off,removeListener', n),
  };
}

// `foo` -> ../main/ipc/fooIpc: { registerFooIpc: vi.fn() }
const SIMPLE_IPC =
  'asset,authorProfile,browserResearch,characterGraphExport,closureChain,closureCraft,closureIndex,craft,credits,decon,deepInquiry,embeddingSettings,enhancedGenerationRuntime,fieldSync,imageStudio,lint,log,manuscriptExport,material,mcpEntry,modelProvider,promiseWorkspace,researchActivity,researchAuthor,researchConfig,researchDomain,researchMaterial,scenePlan,sourceLifecycle,sourceUpdates,styleExemplar,task,window,workbench,world';
const UNSUB_IPC =
  'cocreationKernel,craftKbAndPresetHub,localLlamaResources,rerankerResources,sdkNwm,visualDirector,worldSimV2';

// Module path relative to `../main/` -> comma-separated export names.
const NOOP_TBL: Readonly<Record<string, string>> = {
  'ipc/chatgptIpc': 'registerChatGPTIpc',
  'ipc/register05xIpc': 'register05xIpc',
  'core/nativeProjectAuthority': 'captureAuthorizedNativeProject',
  'ipc/preWriteStyleContextBridge': 'registerTextModelReadinessProbeBridge',
  'ipc/safeDeleteCoordinator': 'registerSafeDeleteIpc',
  'ipc/toolGatewayInstall': 'installToolGatewayShellCore',
  'ipc/toolHandlers/cardSchemaAndGraphHandlers': 'registerCardSchemaIpc',
  'ipc/toolHandlers/craftDistillLlmCore': 'installCraftDistillLlmCoreProduction',
  'ipc/toolHandlers/materialLLMCore': 'installMaterialLLMCoreProduction',
  'ipc/toolHandlers/parseDocumentHandlers': 'registerInboxAttachmentIpc,parseDocumentHandler',
  'ipc/updateIpc': 'registerUpdateIpc,checkForUpdateOnStartup',
  'ipc/agyTextAgentIpc': 'migrateLegacyGlobalTextAgentProduction,registerAgyTextAgentIpc',
  'ipc/usageIpc': 'installUsageMeteringProduction,installBudgetGateProduction,registerUsageIpc',
  'ipc/projectIpc':
    'registerProjectIpc,setUnwatchProjectRunChecker,getSenderWatchedProjectAssociation,getSenderWatchedProjectRegistrationIdentity',
  'db/assetCardsWatcher': 'startAssetCardsWatcher,stopAssetCardsWatcher',
  'db/chapterChunkWatcher': 'startChapterChunkWatcher,stopChapterChunkWatcher',
  'db/closureRerank': 'setLocalRerankResolver',
  'db/craftKbWatcher': 'startCraftKbWatcher,stopCraftKbWatcher',
  '@closure/storage-engine/db/docSummaryNativeRoute': 'setDocSummaryNativeRouter',
  'db/materialWatcher':
    'startGlobalMaterialWatcher,stopGlobalMaterialWatcher,stopProjectMaterialWatcher',
  'db/settingMdWatcher': 'startSettingMdWatcher,stopSettingMdWatcher',
  'decon/deconLlmCore': 'installDeconLlmCoreProduction',
  'fs/projectWatcher': 'watchProject,unwatchProject,registerSelfWrite',
  '@closure/pi-runtime-host/model/optionalDecisionRunner': 'setOptionalDecisionLocalRuntimeResolver',
  'observability/runtime': 'startObservability,stopObservability',
  orisonFileProtocol: 'fetchOrisonFile,fetchClosureFile',
  '@closure/pi-runtime-host/runtime/codeMode/resources': 'configureCodeModeResources',
  '@closure/creative-domains/runtime/deepInquiry/sqliteStore': 'closeAllDeepInquiryStores',
  '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting': 'runRoutedNativeOneShot',
  'runtime/restoreResourceHolds': 'sealProjectWatchersForRestore,sealProjectTranscriptsForRestore',
  sync: 'subscribeProjectSaved,saveProject,loadProject',
  'bootstrap/globalMaterialFirstRelease':
    'openAndBindGlobalMaterialOwner,openAndBindGlobalMaterialOwnerForAuthor,initializeAndBindGlobalMaterialLibrary',
};
const ASYNC_TBL: Readonly<Record<string, string>> = {
  'db/closureCraftIndexer': 'scanAndReindexCraftKb',
  'db/derivedIndexBus': 'disposeDerivedIndexBus,cancelAndDrainProject',
  'db/embeddingIndexReconcile': 'reconcileEmbeddingIndexOnStartup',
  '@closure/shell-core/net/appProxyManager': 'initAppProxyManager,shutdownAppProxy',
  '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool': 'disposeAntigravityAcpHostPool',
  'runtime/deepInquiry/inquiryGraphV20': 'stopAndDrainAllInquiryRuns',
  'runtime/deepInquiry/readingEngine': 'stopAndDrainAllReadingSessions',
  'runtime/piDurable/globalMaterialOwner': 'closeAllGlobalMaterialOwners',
};
const UNSUB_TBL: Readonly<Record<string, string>> = {
  'atlas/registration':
    'registerAtlasSyncConflictInboxIpc,registerAtlasWorkspaceIpc,registerAtlasEcosystemIpc',
  'characterGraph/registration': 'registerCharacterGraphIpc',
  'ipc/openrouterIpc': 'registerOpenRouterIpc',
  'ipc/rerankAssignmentResolver': 'createRerankAssignmentResolver',
};

function buildDefaultFactories(
  userDataDir?: string | (() => string | undefined),
): Record<string, MainIndexStubFactory> {
  const f: Record<string, MainIndexStubFactory> = {};
  const set = (p: string, fn: MainIndexStubFactory) => {
    f[p.startsWith('@closure/') ? p : `../main/${p}`] = fn;
  };
  for (const x of SIMPLE_IPC.split(',')) set(`ipc/${x}Ipc`, map(`register${cap(x)}Ipc`));
  for (const x of UNSUB_IPC.split(',')) set(`ipc/${x}Ipc`, map(`register${cap(x)}Ipc`, unsub));
  for (const [p, s] of Object.entries(NOOP_TBL)) set(p, map(s));
  for (const [p, s] of Object.entries(ASYNC_TBL)) set(p, map(s, an));
  for (const [p, s] of Object.entries(UNSUB_TBL)) set(p, map(s, unsub));
  const noopRes = () => ({ supplied: false, reason: 'manifest-missing' });
  const desk =
    'disposeAllSessionTranscriptSinks,setBundledSkillsRoots,setPromptsBaseDir,setPostWorldMergeUndercurrentReconciler,getPostWorldMergeUndercurrentReconciler,setWorldSimTickScheduler,getWorldSimTickScheduler,setFocusedWorldAmendmentBridge,closeAllDbs,closeProjectSessionDb,setLeaderPersonaProvider';
  const mat =
    'bindGlobalMaterialOwner,captureGlobalMaterialOwnerReadWitness,readGlobalDocumentParseIndex,sealGlobalMaterialResourcesForMaintenance,sealMaterialResourcesForRestore';
  const dlg =
    'sealNativeDialogueForRestore,readProjectDocumentParseIndex,setNativeLocalDecisionRuntimeResolver,routeNativeDocSummaryForProject,captureNativeOperationForAuthor,captureResearchToolParentForProject';
  const h2o =
    'getDecisionRuntime,getTrackedDecisionRuntime,getColdStartDecisionRuntime,getActiveRegistration';
  const cfg = 'registerConfigIpc,setUserPreferencesChangedListener,applyResearchProxyFromDisk';
  const dur =
    'installDurableGatewayShellCore,stopDurableRuntimeAdmission,closeDurableGatewayOnQuit';
  const sb =
    'registerShowcaseSandboxIpc,installShowcasePathWriteGuard,assertNotShowcaseSandboxWrite,purgeShowcaseGlobalSqliteData';
  const gw = 'registerModelGatewayIpc,resolveModel';
  const git = 'registerGitIpc,setRestoreProjectRunChecker,setRestoreSourceReconciler';
  const custom: Readonly<Record<string, MainIndexStubFactory>> = {
    'bootstrap/privateProfile': () => ({ privateProfileBootstrapResult: { active: false } }),
    'bootstrap/ordinaryGlobalMaterialStartup': () => ({
      ordinaryAppInstanceAcquired: true,
      ordinaryGlobalMaterialStartup: {},
    }),
    'bootstrap/globalMaterialLegacyState': emptyObj,
    'bootstrap/mineruInstallation': () => ({
      createMainMineruInstallation: () => ({
        current: undefined,
        install: an(),
        seal: n(),
        retire: vi.fn(async (d: Promise<void>) => d),
      }),
    }),
    logger: () => ({
      getLogger: () => kv('info,debug,warn,fatal,error', n),
      getLogsDirPath: () => process.cwd(),
      installGlobalErrorHandlers: n(),
      closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
    }),
    'observability/startup': () => ({ writeStartupSummary: vi.fn(() => 'written') }),
    db: map('closeDb,closeAllDbs,registerManagedDbCloser', n, {
      getDb: vi.fn(emptyObj),
      isDbOpen: fal,
    }),
    'db/vectorIntegration': map(
      'stopVectorIntegrationAdmission,setVectorIntegrationColdStartHook',
      n,
      { closeVectorIntegration: vi.fn(async (cb: () => Promise<void>) => cb()) },
    ),
    'db/closureCraftDistillRepository': () => ({ closeStaleRunningDistills: zero }),
    'db/docSummary': () => ({ DOC_SUMMARY_PROMPT: 'fixture-only' }),
    'db/llmUsageLedgerRepository': () => ({ pruneExpiredLedger: zero }),
    'db/materialIndexer': map(mat, n, kv('backfillGlobalMaterials,backfillProjectMaterials', an)),
    'decon/deconJob': () => ({ reconcileStaleDeconJobsOnStartup: zero }),
    'fs/sourceObserver': map('reconcileProjectSources', n, {
      sourceLifecycleReadPort: {},
      resolveProjectWorkIdentity: () => ({ ok: false, errorKind: 'lifecycle-only-fixture' }),
    }),
    'graphRag/applicationProduction': map(
      'scheduleBestEffortSdkNwmPostWriteRefresh,cancelAllSdkNwmPendingPostWriteRefreshes',
      n,
      { createProductionSdkNwmApplication: () => kv('close,embeddingChanged', an) },
    ),
    'imageStudio/studioPreferencesStore': () => ({
      scrubLegacyStudioPreferencesOnStartup: () => ({ scrubbedFiles: [], migratedFields: [] }),
    }),
    'imageStudio/visualPipelineService': map(
      'createControlledVisualPipelineExecutor,createNovelAiAnlasBalanceReader',
      n,
      { disposeSharedVisualPipelineService: an() },
    ),
    'ipc/agentIpc': map('registerAgentIpc', n),
    'ipc/agentIpc/runLeaseRegistry': map('getAgentRuntime,sealAgentRunsForRestore', n, {
      isProjectLeaderRunActive: vi.fn(fal),
    }),
    'ipc/agyBridge': map('setProductionAgyBridgeRuntime', n, {
      getProductionAgyBridgeRegistry: undef,
      installShellAgyBridgeCore: vi.fn(() => ({ activeSessions: () => [] })),
      sweepStaleBridgeHomes: an(),
      defaultAgyBridgeHomeRoot: () => process.cwd(),
    }),
    'ipc/agyBridgeIpc': map('registerAgyBridgeIpc', n, { wasAgyBridgeUsed: fal }),
    'ipc/backupScheduler': map(
      'wireBackupScheduler,sealBackupSchedulerForRestore,noteProjectOpened',
      n,
      {
        hasBackupSchedulerPendingWork: fal,
        ...kv('flushAllForQuitWithBudget,flushAllPendingForClose', an),
        AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS: 2_000,
      },
    ),
    'ipc/cloudSyncIpc': () => ({
      registerCloudSyncMainWiring: vi.fn(() => ({
        hasPendingWork: fal,
        flushWithBudget: an(),
        dispose: n(),
      })),
    }),
    'ipc/configIpc': map(cfg, n),
    'config/userPreferencesStore': () => ({
      readUserPreferencesFromDisk: emptyObj,
      setUserPreferencesChangedListener: n(),
      applyResearchProxyFromDisk: n(),
      updateUserPreferencesFromMain: vi.fn((patch: unknown) => patch),
    }),
    'config/modelConfigReaders': () => ({
      readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
    }),
    'config/modelConfigWriters': () => ({
      updateModelConfigFromMain: vi.fn((fn: (c: unknown) => unknown) => fn({ keys: [] })),
    }),
    'config/configPathsAndSecrets': () => ({
      getModelDir: vi.fn(() => ud(userDataDir)),
    }),
    'ipc/durableGatewayInstall': map(dur, n, { runDurableStartupRecovery: an() }),
    'ipc/gitIpc': map(git, n, { isGitRepo: vi.fn(async () => false) }),
    'ipc/gitRestoreCoordinator': map(
      'createGitRestoreCoordinator,createGitBranchSwitchCoordinator',
      unsub,
    ),
    'ipc/modelGatewayIpc': map(gw, n, {
      resolveDefaultNativeModelRef: vi.fn(() => null),
      wasAntigravityCliUsed: fal,
      createSsrfGuardedImageDownloadFetch: unsub(),
    }),
    'core/pathGuard': async (o) => ({
      ...(await o<typeof import('@closure/shell-core/core/pathGuard')>()),
      ...kv('initProjectsRoot,allowReadableStaticRoot', n),
    }),
    'ipc/projectOpenCoordinator': map('cancelAllProjectOpenSessions', n, {
      isAnyProjectHydratingCriticalStage: fal,
    }),
    'ipc/showcaseSandboxIpc': map(sb),
    'ipc/tavernCompatIpc': map('registerTavernCompatIpc', n, { shutdownTavernCompatRuntime: an() }),
    'core/toolNotify': map('notifyUI', n, {
      registerShadowWorkspaceNotifyChecker: unsub(),
      subscribeToolEventsInternal: () => () => {},
    }),
    'auth/chatgpt/production': () => ({
      createProductionChatGPTAuth: () => ({ getService: n(), close: an() }),
    }),
    'auth/openrouter/service': () => ({
      createProductionOpenRouterService: () => ({
        cancelSignIn: vi.fn(async () => ({ ok: true })),
      }),
    }),
    'model/embeddingSettingsProduction': () => ({
      createProductionEmbeddingSettings: () => ({
        ...kv('restoreStartup,prepareQuit,finishQuit', an),
        sharedLocalResources: {},
        subscribe: () => () => {},
        stopAdmission: n(),
        ensureLoadedForCall: vi.fn(async () => true),
        sweepStaleArtifactDebris: vi.fn(emptySweep),
      }),
    }),
    'model/localLlama/h2oResourceService': () => ({
      createH2oResourceService: () => ({ ...kv(h2o, n), close: an(), isDownloadActive: fal }),
    }),
    'model/localLlama/production': () => ({
      createProductionLocalLlama: vi.fn(async () => noopRes()),
    }),
    'model/mineruRuntimeProduction': () => ({
      supplyProductionMineruRuntimeResources: vi.fn(async () => ({
        supplied: false,
        reason: 'test',
      })),
    }),
    'model/rerankerResourcesProduction': () => ({
      createProductionRerankerResources: () => ({
        currentProvider: undefined,
        close: an(),
        sweepStaleArtifactDebris: vi.fn(emptySweep),
        getCallableProvider: n(),
      }),
    }),
    'research/browserHost': () => ({ browserResearchHost: { closeAll: an(), register: n() } }),
    'research/documentParseService': () => ({
      withDocumentParseLocalQuiescence: vi.fn(async <T>(_e: string, w: () => Promise<T>) => w()),
      getDocumentParseIndexResources: n(),
      sealDocumentParseIntake: () => ({
        ...kv('stopWaiting,resume', n),
        drain: an(),
        rebind: vi.fn(async <T>(op: () => Promise<T>) => op()),
      }),
      withDocumentParseNativeOwnerOpening: <T>(op: () => T) => op(),
    }),
    'research/managedResearchEngine': async (o) => ({
      ...(await o<typeof import('@closure/media-research/research/managedResearchEngine')>()),
      stopManagedResearchEngine: an(),
    }),
    'runtime/deepInquiry/resumabilityBridge': () => ({
      reconcileAllStaleDeepInquiryWorkOnStartup: () => ({
        reconciledRuns: 0,
        reconciledReadingSessions: 0,
      }),
    }),
    'runtime/piDurable/dialogueHostRegistry': map(dlg, n, { closeAllDialogueHosts: an() }),
    studioProtocol: () => ({
      fetchStudioResource: n(),
      STUDIO_CSP: '',
      STUDIO_ORIGIN: 'closure-studio://local',
    }),
    windowMaterialRuntime: map('applyNativeThemeSource,rememberAppliedMaterial', n, {
      resolveInitialWindowMaterial: () => ({ options: {}, resolution: {}, state: {} }),
    }),
    windowState: () => ({ loadWindowState: () => null, trackWindowState: n() }),
  };
  for (const [p, fn] of Object.entries(custom)) set(p, fn);
  f.electron = () => createElectronStub({ userDataDir });
  f['electron-updater'] = () => ({ default: {} });
  f['@closure/desktop-agent'] = async (o) => ({
    ...(await o<typeof import('@closure/desktop-agent')>()),
    ...kv(desk, n),
    cancelBgTasksForProject: zero,
  });
  f['@closure/model-protocols'] = async (o) => ({
    ...(await o<typeof import('@closure/model-protocols')>()),
    ...kv('disposeAgyBridgeRuntime,disposeAntigravityCliDriver', n),
  });
  return f;
}

export function registerDefaultMainIndexStubs(options: MainIndexStubOptions = {}): void {
  const excluded = new Set(options.exclude ?? []);
  const factories = buildDefaultFactories(options.userDataDir);
  const overrides = options.overrides ?? {};
  const patches = options.patch ?? {};
  const reg = (id: string, fn: MainIndexStubFactory) => {
    const p = patches[id];
    if (p) vi.doMock(id, async (o) => ({ ...((await fn(o)) as Record<string, unknown>), ...p }));
    else vi.doMock(id, (o) => fn(o) as Record<string, unknown>);
  };
  for (const [id, fn] of Object.entries(factories))
    if (!excluded.has(id)) reg(id, overrides[id] ?? fn);
  for (const [id, fn] of Object.entries(overrides))
    if (!(id in factories) && !excluded.has(id)) reg(id, fn);
}
