/** CR30/31: execute the real Main entry; replace external I/O, never its drain or resolver. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import type { RunBudgetPlanStore } from '../main/runtime/piDurable/runPlanStore';
import type { GlobalMaterialRunBudget } from '../main/model/globalMaterialRunBudget';
import type { createRerankAssignmentResolver } from '../main/ipc/rerankAssignmentResolver';
import type {
  ProductionMineruSupplyResult,
  MineruProductionResourceOptions,
} from '../main/model/mineruRuntimeProduction';
import type {
  InstalledMineruRuntime,
  installMineruDocumentParserRuntime,
} from '../main/research/mineruLeaseProvider';
import type { DocumentParseIndexRead } from '../main/db/documentParseIndexConsumer';
import type { ExecuteGitRestore } from '../main/ipc/gitRestoreCoordinator';
import type {
  DocumentParseLifecycleFence,
  DocumentParseIndexResources,
  DocumentParseIndexReadCurrent,
  DocumentParseIndexWrite,
  getDocumentParseIndexResources,
  withDocumentParseNativeOwnerOpening,
} from '../main/research/documentParseService';
import type { DocumentParseJob, DocumentParseOriginal } from '../main/research/documentParseJob';
import type { DocumentParseArtifact } from '../main/research/documentParseArtifacts';
import { DEFAULT_DOC_PARSER_V2_SETTINGS } from '@closure/shared-contracts';
import type { IpcMainInvokeEvent } from 'electron';
import type { EmbeddingGlobalIndexCapture } from '../main/model/embeddingSettings';

type Gate = { promise: Promise<void>; resolve(): void; reject(error: Error): void };
type Resolver = ReturnType<typeof createRerankAssignmentResolver>;
const fixture = await vi.hoisted(async () => {
  const { createLocalResources } = await import('../main/runtime/localResources');
  const state: {
    failAt?: string;
    userData?: string;
    prepareFails?: boolean;
    provider?: { selectionRevision: string };
    resourceGate?: Gate;
    hostGate?: Gate;
    startup?: Promise<unknown>;
    backend: 'local' | 'remote';
    events: string[];
    globalOwnerMissing: boolean;
    globalOwnerCurrent: boolean;
    openingDepth: number;
    globalRegistrationGate?: Gate;
    listeners: Map<string, (...args: unknown[]) => void>;
    supply: ProductionMineruSupplyResult;
    quiesceGate?: Gate;
    nativeGate?: Gate;
    mineruCloseGate?: Gate;
    restoreGate?: Gate;
    restoreState: 'restored' | 'refused-before-checkout' | 'partial-or-unknown';
  } = {
    backend: 'local',
    events: [],
    listeners: new Map(),
    supply: { supplied: false, reason: 'manifest-missing' },
    restoreState: 'restored',
    globalOwnerMissing: false,
    globalOwnerCurrent: true,
    openingDepth: 0,
  };
  const core = {
    sharedLocalResources: createLocalResources(),
    restoreStartup: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    stopAdmission: vi.fn(() => {
      state.events.push('core.stop');
    }),
    prepareQuit: vi.fn(async () => {
      state.events.push('core.prepare');
      if (state.prepareFails) throw new Error('core-prepare-failed');
    }),
    finishQuit: vi.fn(async () => {
      state.events.push('core.finish');
    }),
  };
  const resources = {
    get currentProvider() {
      return state.provider;
    },
    close: vi.fn(async () => {
      state.provider = undefined;
      state.events.push('resource.close');
      await state.resourceGate?.promise;
      state.events.push('resource.closed');
    }),
  };
  // Synthetic metadata and physical I/O only; the actual Main/installation run.
  const mineruOptions: MineruProductionResourceOptions = {
    manifest: {
      version: 1,
      parserVersion: '4.2.3',
      licenseId: 'LicenseRef-MinerU-Open-Source-License',
      licenseRelativePath: 'LICENSE',
      pythonVersion: '3.12.0',
      privateRoot: 'C:/fixture/mineru',
      pythonRelativePath: 'python.exe',
      workerRelativePath: 'mineru-api.exe',
      modelRevision: 'fixture-only',
      resources: [{ relativePath: 'models/fixture', sha256: '0'.repeat(64), bytes: 0 }],
      calibratedTiers: ['basic'],
      calibrationId: 'synthetic-test-only',
    },
    port: 11701,
    writableRoot: 'C:/fixture/disposable',
    ownedJobHelper: 'C:/fixture/mineruOwnedJob.py',
    models: { relativePath: 'models', smallBackend: 'onnx', vlmEngine: 'llama-cpp' },
    runtimeSearchRelativePaths: ['tools'],
  };
  const mineru: InstalledMineruRuntime = {
    owner: {
      manifest: mineruOptions.manifest,
      assertCurrent: vi.fn(),
      withEndpoint: async () => {
        throw new Error('No native I/O in this fixture');
      },
    },
    ports: {
      manifest: mineruOptions.manifest,
      assertCurrent: vi.fn(),
      acquire: vi.fn(async () => {
        throw new Error('No native I/O in this fixture');
      }),
    },
    prepare: vi.fn(async () => {}),
    seal: vi.fn(() => {
      state.events.push('mineru.seal');
    }),
    close: vi.fn(async () => {
      state.events.push('mineru.close');
      await state.mineruCloseGate?.promise;
      if (state.failAt === 'mineru-close') throw new Error('mineru-worker-cleanup-unknown');
      state.events.push('mineru.closed');
    }),
  };
  const globalOwner = {
    binding: {
      scope: {
        kind: 'global-materials',
        storeId: 'fixture-store',
        libraryId: 'fixture-library',
        libraryGeneration: 1,
        rootBindingRevision: 1,
      },
    },
    captureAuthorizationForMainFrame: vi.fn(
      (event: { sender: { mainFrame: object }; senderFrame: object }) => {
        const frame = event.senderFrame;
        return {
          assertCurrent() {
            if (!state.globalOwnerCurrent) throw new Error('global-material-source-owner-changed');
            if (event.sender.mainFrame !== frame || event.senderFrame !== frame)
              throw new Error('native IPC: untrusted-frame');
          },
        };
      },
    ),
    readDerivedIndexInventory: vi.fn(async () => {
      throw new Error('No native inventory I/O in Main fixture');
    }),
    registerDocumentParser: vi.fn(async () => {
      expect(state.openingDepth).toBeGreaterThan(0);
      state.events.push('global.parser.register');
      await state.globalRegistrationGate?.promise;
    }),
  };
  const globalWitness = vi.fn((binding: unknown) => {
    expect(binding).toBe(globalOwner.binding);
    return {
      binding,
      assertCurrent() {
        if (!state.globalOwnerCurrent) throw new Error('global-material-source-owner-changed');
      },
    };
  });
  const openGlobal = vi.fn(async (_startup: unknown, bind: (owner: unknown) => void) => {
    if (!state.globalOwnerMissing) bind(globalOwner);
    return globalOwner;
  });
  const rebindCall = vi.fn();
  const nativeFence: DocumentParseLifecycleFence = {
    stopWaiting: vi.fn(() => {
      state.events.push('parser.stop');
      if (state.failAt === 'native-stop') throw new Error('native-stop-failed');
    }),
    drain: vi.fn(() => {
      state.events.push('parser.drain');
      if (state.failAt === 'native-drain-sync') throw new Error('native-drain-sync-failed');
      return (async () => {
        await state.nativeGate?.promise;
        state.events.push('parser.drained');
      })();
    }),
    resume: vi.fn(() => {
      state.events.push('parser.resume');
      if (state.failAt === 'resume') throw new Error('mineru-native-owner-intake-sealed');
    }),
    async rebind<T>(open: () => Promise<T>) {
      rebindCall();
      state.events.push('parser.rebind');
      if (state.failAt === 'live-owners')
        throw new Error('mineru-native-owner-unregister-required');
      return open();
    },
  };
  return {
    state,
    core,
    resources,
    mineruOptions,
    mineru,
    nativeFence,
    rebindCall,
    globalOwner,
    globalWitness,
    openGlobal,
    registerResearch: vi.fn(),
    readProject: vi.fn(),
    readGlobal: vi.fn(),
    indexResources: vi.fn<typeof getDocumentParseIndexResources>(),
    sealNative: vi.fn(() => {
      state.events.push('parser.seal');
      if (state.failAt === 'native-seal') throw new Error('native-seal-failed');
      return nativeFence;
    }),
    nativeOpening: vi.fn<typeof withDocumentParseNativeOwnerOpening>((open) => {
      state.openingDepth++;
      try {
        return open();
      } finally {
        state.openingDepth--;
      }
    }),
    registerGit: vi.fn<(_capture: unknown, execute?: ExecuteGitRestore) => void>(),
    restoreCore: vi.fn<ExecuteGitRestore>(async (request, capture) => {
      state.events.push('restore.native-close');
      await state.restoreGate?.promise;
      capture.assertCurrent();
      return {
        version: 1,
        state: state.restoreState,
        phase: 'complete',
        effect: state.restoreState === 'refused-before-checkout' ? 'none' : 'confirmed',
        projectPath: request.projectPath,
        actionId: request.actionId,
        selectedOid: request.targetOid,
        work: { namespace: 'project', workId: 'fixture-work', registryId: '10001' },
        preOid: 'b'.repeat(40),
        resultOid: 'c'.repeat(40),
        native: {
          projectPath: request.projectPath,
          conversationId: 'fixture-conversation',
          requestId: 'fixture-original',
          entryId: 'fixture-entry',
          bindingSha256: 'd'.repeat(64),
        },
        protection: {
          manifestPath: 'C:/fixture/manifest',
          manifestSha256: 'e'.repeat(64),
          preOid: 'b'.repeat(40),
        },
        invalidation: { state: 'completed', owners: 1, drafts: 0 },
        reconcile: { state: 'completed' },
        ...(state.restoreState === 'refused-before-checkout'
          ? { error: { code: 'unexpected' as const, detail: 'fixture-original-refusal' } }
          : {}),
      };
    }),
    setResolver: vi.fn<(resolver: Resolver) => void>(),
    supplyMineru: vi.fn(() => state.supply),
    assertMineruResources: vi.fn(),
    quiesceForIndex: vi.fn(async <T>(_endpoint: string, work: () => Promise<T>) => work()),
    installMineru: vi.fn<typeof installMineruDocumentParserRuntime>((options) => {
      options.assertCurrent();
      if (state.failAt === 'mineru-factory') throw new Error('mineru-runtime-resource-unverified');
      return mineru;
    }),
    mineruModuleLoaded: vi.fn(),
    createCore: vi.fn(
      (
        _read?: DocumentParseIndexRead,
        _write?: DocumentParseIndexWrite,
        _plans?: RunBudgetPlanStore,
        _prepare?: (assertExecutionCurrent: () => void) => () => void,
      ) => {
        if (state.failAt === 'core') throw new Error('core-factory-failed');
        return core;
      },
    ),
    registerCore: vi.fn(
      (
        _core: unknown,
        _window: unknown,
        _origin: unknown,
        _capture?: (event: IpcMainInvokeEvent) => EmbeddingGlobalIndexCapture | undefined,
        _budget?: GlobalMaterialRunBudget,
      ) => {
        if (state.failAt === 'embedding-ipc') throw new Error('embedding-ipc-failed');
      },
    ),
    createResources: vi.fn((_core: unknown) => {
      if (state.failAt === 'resource') throw new Error('resource-factory-failed');
      return resources;
    }),
    disposeIpc: vi.fn(() => {
      state.events.push('resource.ipc.off');
    }),
    registerResources: vi.fn((_service: unknown, _window: unknown, _origin: unknown) => {
      if (state.failAt === 'ipc') throw new Error('resource-ipc-failed');
      return () => {
        state.events.push('resource.ipc.off');
      };
    }),
    closeHosts: vi.fn(async () => {
      state.events.push('native.close');
      await state.hostGate?.promise;
      state.events.push('native.closed');
    }),
    closeGlobal: vi.fn(async () => {
      state.events.push('global.closed');
    }),
    sharedClosed: vi.fn(() => {
      state.events.push('shared.closed');
    }),
    closeVector: vi.fn(async (drain: () => Promise<void>) => {
      await drain();
    }),
    closeDb: vi.fn(() => {
      state.events.push('sqlite.closed');
    }),
    closeGateway: vi.fn(),
    closeTranscripts: vi.fn(),
    windowLoad: vi.fn(),
    warn: vi.fn(),
    fatal: vi.fn(),
    error: vi.fn(),
    exit: vi.fn((code: number) => {
      state.events.push(`exit.${code}`);
      state.listeners.get('quit')?.();
    }),
    quit: vi.fn(() => {
      state.listeners.get('will-quit')?.({ preventDefault: vi.fn() });
      state.listeners.get('quit')?.();
    }),
  };
});

describe('Main global indexing author capture03', () => {
  function capture() {
    const callback = fixture.registerCore.mock.calls[0]?.[3];
    if (!callback) throw new Error('Main native capture not mounted');
    return callback;
  }
  function event() {
    const frame = {};
    return { sender: { mainFrame: frame }, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  }
  it('passes the literal event to the actual retained owner and keeps capture private to an explicit command', async () => {
    await bootstrap();
    expect(fixture.globalOwner.captureAuthorizationForMainFrame).not.toHaveBeenCalled();
    const e = event(),
      result = capture()(e);
    expect(result?.owner).toBe(fixture.globalOwner);
    expect(fixture.globalOwner.captureAuthorizationForMainFrame).toHaveBeenCalledExactlyOnceWith(e);
    expect(result?.capture).toBe(
      fixture.globalOwner.captureAuthorizationForMainFrame.mock.results[0]?.value,
    );
    expect(fixture.globalOwner.readDerivedIndexInventory).not.toHaveBeenCalled();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
  });
  it('does not open or activate an absent owner for a load capture', async () => {
    fixture.state.globalOwnerMissing = true;
    await bootstrap();
    expect(capture()(event())).toBeUndefined();
    expect(fixture.openGlobal).toHaveBeenCalledOnce();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
  });
  it.each(['frame', 'owner', 'quit'] as const)(
    'the actual command capture refuses a later %s change',
    async (changed) => {
      await bootstrap();
      const e = event(),
        result = capture()(e);
      if (!result) throw new Error('Missing actual owner capture');
      if (changed === 'frame') Object.assign(e.sender, { mainFrame: {} });
      else if (changed === 'owner') fixture.state.globalOwnerCurrent = false;
      else quit();
      expect(() => result.assertCurrent()).toThrow(
        changed === 'frame'
          ? 'untrusted-frame'
          : changed === 'owner'
            ? 'source-owner-changed'
            : 'main-owner-not-current',
      );
      if (changed === 'quit')
        await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce(), { timeout: 5_000 });
    },
  );
});

// Same inert-entry pattern as mainIndexTextAgentWiring/nativeHostQuitJoin.
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => 'fixture',
    getAppPath: () => process.cwd(),
    getPath: (name: string) =>
      name === 'userData' ? (fixture.state.userData ?? process.cwd()) : process.cwd(),
    whenReady: () => ({
      then: (ready: () => unknown) => {
        fixture.state.startup = Promise.resolve().then(ready);
        void fixture.state.startup.catch(() => {});
        return fixture.state.startup;
      },
    }),
    on: (name: string, listener: (...args: unknown[]) => void) =>
      fixture.state.listeners.set(name, listener),
    quit: fixture.quit,
    exit: fixture.exit,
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
    loadFile = fixture.windowLoad;
    loadURL = fixture.windowLoad;
  },
  dialog: { showErrorBox: vi.fn() },
  Menu: { buildFromTemplate: vi.fn(), setApplicationMenu: vi.fn() },
  Tray: vi.fn(),
  nativeImage: { createFromPath: vi.fn(), createEmpty: vi.fn() },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeListener: vi.fn(), removeHandler: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}));
vi.mock('node:fs', () => {
  const fsStub = {
    existsSync: () => false,
    statSync: () => ({ isDirectory: () => false }),
    // Main assembly has no current policy in this external filesystem boundary.
    readFileSync: () => {
      throw Object.assign(new Error('Fixture policy absent'), { code: 'ENOENT' });
    },
  };
  return { ...fsStub, default: fsStub };
});
vi.mock('../main/bootstrap/privateProfile', () => ({
  privateProfileBootstrapResult: { active: false },
}));
vi.mock('../main/bootstrap/ordinaryGlobalMaterialStartup', () => ({
  ordinaryAppInstanceAcquired: true,
  ordinaryGlobalMaterialStartup: {},
}));
vi.mock('../main/bootstrap/globalMaterialFirstRelease', () => ({
  openAndBindGlobalMaterialOwner: fixture.openGlobal,
  openAndBindGlobalMaterialOwnerForAuthor: vi.fn(),
  initializeAndBindGlobalMaterialLibrary: vi.fn(),
}));
vi.mock('../main/bootstrap/globalMaterialLegacyState', () => ({}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: fixture.warn,
    fatal: fixture.fatal,
    error: fixture.error,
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
  closeDb: fixture.closeDb,
  closeAllDbs: () => fixture.closeDb(),
  isDbOpen: () => false,
  registerManagedDbCloser: vi.fn(),
}));
vi.mock('../main/db/vectorIntegration', () => ({
  stopVectorIntegrationAdmission: vi.fn(),
  closeVectorIntegration: async (drain: () => Promise<void>) => {
    await fixture.closeVector(drain);
    fixture.sharedClosed();
  },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  closeAllDialogueHosts: fixture.closeHosts,
  sealNativeDialogueForRestore: vi.fn(),
  readProjectDocumentParseIndex: fixture.readProject,
  setNativeLocalDecisionRuntimeResolver: vi.fn(),
  routeNativeDocSummaryForProject: vi.fn(),
  captureResearchToolParentForProject: vi.fn(),
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/runtime/piDurable/globalMaterialOwner', () => ({
  closeAllGlobalMaterialOwners: fixture.closeGlobal,
}));
vi.mock('../main/model/embeddingSettingsProduction', () => ({
  createProductionEmbeddingSettings: fixture.createCore,
}));
vi.mock('../main/model/localLlama/production', () => ({
  createProductionLocalLlama: vi.fn(async () => ({ supplied: false, reason: 'manifest-missing' })),
}));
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
vi.mock('../main/ipc/cocreationKernelIpc', () => ({
  registerCocreationKernelIpc: vi.fn(() => vi.fn()),
}));
vi.mock('../main/ipc/craftKbAndPresetHubIpc', () => ({
  registerCraftKbAndPresetHubIpc: vi.fn(() => vi.fn()),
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
vi.mock('../main/ipc/enhancedGenerationRuntimeIpc', () => ({
  registerEnhancedGenerationRuntimeIpc: vi.fn(),
}));
vi.mock('../main/ipc/browserResearchIpc', () => ({ registerBrowserResearchIpc: vi.fn() }));
vi.mock('../main/research/browserHost', () => ({
  browserResearchHost: { closeAll: vi.fn(async () => {}) },
}));
vi.mock('../main/model/mineruRuntimeProduction', () => ({
  supplyProductionMineruRuntimeResources: fixture.supplyMineru,
}));
vi.mock('../main/ipc/embeddingSettingsIpc', () => ({
  registerEmbeddingSettingsIpc: fixture.registerCore,
}));
vi.mock('../main/model/rerankerResourcesProduction', () => ({
  createProductionRerankerResources: fixture.createResources,
}));
vi.mock('../main/ipc/rerankerResourcesIpc', () => ({
  registerRerankerResourcesIpc: fixture.registerResources,
}));
vi.mock('../main/db/closureRerank', () => ({ setLocalRerankResolver: fixture.setResolver }));
vi.mock('../main/ipc/configIpc', () => ({
  registerConfigIpc: vi.fn(),
  readUserPreferencesFromDisk: () => ({}),
  setUserPreferencesChangedListener: vi.fn(),
  applyResearchProxyFromDisk: vi.fn(),
  readModelConfigFromDisk: () => ({ keys: [] }),
  updateModelConfigFromMain: vi.fn((fn: (c: unknown) => unknown) => fn({ keys: [] })),
  getModelDir: () => process.cwd(),
  captureRerankAssignmentFromDisk: () => ({
    backend: fixture.state.backend,
    modelRef: { keyId: 'retained-remote', modelId: 'remote-reranker' },
  }),
}));
vi.mock('../main/auth/chatgpt/production', () => ({
  createProductionChatGPTAuth: () => undefined,
}));
vi.mock('../main/windowState', () => ({ loadWindowState: () => null, trackWindowState: vi.fn() }));
vi.mock('../main/windowMaterialRuntime', () => ({
  applyNativeThemeSource: vi.fn(),
  rememberAppliedMaterial: vi.fn(),
  resolveInitialWindowMaterial: () => ({ options: {}, resolution: {}, state: {} }),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  disposeAllSessionTranscriptSinks: fixture.closeTranscripts,
  setBundledSkillsRoots: vi.fn(),
  setPromptsBaseDir: vi.fn(),
  setPostWorldMergeUndercurrentReconciler: vi.fn(),
  getPostWorldMergeUndercurrentReconciler: vi.fn(),
  setWorldSimTickScheduler: vi.fn(),
  getWorldSimTickScheduler: vi.fn(),
}));
vi.mock('../main/ipc/durableGatewayInstall', () => ({
  installDurableGatewayShellCore: vi.fn(),
  runDurableStartupRecovery: async () => {},
  stopDurableRuntimeAdmission: vi.fn(),
  closeDurableGatewayOnQuit: fixture.closeGateway,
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
  captureGlobalMaterialOwnerReadWitness: fixture.globalWitness,
  readGlobalDocumentParseIndex: fixture.readGlobal,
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

// Remaining startup registrations are explicit no-I/O stubs; no native module is evaluated.
vi.mock('../main/studioProtocol', () => ({
  fetchStudioResource: vi.fn(),
  STUDIO_CSP: vi.fn(),
  STUDIO_ORIGIN: 'closure-studio://local',
}));
vi.mock('../main/ipc/imageStudioIpc', () => ({ registerImageStudioIpc: vi.fn() }));
vi.mock('../main/ipc/scenePlanIpc', () => ({ registerScenePlanIpc: vi.fn() }));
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
vi.mock('../main/ipc/pathGuard', () => ({
  initProjectsRoot: vi.fn(),
  allowReadableStaticRoot: vi.fn(),
}));
vi.mock('../main/ipc/windowIpc', () => ({ registerWindowIpc: vi.fn() }));
vi.mock('../main/ipc/fieldSyncIpc', () => ({ registerFieldSyncIpc: vi.fn() }));
vi.mock('../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(() => () => {}),
}));
vi.mock('../main/sync', () => ({
  subscribeProjectSaved: vi.fn(),
  saveProject: vi.fn(),
  loadProject: vi.fn(),
}));
vi.mock('../main/ipc/modelProviderIpc', () => ({ registerModelProviderIpc: vi.fn() }));
vi.mock('../main/ipc/chatgptIpc', () => ({ registerChatGPTIpc: vi.fn() }));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  disposeAntigravityCliDriver: vi.fn(),
  disposeAgyBridgeRuntime: vi.fn(),
}));
vi.mock('../main/ipc/agyTextAgentIpc', () => ({
  migrateLegacyGlobalTextAgentProduction: vi.fn(),
  registerAgyTextAgentIpc: vi.fn(),
}));
vi.mock('../main/ipc/usageIpc', () => ({
  installBudgetGateProduction: vi.fn(),
  installUsageMeteringProduction: vi.fn(),
  registerUsageIpc: vi.fn(),
}));
vi.mock('../main/ipc/toolGatewayInstall', () => ({ installToolGatewayShellCore: vi.fn() }));
vi.mock('../main/runtime/codeMode/resources', () => ({ configureCodeModeResources: vi.fn() }));
vi.mock('../main/db/llmUsageLedgerRepository', () => ({ pruneExpiredLedger: vi.fn() }));
vi.mock('../main/ipc/taskIpc', () => ({ registerTaskIpc: vi.fn() }));
vi.mock('../main/ipc/assetIpc', () => ({ registerAssetIpc: vi.fn() }));
vi.mock('../main/ipc/logIpc', () => ({ registerLogIpc: vi.fn() }));
vi.mock('../main/ipc/updateIpc', () => ({
  registerUpdateIpc: vi.fn(),
  checkForUpdateOnStartup: vi.fn(),
}));
vi.mock('../main/ipc/gitIpc', () => ({
  isGitRepo: vi.fn(async () => false),
  registerGitIpc: fixture.registerGit,
  setRestoreProjectRunChecker: vi.fn(),
  setRestoreSourceReconciler: vi.fn(),
}));
vi.mock('../main/ipc/gitRestoreCoordinator', () => ({
  createGitRestoreCoordinator: () => fixture.restoreCore,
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
vi.mock('../main/ipc/showcaseSandboxIpc', () => ({ registerShowcaseSandboxIpc: vi.fn() }));
vi.mock('../main/ipc/projectOpenCoordinator', () => ({
  cancelAllProjectOpenSessions: vi.fn(),
  isAnyProjectHydratingCriticalStage: () => false,
}));
vi.mock('../main/runtime/cliBridge/antigravityAcpHostPool', () => ({
  disposeAntigravityAcpHostPool: vi.fn(async () => {}),
}));
vi.mock('../main/fs/sourceObserver', () => ({ reconcileProjectSources: vi.fn() }));
vi.mock('../main/runtime/restoreResourceHolds', () => ({
  sealProjectWatchersForRestore: vi.fn(),
  sealProjectTranscriptsForRestore: vi.fn(),
}));
vi.mock('../main/ipc/nativeProjectAuthority', () => ({ captureAuthorizedNativeProject: vi.fn() }));
vi.mock('../main/ipc/agentIpc', () => ({
  getAgentRuntime: vi.fn(),
  isProjectLeaderRunActive: vi.fn(),
  registerAgentIpc: vi.fn(),
  sealAgentRunsForRestore: vi.fn(),
}));
vi.mock('../main/ipc/workbenchIpc', () => ({ registerWorkbenchIpc: vi.fn() }));
vi.mock('../main/ipc/mcpEntryIpc', () => ({ registerMcpEntryIpc: vi.fn() }));
vi.mock('../main/ipc/researchActivityIpc', () => ({ registerResearchActivityIpc: vi.fn() }));
vi.mock('../main/ipc/researchDomainIpc', () => ({ registerResearchDomainIpc: vi.fn() }));
vi.mock('../main/ipc/researchMaterialIpc', () => ({ registerResearchMaterialIpc: vi.fn() }));
vi.mock('../main/ipc/researchAuthorIpc', () => ({ registerResearchAuthorIpc: vi.fn() }));
vi.mock('../main/ipc/closureCraftIpc', () => ({ registerClosureCraftIpc: vi.fn() }));
vi.mock('../main/ipc/closureIndexIpc', () => ({ registerClosureIndexIpc: vi.fn() }));
vi.mock('../main/ipc/closureChainIpc', () => ({ registerClosureChainIpc: vi.fn() }));
vi.mock('../main/ipc/authorProfileIpc', () => ({ registerAuthorProfileIpc: vi.fn() }));
vi.mock('../main/ipc/researchConfigIpc', () => ({
  registerResearchConfigIpc: fixture.registerResearch,
}));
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
vi.mock('../main/db/docSummary', () => ({ DOC_SUMMARY_PROMPT: vi.fn() }));
vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot: vi.fn(),
}));
vi.mock('../main/decon/deconJob', () => ({ reconcileStaleDeconJobsOnStartup: vi.fn() }));
vi.mock('../main/db/closureCraftDistillRepository', () => ({ closeStaleRunningDistills: vi.fn() }));
vi.mock('../main/ipc/craftIpc', () => ({ registerCraftIpc: vi.fn() }));
vi.mock('../main/ipc/deconIpc', () => ({ registerDeconIpc: vi.fn() }));
vi.mock('../main/db/materialWatcher', () => ({
  startGlobalMaterialWatcher: vi.fn(),
  stopGlobalMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../main/orisonFileProtocol', () => ({
  fetchOrisonFile: vi.fn(),
  fetchClosureFile: vi.fn(),
}));
vi.mock('../main/db/craftKbWatcher', () => ({
  startCraftKbWatcher: vi.fn(),
  stopCraftKbWatcher: vi.fn(),
}));
vi.mock('../main/db/assetCardsWatcher', () => ({ stopAssetCardsWatcher: vi.fn() }));
vi.mock('../main/db/settingMdWatcher', () => ({ stopSettingMdWatcher: vi.fn() }));
vi.mock('../main/db/chapterChunkWatcher', () => ({ stopChapterChunkWatcher: vi.fn() }));

function deferred(): Gate {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function bootstrap() {
  await import('../main/index');
  expect(fixture.state.startup).toBeDefined();
  await fixture.state.startup;
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(fixture.fatal).not.toHaveBeenCalled();
  expect(fixture.windowLoad).toHaveBeenCalledOnce();
}

function quit() {
  const preventDefault = vi.fn();
  fixture.state.listeners.get('will-quit')?.({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  fixture.state.listeners.clear();
  fixture.state.events.length = 0;
  fixture.state.failAt = undefined;
  fixture.state.userData = undefined;
  fixture.state.prepareFails = false;
  fixture.state.provider = { selectionRevision: 'local-revision' };
  fixture.state.resourceGate = undefined;
  fixture.state.hostGate = undefined;
  fixture.state.startup = undefined;
  fixture.state.backend = 'local';
  fixture.state.globalOwnerMissing = false;
  fixture.state.globalOwnerCurrent = true;
  fixture.state.openingDepth = 0;
  fixture.state.globalRegistrationGate = undefined;
  fixture.state.supply = { supplied: false, reason: 'manifest-missing' };
  fixture.state.quiesceGate = undefined;
  fixture.state.nativeGate = undefined;
  fixture.state.mineruCloseGate = undefined;
  fixture.state.restoreGate = undefined;
  fixture.state.restoreState = 'restored';
  fixture.assertMineruResources.mockReset();
  fixture.indexResources.mockReset();
  vi.doMock('../main/model/mineruRuntimeProduction', () => ({
    supplyProductionMineruRuntimeResources: fixture.supplyMineru,
  }));
  vi.mocked(fixture.mineru.seal).mockReset();
  vi.doMock('../main/research/mineruLeaseProvider', async () => {
    await fixture.state.quiesceGate?.promise;
    fixture.mineruModuleLoaded();
    return { installMineruDocumentParserRuntime: fixture.installMineru };
  });
  vi.doMock('../main/research/documentParseService', () => ({
    withDocumentParseLocalQuiescence: fixture.quiesceForIndex,
    getDocumentParseIndexResources: fixture.indexResources,
    sealDocumentParseIntake: fixture.sealNative,
    withDocumentParseNativeOwnerOpening: fixture.nativeOpening,
  }));
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: process.cwd(), configurable: true } }),
  );
});
afterEach(() => {
  fixture.state.listeners.get('quit')?.();
  vi.unstubAllGlobals();
});

async function restore(assertCurrent: () => void = () => {}) {
  const execute = fixture.registerGit.mock.calls[0]?.[1];
  if (!execute) throw new Error('Main restore executor not mounted');
  return execute(
    {
      projectPath: 'C:/fixture/project',
      actionId: '11111111-1111-4111-8111-111111111111',
      targetOid: 'a'.repeat(40),
    },
    { projectPath: 'C:/fixture/project', assertCurrent },
    {
      getRoot: vi.fn(),
      createNode: vi.fn(),
      restore: vi.fn(),
      assertNoActiveRun: vi.fn(),
      reconcile: vi.fn(),
    },
  );
}

describe('Main reranker composition and shared quit barrier', () => {
  it('retires native work and physical runtime before restore stores, then reinstalls through the actual empty-registry fence', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    fixture.state.nativeGate = deferred();
    const oldGuard = fixture.installMineru.mock.calls[0]![0].assertCurrent;
    const replacement = { ...fixture.mineru, owner: { ...fixture.mineru.owner } };
    fixture.installMineru.mockImplementationOnce((options) => {
      options.assertCurrent();
      return replacement;
    });
    const flight = restore();
    await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
    expect(fixture.restoreCore).not.toHaveBeenCalled();
    expect(fixture.mineru.close).not.toHaveBeenCalled();
    fixture.state.nativeGate.resolve();
    expect((await flight).state).toBe('restored');
    expect(fixture.rebindCall).toHaveBeenCalledOnce();
    expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
    expect(fixture.installMineru).toHaveBeenCalledTimes(2);
    expect(fixture.installMineru.mock.calls[1]![0].resources).toBe(
      fixture.core.sharedLocalResources,
    );
    expect((await import('../main/index')).getMainMineruRuntime()).toBe(replacement);
    expect(() => oldGuard()).toThrow('mineru-main-runtime-not-current');
    expect(fixture.state.events.indexOf('mineru.closed')).toBeLessThan(
      fixture.state.events.indexOf('restore.native-close'),
    );
    expect(fixture.resources.close).not.toHaveBeenCalled();
    expect(fixture.core.prepareQuit).not.toHaveBeenCalled();
  });

  it.each(['native-seal', 'native-stop', 'native-drain-sync', 'mineru-close'])(
    'attempts physical retirement but never enters restore stores after %s failure',
    async (failAt) => {
      fixture.state.supply = {
        supplied: true,
        options: fixture.mineruOptions,
        assertCurrent: fixture.assertMineruResources,
      };
      await bootstrap();
      fixture.state.failAt = failAt;
      await expect(restore()).rejects.toThrow('mineru-main-retirement-incomplete');
      expect(fixture.mineru.close).toHaveBeenCalledOnce();
      expect(fixture.restoreCore).not.toHaveBeenCalled();
      expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
      expect(fixture.rebindCall).not.toHaveBeenCalled();
      await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
      expect(fixture.core.prepareQuit).not.toHaveBeenCalled();
    },
  );

  it('still attempts physical close after a rejected real native restore drain', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    fixture.state.nativeGate = deferred();
    const flight = restore();
    fixture.state.nativeGate.reject(new Error('native-write-unknown'));
    await expect(flight).rejects.toThrow('mineru-main-retirement-incomplete');
    expect(fixture.mineru.close).toHaveBeenCalledOnce();
    expect(fixture.restoreCore).not.toHaveBeenCalled();
    expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
  });

  it('keeps a failed replacement unavailable and retains its real maintenance fence', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    fixture.state.failAt = 'mineru-factory';
    const result = await restore();
    expect(result.state).toBe('partial-or-unknown');
    expect(result.error).toEqual({
      code: 'unquiesced',
      detail: expect.stringContaining('mineru-runtime-resource-unverified'),
    });
    expect((await import('../main/index')).getMainMineruRuntime()).toBeUndefined();
    expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
    await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
    expect(fixture.resources.close).not.toHaveBeenCalled();
  });

  it('requires the actual surviving-owner resume guard when an unrelated native registration remains', async () => {
    await bootstrap();
    fixture.state.failAt = 'live-owners';
    expect((await restore()).state).toBe('restored');
    expect(fixture.rebindCall).toHaveBeenCalledOnce();
    expect(fixture.nativeFence.resume).toHaveBeenCalledOnce();
    expect(fixture.installMineru).not.toHaveBeenCalled();
  });

  it('resumes a refused restore only through the still-current live-owner fence', async () => {
    await bootstrap();
    fixture.state.restoreState = 'refused-before-checkout';
    expect((await restore()).state).toBe('refused-before-checkout');
    expect(fixture.nativeFence.resume).toHaveBeenCalledOnce();
    expect(fixture.rebindCall).not.toHaveBeenCalled();
  });

  it('retains maintenance and reports refusal when a live owner cannot resume', async () => {
    await bootstrap();
    fixture.state.restoreState = 'refused-before-checkout';
    fixture.state.failAt = 'resume';
    const result = await restore();
    expect(result.error).toEqual({
      code: 'unquiesced',
      detail: expect.stringContaining('mineru-native-owner-intake-sealed'),
    });
    expect(result.error?.detail).toContain('unexpected: fixture-original-refusal');
    await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
  });

  it('keeps partial restore effects fenced and does not install a replacement', async () => {
    await bootstrap();
    fixture.state.restoreState = 'partial-or-unknown';
    expect((await restore()).state).toBe('partial-or-unknown');
    expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
    expect(fixture.rebindCall).not.toHaveBeenCalled();
    expect(fixture.installMineru).not.toHaveBeenCalled();
  });

  it('joins a real in-flight restore on quit and never reinstalls after Main lifetime closes', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    fixture.state.restoreGate = deferred();
    const flight = restore();
    await vi.waitFor(() => expect(fixture.restoreCore).toHaveBeenCalledOnce());
    quit();
    expect(fixture.resources.close).not.toHaveBeenCalled();
    fixture.state.restoreGate.resolve();
    await expect(flight).rejects.toThrow('mineru-main-owner-not-current');
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fixture.closeDb).toHaveBeenCalledOnce();
    expect(fixture.installMineru).toHaveBeenCalledOnce();
  });

  it('keeps the MinerU getter unavailable without activating a provider on Main bootstrap or reads', async () => {
    await bootstrap();
    const main = await import('../main/index');
    expect(main.getMainMineruRuntime()).toBeUndefined();
    expect(main.getMainMineruRuntime()).toBeUndefined();
    expect(fixture.createCore).toHaveBeenCalledOnce();
    expect(fixture.installMineru).not.toHaveBeenCalled();
    expect(fixture.mineruModuleLoaded).not.toHaveBeenCalled();
  });
  it.each(['manifest-missing', 'helper-invalid'] as const)(
    'retains the actual supplier reason/cause when resources are %s',
    async (reason) => {
      const cause = new Error('synthetic-provisioning-failure');
      fixture.state.supply = { supplied: false, reason, cause };
      await bootstrap();
      expect((await import('../main/index')).getMainMineruRuntime()).toBeUndefined();
      expect(fixture.warn).toHaveBeenCalledWith(
        { reason, err: cause },
        'MinerU resources not supplied',
      );
      expect(fixture.installMineru).not.toHaveBeenCalled();
      expect(fixture.assertMineruResources).not.toHaveBeenCalled();
    },
  );

  it('installs the supplied options with the same Core pool and actual quiescence port, publishing only the installed object', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    const main = await import('../main/index');
    expect(fixture.supplyMineru).toHaveBeenCalledOnce();
    expect(fixture.installMineru).toHaveBeenCalledExactlyOnceWith({
      ...fixture.mineruOptions,
      resources: fixture.core.sharedLocalResources,
      quiesceForIndex: fixture.quiesceForIndex,
      assertCurrent: expect.any(Function),
    });
    expect(fixture.installMineru.mock.calls[0]![0].manifest).toBe(fixture.mineruOptions.manifest);
    expect(main.getMainMineruRuntime()).toBe(fixture.mineru);
    expect(main.getMainMineruRuntime()).toBe(fixture.mineru);
    expect(fixture.assertMineruResources).toHaveBeenCalledTimes(4);
    fixture.installMineru.mock.calls[0]![0].assertCurrent();
    expect(fixture.assertMineruResources).toHaveBeenCalledTimes(5);
    expect(fixture.mineru.ports.acquire).not.toHaveBeenCalled();
    expect(fixture.quiesceForIndex).not.toHaveBeenCalled();
    expect(fixture.installMineru).toHaveBeenCalledOnce();
  });

  it('does not advertise supplied inputs while the real installation path is pending', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.quiesceGate = deferred();
    const main = await import('../main/index');
    await vi.waitFor(() => expect(fixture.supplyMineru).toHaveBeenCalledOnce());
    expect(main.getMainMineruRuntime()).toBeUndefined();
    expect(fixture.installMineru).not.toHaveBeenCalled();
    fixture.state.quiesceGate.resolve();
    await fixture.state.startup;
    await vi.waitFor(() => expect(main.getMainMineruRuntime()).toBe(fixture.mineru));
  });

  it('keeps capability absent after real factory admission rejects and can close without an installed parser', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.failAt = 'mineru-factory';
    await bootstrap();
    expect((await import('../main/index')).getMainMineruRuntime()).toBeUndefined();
    expect(fixture.warn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'mineru-runtime-resource-unverified' }) },
      'MinerU installation unavailable',
    );
    quit();
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
    expect(fixture.mineru.close).not.toHaveBeenCalled();
    expect(fixture.exit).not.toHaveBeenCalledWith(1);
  });

  it('checks supplied resource identity before factory admission and again on later owner use without forgetting the installed object', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    const stale = new Error('mineru-resources-changed');
    fixture.assertMineruResources.mockImplementation(() => {
      throw stale;
    });
    expect(() => fixture.installMineru.mock.calls[0]![0].assertCurrent()).toThrow(stale);
    expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
  });

  it('does not construct or publish when the supplier identity becomes invalid before admission', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    const stale = new Error('mineru-resources-changed');
    fixture.assertMineruResources.mockImplementation(() => {
      throw stale;
    });
    await bootstrap();
    expect(fixture.installMineru).not.toHaveBeenCalled();
    expect((await import('../main/index')).getMainMineruRuntime()).toBeUndefined();
    expect(fixture.warn).toHaveBeenCalledWith({ err: stale }, 'MinerU installation unavailable');
  });

  it('joins a delayed startup on quit and refuses late construction or window creation before safely taking the absent-parser path', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.quiesceGate = deferred();
    const main = await import('../main/index');
    await vi.waitFor(() => expect(fixture.supplyMineru).toHaveBeenCalledOnce());
    quit();
    expect(fixture.resources.close).not.toHaveBeenCalled();
    expect(fixture.closeVector).not.toHaveBeenCalled();
    fixture.state.quiesceGate.resolve();
    await fixture.state.startup;
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
    expect(main.getMainMineruRuntime()).toBeUndefined();
    expect(fixture.installMineru).not.toHaveBeenCalled();
    expect(fixture.assertMineruResources).toHaveBeenCalledOnce();
    expect(fixture.warn).toHaveBeenCalledWith(
      {
        err: expect.objectContaining({
          message: expect.stringMatching(/mineru-main-(owner-not-current|quit)/),
        }),
      },
      'MinerU installation unavailable',
    );
  });

  it('joins the actual native drain, then physical close, before reranker/Core and shared/native/store finalization', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.nativeGate = deferred();
    fixture.state.mineruCloseGate = deferred();
    await bootstrap();
    const main = await import('../main/index');
    quit();
    expect(fixture.sealNative).toHaveBeenCalledOnce();
    expect(fixture.nativeFence.stopWaiting).toHaveBeenCalledOnce();
    expect(fixture.nativeFence.drain).toHaveBeenCalledOnce();
    expect(fixture.mineru.close).not.toHaveBeenCalled();
    fixture.state.nativeGate.resolve();
    await vi.waitFor(() => expect(fixture.mineru.close).toHaveBeenCalledOnce());
    expect(main.getMainMineruRuntime()).toBe(fixture.mineru);
    expect(fixture.closeVector).not.toHaveBeenCalled();
    fixture.state.mineruCloseGate.resolve();
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
    expect(main.getMainMineruRuntime()).toBeUndefined();
    expect(fixture.exit).not.toHaveBeenCalledWith(1);
    const events = fixture.state.events;
    // P1R1 parallelizes independent Stage A (parser/mineru) & Stage B (reranker/core),
    // while strictly joining all buckets before shared/native/store finalization.
    for (const [first, next] of [
      ['parser.drained', 'mineru.close'],
      ['mineru.closed', 'shared.closed'],
      ['resource.closed', 'shared.closed'],
      ['native.closed', 'shared.closed'],
      ['core.prepare', 'shared.closed'],
      ['shared.closed', 'core.finish'],
      ['core.finish', 'sqlite.closed'],
    ]) {
      expect(events.indexOf(first)).toBeGreaterThanOrEqual(0);
      expect(events.indexOf(first)).toBeLessThan(events.indexOf(next));
    }
  });

  it.each([
    'native-seal',
    'native-stop',
    'native-drain-sync',
    'native-drain-reject',
    'mineru-close',
  ])('still attempts actual physical close and retains failed retirement on %s', async (failAt) => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.failAt = failAt;
    if (failAt === 'native-drain-reject') fixture.state.nativeGate = deferred();
    await bootstrap();
    const main = await import('../main/index');
    quit();
    if (failAt === 'native-drain-reject') {
      expect(fixture.mineru.close).not.toHaveBeenCalled();
      fixture.state.nativeGate!.reject(new Error('native-work-unknown'));
    }
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fixture.mineru.close).toHaveBeenCalledOnce();
    expect(main.getMainMineruRuntime()).toBe(fixture.mineru);
    expect(() => fixture.installMineru.mock.calls[0]![0].assertCurrent()).toThrow(
      /mineru-main-(owner-not-current|quit)/,
    );
    expect(fixture.closeVector).not.toHaveBeenCalled();
    expect(fixture.closeGlobal).not.toHaveBeenCalled();
    expect(fixture.core.finishQuit).not.toHaveBeenCalled();
    // P1R1-#2: failNativeQuit finalizes SQLite/gateway/transcripts once before exit(1).
    expect(fixture.closeDb).toHaveBeenCalledOnce();
    expect(fixture.closeGateway).toHaveBeenCalledOnce();
    expect(fixture.closeTranscripts).toHaveBeenCalledOnce();
    expect(fixture.quit).not.toHaveBeenCalled();
    expect(fixture.error).toHaveBeenCalled();
  });

  it('attempts physical close even when the installed runtime seal also rejects', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    vi.mocked(fixture.mineru.seal).mockImplementation(() => {
      throw new Error('mineru-seal-failed');
    });
    quit();
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fixture.nativeFence.drain).toHaveBeenCalledOnce();
    expect(fixture.mineru.close).toHaveBeenCalledOnce();
    expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
    expect(fixture.closeDb).toHaveBeenCalledOnce();
  });

  it('preserves both the actual native failure and unconfirmed physical close in the final refusal', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    fixture.state.nativeGate = deferred();
    fixture.state.failAt = 'mineru-close';
    await bootstrap();
    quit();
    fixture.state.nativeGate.reject(new Error('native-work-unknown'));
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    const record = fixture.error.mock.calls.at(-1)?.[0];
    if (!record || typeof record !== 'object' || !('err' in record))
      throw new Error('Missing actual Main shutdown error');
    function messages(error: unknown): string[] {
      return error instanceof AggregateError
        ? error.errors.flatMap(messages)
        : [error instanceof Error ? error.message : String(error)];
    }
    expect(messages(record.err)).toEqual(
      expect.arrayContaining(['native-work-unknown', 'mineru-worker-cleanup-unknown']),
    );
    expect(fixture.mineru.close).toHaveBeenCalledOnce();
    expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
    expect(fixture.closeDb).toHaveBeenCalledOnce();
  });

  it('wraps the actual global startup opening before it is entered', async () => {
    await bootstrap();
    expect(fixture.nativeOpening).toHaveBeenCalledOnce();
  });

  it('still installs against the captured Core when a separate settings IPC registration fails', async () => {
    fixture.state.failAt = 'embedding-ipc';
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
    expect(fixture.installMineru.mock.calls[0]![0].resources).toBe(
      fixture.core.sharedLocalResources,
    );
    expect(() => fixture.setResolver.mock.calls[0]![0]({})).toThrow(
      'selected-local-reranker-unavailable',
    );
  });
  it('uses one Core/service for IPC and the live assignment getter', async () => {
    await bootstrap();
    expect(fixture.createCore).toHaveBeenCalledOnce();
    expect(fixture.createResources).toHaveBeenCalledExactlyOnceWith(fixture.core);
    expect(fixture.registerCore.mock.calls[0]?.[0]).toBe(fixture.core);
    expect(fixture.registerResources).toHaveBeenCalledExactlyOnceWith(
      fixture.resources,
      expect.any(Function),
      expect.any(String),
    );
    expect(fixture.setResolver).toHaveBeenCalledOnce();
    const resolver = fixture.setResolver.mock.calls[0]![0];
    const identity = { projectPath: 'synthetic-project', requestId: 'request' };
    expect(resolver(identity)).toEqual({
      provider: fixture.resources.currentProvider,
      context: { ...identity, selectionRevision: 'local-revision' },
    });
    fixture.state.provider = { selectionRevision: 'replacement' };
    expect(resolver(identity)?.provider).toBe(fixture.resources.currentProvider);
    fixture.state.provider = undefined;
    expect(() => resolver(identity)).toThrow('selected-local-reranker-unavailable');
    fixture.state.backend = 'remote';
    expect(resolver(identity)).toBeNull();
  });

  it.each(['core', 'embedding-ipc', 'resource', 'ipc'])(
    'keeps the local-selected guard installed when %s initialization throws',
    async (failAt) => {
      fixture.state.failAt = failAt;
      fixture.state.provider = undefined;
      await bootstrap();
      expect(fixture.setResolver).toHaveBeenCalledOnce();
      expect(fixture.setResolver.mock.invocationCallOrder[0]).toBeLessThan(
        fixture.createCore.mock.invocationCallOrder[0]!,
      );
      expect(() => fixture.setResolver.mock.calls[0]![0]({})).toThrow(
        'selected-local-reranker-unavailable',
      );
      expect(fixture.warn).toHaveBeenCalledWith(
        expect.anything(),
        'local model settings unavailable',
      );
    },
  );

  it('keeps inference connected to the same service if resource IPC registration throws', async () => {
    fixture.state.failAt = 'ipc';
    await bootstrap();
    expect(fixture.setResolver.mock.calls[0]![0]({})?.provider).toBe(
      fixture.resources.currentProvider,
    );
  });

  it('awaits active resource close before Core prepare and joins the independent native drain before final shared/SQLite close', async () => {
    fixture.state.resourceGate = deferred();
    fixture.state.hostGate = deferred();
    await bootstrap();
    quit();
    expect(fixture.core.stopAdmission).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(fixture.resources.close).toHaveBeenCalledOnce());
    expect(() => fixture.setResolver.mock.calls[0]![0]({})).toThrow(
      'selected-local-reranker-unavailable',
    );
    expect(fixture.sharedClosed).not.toHaveBeenCalled();
    expect(fixture.closeDb).not.toHaveBeenCalled();
    fixture.state.resourceGate.resolve();
    await vi.waitFor(() => expect(fixture.core.prepareQuit).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(fixture.closeHosts).toHaveBeenCalledOnce());
    expect(fixture.sharedClosed).not.toHaveBeenCalled();
    expect(fixture.core.finishQuit).not.toHaveBeenCalled();
    fixture.state.hostGate.resolve();
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
    expect(fixture.core.finishQuit).toHaveBeenCalledOnce();
    expect(fixture.quit).toHaveBeenCalledOnce();
    expect(fixture.exit).not.toHaveBeenCalledWith(1);
    const events = fixture.state.events;
    expect(events.indexOf('resource.ipc.off')).toBeLessThan(events.indexOf('resource.close'));
    expect(events.indexOf('resource.closed')).toBeLessThan(events.indexOf('shared.closed'));
    expect(events.indexOf('core.prepare')).toBeLessThan(events.indexOf('shared.closed'));
    expect(events.indexOf('native.closed')).toBeLessThan(events.indexOf('shared.closed'));
    expect(events.indexOf('shared.closed')).toBeLessThan(events.indexOf('core.finish'));
    expect(events.indexOf('core.finish')).toBeLessThan(events.indexOf('sqlite.closed'));
  });

  it.each([false, true])(
    'still attempts Core prepare after resource rejection and refuses successful finalization (prepare also fails: %s)',
    async (prepareFails) => {
      fixture.state.resourceGate = deferred();
      fixture.state.prepareFails = prepareFails;
      await bootstrap();
      quit();
      expect(fixture.core.prepareQuit).not.toHaveBeenCalled();
      fixture.state.resourceGate.reject(new Error('resource-close-failed'));
      await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
      expect(fixture.core.prepareQuit).toHaveBeenCalledOnce();
      expect(fixture.sharedClosed).not.toHaveBeenCalled();
      expect(fixture.closeGlobal).not.toHaveBeenCalled();
      expect(fixture.core.finishQuit).not.toHaveBeenCalled();
      expect(fixture.closeDb).toHaveBeenCalledOnce();
      expect(fixture.closeGateway).toHaveBeenCalledOnce();
      expect(fixture.closeTranscripts).toHaveBeenCalledOnce();
      expect(fixture.quit).not.toHaveBeenCalled();
    },
  );
});

describe('Main document parser ports', () => {
  function event() {
    const frame = {};
    return { sender: { mainFrame: frame }, senderFrame: frame };
  }
  function activate() {
    const callback = fixture.registerResearch.mock.calls[0]?.[0];
    if (!callback) throw new Error('Main global activation not mounted');
    return callback;
  }
  it('activates only the already-bound owner in the actual opening scope and awaits no-argument registration', async () => {
    await bootstrap();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
    fixture.state.globalRegistrationGate = deferred();
    const e = event(),
      flight = activate()(e);
    expect(fixture.globalOwner.registerDocumentParser).toHaveBeenCalledExactlyOnceWith();
    let settled = false;
    void flight.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    fixture.state.globalRegistrationGate.resolve();
    const assertCurrent = await flight;
    assertCurrent();
    expect(fixture.globalWitness).toHaveBeenCalledWith(fixture.globalOwner.binding);
    expect(fixture.openGlobal).toHaveBeenCalledOnce();
  });
  it('never creates an absent global owner from an explicit parser action', async () => {
    fixture.state.globalOwnerMissing = true;
    await bootstrap();
    await expect(activate()(event())).rejects.toThrow('global-material-owner-unavailable');
    expect(fixture.openGlobal).toHaveBeenCalledOnce();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
  });
  it.each(['frame', 'owner'] as const)(
    'rejects a changed %s across pending owner registration',
    async (changed) => {
      await bootstrap();
      fixture.state.globalRegistrationGate = deferred();
      const e = event(),
        flight = activate()(e);
      if (changed === 'frame') e.sender.mainFrame = {};
      else fixture.state.globalOwnerCurrent = false;
      fixture.state.globalRegistrationGate.resolve();
      await expect(flight).rejects.toThrow(
        changed === 'frame' ? 'untrusted-frame' : 'global-material-source-owner-changed',
      );
    },
  );
  it('the returned real owner assertion refuses physical quit', async () => {
    await bootstrap();
    const guard = await activate()(event());
    quit();
    expect(guard).toThrow('mineru-main-owner-not-current');
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
  });
  it('passes one namespace-aware reader to Core, forwards exact native results and never sends project failures to global', async () => {
    await bootstrap();
    const read = fixture.createCore.mock.calls[0]?.[0];
    if (!read) throw new Error('Main reader not mounted');
    const project = {
      namespace: {
        kind: 'project' as const,
        projectPath: 'C:/fixture/project',
        workId: 'fixture-work',
        registryId: '10001',
      },
      sourceId: 'fixture-source',
      jobId: 'fixture-job',
    };
    const global = {
      ...project,
      namespace: {
        kind: 'global-materials' as const,
        storeId: 'fixture-store',
        libraryId: 'fixture-library',
        libraryGeneration: 1,
        rootBindingRevision: 1,
      },
    };
    const projectObservation = Object.freeze({ fixture: 'actual-project-port-result' });
    const globalObservation = Object.freeze({ fixture: 'actual-global-port-result' });
    fixture.readProject.mockResolvedValueOnce(projectObservation);
    fixture.readGlobal.mockResolvedValueOnce(globalObservation);
    await expect(read(project)).resolves.toBe(projectObservation);
    expect(fixture.readProject).toHaveBeenCalledExactlyOnceWith(project);
    expect(fixture.readGlobal).not.toHaveBeenCalled();
    await expect(read(global)).resolves.toBe(globalObservation);
    expect(fixture.readGlobal).toHaveBeenCalledExactlyOnceWith(global);
    for (const reason of [
      'native-document-owner-unavailable',
      'native-document-work-changed',
      'mineru-index-owner-unavailable',
    ]) {
      const failure = new Error(reason);
      fixture.readProject.mockRejectedValueOnce(failure);
      await expect(read(project)).rejects.toBe(failure);
    }
    expect(fixture.readGlobal).toHaveBeenCalledOnce();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
  });
});

describe('Main retained maintenance failure CR33', () => {
  function leafErrors(error: unknown): unknown[] {
    return error instanceof AggregateError ? error.errors.flatMap(leafErrors) : [error];
  }
  function assertNoFinalization() {
    expect(fixture.closeVector).not.toHaveBeenCalled();
    expect(fixture.sharedClosed).not.toHaveBeenCalled();
    expect(fixture.closeGlobal).not.toHaveBeenCalled();
    expect(fixture.core.finishQuit).not.toHaveBeenCalled();
    expect(fixture.closeDb).toHaveBeenCalledOnce();
    expect(fixture.quit).not.toHaveBeenCalled();
  }
  it('a later quit preserves the actual failed restore recovery even after fresh native and physical drains succeed', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    fixture.state.restoreState = 'refused-before-checkout';
    fixture.state.failAt = 'resume';
    const result = await restore();
    expect(result.error?.detail).toContain('mineru-native-owner-intake-sealed');
    const retained = vi
      .mocked(fixture.nativeFence.resume)
      .mock.results.find((value) => value.type === 'throw')?.value;
    expect(retained).toBeInstanceOf(Error);
    // The restore flight has settled; there is an actual reinstalled runtime to close.
    await Promise.resolve();
    expect(fixture.installMineru).toHaveBeenCalledTimes(2);
    fixture.state.failAt = undefined;
    quit();
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fixture.mineru.close).toHaveBeenCalledTimes(2);
    expect(fixture.state.events.filter((value) => value === 'parser.drained')).toHaveLength(2);
    const logged = fixture.error.mock.calls.find(
      ([, message]) => message === 'native shutdown failed; native receipts retained',
    )?.[0]?.err;
    expect(leafErrors(logged)).toContain(retained);
    assertNoFinalization();
  });
  it('an overlapping quit joins a resolving restore and retains the recovery failure before finalizers', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    const actualCompletion = fixture.restoreCore.getMockImplementation();
    if (!actualCompletion) throw new Error('Actual restore fixture completion unavailable');
    fixture.restoreCore.mockImplementationOnce(async (...args) => {
      const result = await actualCompletion(...args);
      // Real async boundary: coordinator has settled, Main recovery has not resumed.
      queueMicrotask(quit);
      return result;
    });
    expect((await restore()).state).toBe('partial-or-unknown');
    await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
    expect(fixture.mineru.close).toHaveBeenCalledOnce();
    expect(fixture.state.events.filter((value) => value === 'parser.drained')).toHaveLength(2);
    const logged = fixture.error.mock.calls.find(
      ([, message]) => message === 'native shutdown failed; native receipts retained',
    )?.[0]?.err;
    expect(
      leafErrors(logged).some(
        (value) => value instanceof Error && value.message === 'mineru-main-owner-not-current',
      ),
    ).toBe(true);
    assertNoFinalization();
  });
});

function maintenanceLeafErrors(error: unknown): unknown[] {
  return error instanceof AggregateError ? error.errors.flatMap(maintenanceLeafErrors) : [error];
}
function assertMaintenancePreventsFinalization(quitFinalized = false) {
  expect(fixture.closeVector).not.toHaveBeenCalled();
  expect(fixture.sharedClosed).not.toHaveBeenCalled();
  expect(fixture.closeGlobal).not.toHaveBeenCalled();
  expect(fixture.core.finishQuit).not.toHaveBeenCalled();
  if (quitFinalized) expect(fixture.closeDb).toHaveBeenCalledOnce();
  else expect(fixture.closeDb).not.toHaveBeenCalled();
  expect(fixture.quit).not.toHaveBeenCalled();
}
function loggedMaintenanceFailure() {
  return fixture.error.mock.calls.find(
    ([, message]) => message === 'native shutdown failed; native receipts retained',
  )?.[0]?.err;
}

describe('Main pre-restore recovery CR34', () => {
  it('recovers a stale request before coordinator entry with the current Main, replacement runtime and surviving-owner resume guard', async () => {
    fixture.state.supply = {
      supplied: true,
      options: fixture.mineruOptions,
      assertCurrent: fixture.assertMineruResources,
    };
    await bootstrap();
    const main = await import('../main/index'),
      originalGuard = fixture.installMineru.mock.calls[0]![0].assertCurrent;
    const replacement = { ...fixture.mineru, owner: { ...fixture.mineru.owner } };
    fixture.installMineru.mockImplementationOnce((options) => {
      options.assertCurrent();
      return replacement;
    });
    const stale = new Error('restore-request-frame-expired');
    let current = true;
    fixture.state.nativeGate = deferred();
    const flight = restore(() => {
      if (!current) throw stale;
    });
    expect(fixture.nativeFence.drain).toHaveBeenCalledOnce();
    current = false;
    fixture.state.nativeGate.resolve();
    await expect(flight).rejects.toBe(stale);
    expect(fixture.restoreCore).not.toHaveBeenCalled();
    expect(fixture.rebindCall).not.toHaveBeenCalled();
    expect(fixture.nativeFence.resume).toHaveBeenCalledOnce();
    expect(fixture.installMineru).toHaveBeenCalledTimes(2);
    expect(fixture.installMineru.mock.calls[1]![0].resources).toBe(
      fixture.core.sharedLocalResources,
    );
    expect(fixture.assertMineruResources).toHaveBeenCalledTimes(8);
    expect(main.getMainMineruRuntime()).toBe(replacement);
    expect(fixture.installMineru.mock.calls[1]![0].assertCurrent).not.toThrow();
    expect(originalGuard).toThrow('mineru-main-runtime-not-current');
    // A later authorized request proves Main released its recovered maintenance hold.
    expect((await restore()).state).toBe('restored');
    expect(fixture.state.events.indexOf('mineru.closed')).toBeLessThan(
      fixture.state.events.indexOf('parser.resume'),
    );
  });

  it.each(['mineru-factory', 'resume'])(
    'keeps the stale request error and latches a real %s recovery failure through subsequent quit',
    async (failAt) => {
      fixture.state.supply = {
        supplied: true,
        options: fixture.mineruOptions,
        assertCurrent: fixture.assertMineruResources,
      };
      await bootstrap();
      fixture.state.failAt = failAt;
      const stale = new Error('restore-request-expired');
      let checks = 0;
      await expect(
        restore(() => {
          if (++checks > 1) throw stale;
        }),
      ).rejects.toBe(stale);
      expect(fixture.restoreCore).not.toHaveBeenCalled();
      await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
      if (failAt === 'mineru-factory') expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
      else expect(fixture.nativeFence.resume).toHaveBeenCalledOnce();
      const main = await import('../main/index');
      expect(main.getMainMineruRuntime()).toBe(
        failAt === 'mineru-factory' ? undefined : fixture.mineru,
      );
      fixture.state.failAt = undefined;
      quit();
      await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
      const errors = maintenanceLeafErrors(loggedMaintenanceFailure());
      expect(errors).toContain(stale);
      expect(
        errors.some(
          (error) =>
            error instanceof Error &&
            error.message ===
              (failAt === 'mineru-factory'
                ? 'mineru-runtime-resource-unverified'
                : 'mineru-native-owner-intake-sealed'),
        ),
      ).toBe(true);
      expect(fixture.mineru.close).toHaveBeenCalledTimes(failAt === 'mineru-factory' ? 1 : 2);
      assertMaintenancePreventsFinalization(true);
    },
  );
});

describe('Main surviving-owner replacement CR35', () => {
  it.each([false, true])(
    'holds intake across a pending actual replacement import (replacement fails: %s)',
    async (fails) => {
      fixture.state.supply = {
        supplied: true,
        options: fixture.mineruOptions,
        assertCurrent: fixture.assertMineruResources,
      };
      await bootstrap();
      const main = await import('../main/index');
      const waiting = deferred(),
        importEntered = vi.fn();
      // Re-evaluate only the dynamic supplier seam; retain the actual mounted Main.
      vi.doMock('../main/model/mineruRuntimeProduction', async () => {
        importEntered();
        await waiting.promise;
        return { supplyProductionMineruRuntimeResources: fixture.supplyMineru };
      });
      vi.resetModules();
      fixture.state.failAt = 'live-owners';
      const flight = restore();
      await vi.waitFor(() => expect(importEntered).toHaveBeenCalledOnce());
      expect(fixture.rebindCall).toHaveBeenCalledOnce();
      expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
      expect(main.getMainMineruRuntime()).toBeUndefined();
      expect(fixture.installMineru).toHaveBeenCalledOnce();
      if (fails) fixture.state.failAt = 'mineru-factory';
      waiting.resolve();
      const result = await flight;
      expect(fixture.installMineru).toHaveBeenCalledTimes(2);
      if (fails) {
        expect(result.state).toBe('partial-or-unknown');
        expect(result.error?.detail).toContain('mineru-runtime-resource-unverified');
        expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
        expect(main.getMainMineruRuntime()).toBeUndefined();
        await expect(restore()).rejects.toThrow('mineru-main-maintenance-held');
      } else {
        expect(result.state).toBe('restored');
        expect(main.getMainMineruRuntime()).toBe(fixture.mineru);
        expect(fixture.nativeFence.resume).toHaveBeenCalledOnce();
        expect(fixture.installMineru.mock.invocationCallOrder[1]).toBeLessThan(
          vi.mocked(fixture.nativeFence.resume).mock.invocationCallOrder[0]!,
        );
      }
    },
  );
});

describe('Main native phase CR36', () => {
  it.each(['restore', 'quit'] as const)(
    'a synchronous stop error still awaits the actual pending %s drain before physical close',
    async (phase) => {
      fixture.state.supply = {
        supplied: true,
        options: fixture.mineruOptions,
        assertCurrent: fixture.assertMineruResources,
      };
      await bootstrap();
      fixture.state.nativeGate = deferred();
      const stopFailure = new Error('actual-stop-waiting-failed'),
        drainFailure = new Error('actual-native-work-failed');
      vi.mocked(fixture.nativeFence.stopWaiting).mockImplementationOnce(() => {
        throw stopFailure;
      });
      const flight = phase === 'restore' ? restore() : undefined;
      if (phase === 'quit') quit();
      expect(fixture.nativeFence.drain).toHaveBeenCalledOnce();
      expect(fixture.mineru.close).not.toHaveBeenCalled();
      expect(fixture.restoreCore).not.toHaveBeenCalled();
      assertMaintenancePreventsFinalization();
      fixture.state.nativeGate.reject(drainFailure);
      let error: unknown;
      if (flight) {
        try {
          await flight;
        } catch (failure) {
          error = failure;
        }
        expect(error).toBeInstanceOf(AggregateError);
        expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
        error = loggedMaintenanceFailure();
      }
      expect(maintenanceLeafErrors(error)).toEqual(
        expect.arrayContaining([stopFailure, drainFailure]),
      );
      expect(fixture.mineru.close).toHaveBeenCalledOnce();
      expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
      assertMaintenancePreventsFinalization(phase === 'quit');
    },
  );

  it.each([false, true])(
    'a rejected in-flight restore and fresh stop error still join the real quit drain before another physical close (drain rejects: %s)',
    async (rejects) => {
      fixture.state.supply = {
        supplied: true,
        options: fixture.mineruOptions,
        assertCurrent: fixture.assertMineruResources,
      };
      await bootstrap();
      const physicalFailure = new Error('restore-physical-close-unknown'),
        stopFailure = new Error('quit-stop-waiting-failed'),
        drainFailure = new Error('quit-native-work-unknown');
      fixture.state.mineruCloseGate = deferred();
      const flight = restore();
      await vi.waitFor(() => expect(fixture.mineru.close).toHaveBeenCalledOnce());
      fixture.state.nativeGate = deferred();
      vi.mocked(fixture.nativeFence.stopWaiting).mockImplementationOnce(() => {
        throw stopFailure;
      });
      quit();
      expect(fixture.nativeFence.drain).toHaveBeenCalledOnce();
      fixture.state.mineruCloseGate.reject(physicalFailure);
      await expect(flight).rejects.toThrow('mineru-main-retirement-incomplete');
      fixture.state.mineruCloseGate = undefined;
      await vi.waitFor(() => expect(fixture.nativeFence.drain).toHaveBeenCalledTimes(2));
      expect(fixture.sealNative).toHaveBeenCalledTimes(2);
      expect(fixture.mineru.close).toHaveBeenCalledOnce();
      assertMaintenancePreventsFinalization();
      if (rejects) fixture.state.nativeGate.reject(drainFailure);
      else fixture.state.nativeGate.resolve();
      await vi.waitFor(() => expect(fixture.exit).toHaveBeenCalledExactlyOnceWith(1));
      expect(fixture.mineru.close).toHaveBeenCalledTimes(2);
      const errors = maintenanceLeafErrors(loggedMaintenanceFailure());
      expect(errors).toEqual(expect.arrayContaining([physicalFailure, stopFailure]));
      if (rejects) expect(errors).toContain(drainFailure);
      expect(fixture.restoreCore).not.toHaveBeenCalled();
      expect(fixture.nativeFence.resume).not.toHaveBeenCalled();
      expect((await import('../main/index')).getMainMineruRuntime()).toBe(fixture.mineru);
      assertMaintenancePreventsFinalization(true);
    },
  );
});

/** Typed delegation DTOs only, never native admission or retained-publication proof. */
function mainIndexArguments(namespace: DocumentParseOriginal['namespace']) {
  const hash = 'a'.repeat(64),
    sourceId = 'fixture-source';
  const original: DocumentParseOriginal = {
    namespace,
    sourceRef: {
      work:
        namespace.kind === 'project'
          ? { namespace: 'project', workId: namespace.workId, registryId: namespace.registryId }
          : { namespace: 'global' },
      domain: 'material',
      sourceId,
      clock: 'material-content-hash',
      revision: hash,
    },
    sourcePath: 'C:/fixture/material.pdf',
    sourceByteHash: `sha256:${hash}`,
    config: { version: 2, revision: `sha256:${hash}`, ...DEFAULT_DOC_PARSER_V2_SETTINGS },
    recipe: {
      mode: 'local',
      parser: 'mineru',
      parserVersion: '4.2.3',
      modelRevision: 'fixture-only',
      options: {},
      schema: 'closure.mineru-artifacts.v1',
      pageScope: 'all',
    },
    capturedAt: 0,
    sourceInput: { sha256: hash, fingerprint: null },
    derivedBeforeHash: null,
    registeredMaterialHash: hash,
  };
  const job: DocumentParseJob = {
    version: 1,
    jobId: '11111111-1111-4111-8111-111111111111',
    sourceId,
    original,
    status: 'pending',
    stages: {
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'pending',
      notify: 'pending',
    },
    recipeHash: hash,
    coverage: 'unknown',
    createdAt: 0,
    updatedAt: 0,
  };
  const artifact: DocumentParseArtifact = {
    schema: 'closure.mineru-artifacts.v1',
    jobId: job.jobId,
    sourceByteHash: original.sourceByteHash,
    recipeHash: hash,
    archiveHash: hash,
    markdown: 'fixture-only',
    coverage: 'unknown',
    pages: [],
    files: [],
  };
  return { job, artifact, locator: { namespace, sourceId, jobId: job.jobId } };
}
function mainIndexPorts() {
  const [read, write] = fixture.createCore.mock.calls[0] ?? [];
  if (!read || !write) throw new Error('Actual Main index pair not mounted');
  return { read, write };
}

describe('Main same-registration index writer02', () => {
  it.each(['project', 'global-materials'] as const)(
    'delegates the exact %s job and artifact to its existing registration pair while preserving the read facade',
    async (kind) => {
      await bootstrap();
      const { read, write } = mainIndexPorts();
      expect(fixture.indexResources).not.toHaveBeenCalled();
      const namespace: DocumentParseOriginal['namespace'] =
        kind === 'project'
          ? { kind, projectPath: 'C:/fixture/project', workId: 'fixture-work', registryId: '10001' }
          : {
              kind,
              storeId: 'fixture-store',
              libraryId: 'fixture-library',
              libraryGeneration: 1,
              rootBindingRevision: 1,
            };
      const { job, artifact, locator } = mainIndexArguments(namespace),
        waiting = deferred();
      const observation = { job, artifact, assertCurrent: vi.fn() };
      const current = vi.fn<DocumentParseIndexReadCurrent>(async () => {
        throw new Error('No current observation in writer delegation fixture');
      });
      const registered: DocumentParseIndexResources = Object.freeze({
        documentParseIndexRead: vi.fn<DocumentParseIndexRead>(async () => observation),
        documentParseIndexReadCurrent: current,
        indexDocumentParseArtifact: vi.fn<DocumentParseIndexWrite>(async () => {
          await waiting.promise;
        }),
      });
      fixture.indexResources.mockReturnValue(registered);
      const facade = kind === 'project' ? fixture.readProject : fixture.readGlobal;
      facade.mockImplementation(registered.documentParseIndexRead);
      await expect(read(locator)).resolves.toBe(observation);
      expect(facade).toHaveBeenCalledExactlyOnceWith(locator);
      expect(fixture.indexResources).not.toHaveBeenCalled();
      const flight = write(job, artifact);
      let settled = false;
      void flight.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(fixture.indexResources).toHaveBeenCalledExactlyOnceWith(job.original.namespace);
      expect(fixture.indexResources.mock.calls[0]![0]).toBe(namespace);
      expect(registered.indexDocumentParseArtifact).toHaveBeenCalledExactlyOnceWith(job, artifact);
      expect(vi.mocked(registered.indexDocumentParseArtifact).mock.calls[0]![0]).toBe(job);
      expect(vi.mocked(registered.indexDocumentParseArtifact).mock.calls[0]![1]).toBe(artifact);
      waiting.resolve();
      await expect(flight).resolves.toBeUndefined();
      expect(registered.documentParseIndexRead).toHaveBeenCalledOnce();
      expect(registered.documentParseIndexReadCurrent).toBe(current);
      expect(current).not.toHaveBeenCalled();
      expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
      expect(fixture.nativeOpening).toHaveBeenCalledOnce();
      expect(fixture.openGlobal).toHaveBeenCalledOnce();
      expect(fixture.quiesceForIndex).not.toHaveBeenCalled();
      expect(fixture.installMineru).not.toHaveBeenCalled();
    },
  );

  it.each([
    'mineru-native-owner-unavailable',
    'mineru-index-namespace-mismatch',
    'mineru-native-intake-sealed',
    'mineru-native-owner-intake-sealed',
    'waiting-stopped',
    'native-owner-not-current',
  ])(
    'preserves the actual %s refusal without activation, fallback or read-as-permission',
    async (reason) => {
      await bootstrap();
      const { write } = mainIndexPorts();
      const namespace: DocumentParseOriginal['namespace'] =
        reason === 'mineru-index-namespace-mismatch'
          ? {
              kind: 'project',
              projectPath: 'C:/fixture/project',
              workId: 'stale-work',
              registryId: 'wrong-registration',
            }
          : {
              kind: 'global-materials',
              storeId: 'fixture-store',
              libraryId: 'fixture-library',
              libraryGeneration: 2,
              rootBindingRevision: 2,
            };
      const { job, artifact } = mainIndexArguments(namespace),
        failure = new Error(reason);
      fixture.indexResources.mockImplementationOnce(() => {
        throw failure;
      });
      await expect(write(job, artifact)).rejects.toBe(failure);
      expect(fixture.indexResources).toHaveBeenCalledExactlyOnceWith(namespace);
      expect(fixture.readProject).not.toHaveBeenCalled();
      expect(fixture.readGlobal).not.toHaveBeenCalled();
      expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
      expect(fixture.nativeOpening).toHaveBeenCalledOnce();
      expect(fixture.openGlobal).toHaveBeenCalledOnce();
      expect(fixture.quiesceForIndex).not.toHaveBeenCalled();
      expect(fixture.installMineru).not.toHaveBeenCalled();
    },
  );

  it('awaits its captured pair and preserves a stale consumer failure without redirecting pending work to a replacement', async () => {
    await bootstrap();
    const { write } = mainIndexPorts();
    const { job, artifact } = mainIndexArguments({
      kind: 'project',
      projectPath: 'C:/fixture/project',
      workId: 'fixture-work',
      registryId: '10001',
    });
    const waiting = deferred(),
      failure = new Error('actual-entered-registration-no-longer-current');
    const read = vi.fn<DocumentParseIndexRead>(async () => {
      throw new Error('No read permission implied');
    });
    const oldCurrent = vi.fn<DocumentParseIndexReadCurrent>(async () => {
      throw new Error('No current observation from the stale writer pair');
    });
    const replacementCurrent = vi.fn<DocumentParseIndexReadCurrent>(async () => {
      throw new Error('No current observation from the replacement writer pair');
    });
    const oldPair: DocumentParseIndexResources = Object.freeze({
      documentParseIndexRead: read,
      documentParseIndexReadCurrent: oldCurrent,
      indexDocumentParseArtifact: vi.fn<DocumentParseIndexWrite>(async () => {
        await waiting.promise;
        throw failure;
      }),
    });
    const replacement: DocumentParseIndexResources = Object.freeze({
      documentParseIndexRead: read,
      documentParseIndexReadCurrent: replacementCurrent,
      indexDocumentParseArtifact: vi.fn<DocumentParseIndexWrite>(async () => {}),
    });
    fixture.indexResources.mockReturnValueOnce(oldPair).mockReturnValue(replacement);
    const flight = write(job, artifact);
    expect(oldPair.indexDocumentParseArtifact).toHaveBeenCalledExactlyOnceWith(job, artifact);
    waiting.resolve();
    await expect(flight).rejects.toBe(failure);
    expect(fixture.indexResources).toHaveBeenCalledOnce();
    expect(replacement.indexDocumentParseArtifact).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(oldPair.documentParseIndexReadCurrent).toBe(oldCurrent);
    expect(replacement.documentParseIndexReadCurrent).toBe(replacementCurrent);
    expect(oldCurrent).not.toBe(replacementCurrent);
    expect(oldCurrent).not.toHaveBeenCalled();
    expect(replacementCurrent).not.toHaveBeenCalled();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
  });

  it('refuses new writer resolution after the actual Main quit fence without activating any owner', async () => {
    await bootstrap();
    const { write } = mainIndexPorts();
    const { job, artifact } = mainIndexArguments({
      kind: 'global-materials',
      storeId: 'fixture-store',
      libraryId: 'fixture-library',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    });
    quit();
    await expect(write(job, artifact)).rejects.toThrow('mineru-main-owner-not-current');
    expect(fixture.indexResources).not.toHaveBeenCalled();
    expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
  });
});

const mainBudgetFs09 = await vi.importActual<typeof import('node:fs')>('node:fs');
const mainBudgetRoots09: string[] = [];
afterAll(() => {
  for (const root of mainBudgetRoots09)
    mainBudgetFs09.rmSync(root, { recursive: true, force: true });
});
function mainBudget09() {
  const root = mainBudgetFs09.mkdtempSync(path.join(os.tmpdir(), 'global-budget-main09-'));
  mainBudgetRoots09.push(root);
  fixture.state.userData = root;
  return {
    root,
    file: path.join(
      root,
      'settings',
      'global-material-rebuild',
      '.closure',
      'run-budget-plans.json',
    ),
  };
}
function mountedBudget09() {
  const budget = fixture.registerCore.mock.calls[0]?.[4],
    plans = fixture.createCore.mock.calls[0]?.[2],
    prepare = fixture.createCore.mock.calls[0]?.[3];
  if (!budget || !plans || !prepare)
    throw new Error('Actual Main global budget supplier is not bound');
  return { budget, plans, prepare };
}
it('budget09 actual Main passes the same app-global file supplier to Production and settings without startup or read initialization', async () => {
  const { file } = mainBudget09();
  await bootstrap();
  const { budget, plans, prepare } = mountedBudget09();
  expect(plans).toBe(budget.plans);
  expect(prepare).toBe(budget.prepareForRebuild);
  expect(budget.read()).toMatchObject({
    scope: 'application-global-material-rebuild',
    phase: 'unconfigured',
  });
  expect(plans.resolveDefaultPlanId()).toBeUndefined();
  expect(plans.resolve('ordinary-default-v1')).toBeUndefined();
  expect(mainBudgetFs09.existsSync(file)).toBe(false);
  expect(fixture.core.restoreStartup).toHaveBeenCalledOnce();
  expect(fixture.globalOwner.registerDocumentParser).not.toHaveBeenCalled();
});
it('budget09 actual Main app-context replacement fences the old supplier before reads or initialization', async () => {
  const { root, file } = mainBudget09();
  await bootstrap();
  const { budget, plans, prepare } = mountedBudget09();
  fixture.state.userData = path.join(root, 'different-app-context');
  expect(() => budget.read()).toThrow('embedding-global-budget-owner-not-current');
  expect(() => plans.resolveDefaultPlanId()).toThrow('embedding-global-budget-owner-not-current');
  expect(() => prepare(() => {})).toThrow('embedding-global-budget-owner-not-current');
  expect(mainBudgetFs09.existsSync(file)).toBe(false);
});
it('budget09 actual Main quit fences the held app-global supplier without initializing from stale commands', async () => {
  const { file } = mainBudget09();
  await bootstrap();
  const { budget, plans, prepare } = mountedBudget09();
  quit();
  expect(() => budget.read()).toThrow('embedding-global-budget-owner-not-current');
  expect(() => plans.resolve('ordinary-default-v1')).toThrow(
    'embedding-global-budget-owner-not-current',
  );
  expect(() => prepare(() => {})).toThrow('embedding-global-budget-owner-not-current');
  expect(mainBudgetFs09.existsSync(file)).toBe(false);
  await vi.waitFor(() => expect(fixture.closeDb).toHaveBeenCalledOnce());
});
