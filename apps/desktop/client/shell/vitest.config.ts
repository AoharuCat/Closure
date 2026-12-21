import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

// Pure in-memory unit suites (58 files; zero direct fs/tmpdir writes, zero
// heavy `@closure/desktop-local-bff`/`@closure/desktop-agent` barrel imports, zero
// better-sqlite3 / sqlite-vec / pi-durable / Electron-pin / unmocked electron /
// child_process / isomorphic-git / heavy native / http server):
// run in per-file isolated `vmThreads` (`isolate: true`, `vmMemoryLimit: '512MiB'`)
// without `./test/setup.ts` (`pnpm run test:fast`, target < 15s).
const UNIT_TESTS = [
  'test/antigravityAcpClient.test.ts',
  'test/atlasArchiveCodec.test.ts',
  'test/atlasSceneCapture.test.ts',
  'test/atlasTemporal.test.ts',
  'test/chapterHeadings.test.ts',
  'test/chatgptAuthDesktop.test.ts',
  'test/chatgptAuthOIDC.test.ts',
  'test/chatgptAuthPiOAuth.test.ts',
  'test/chatgptIpc.test.ts',
  'test/chatgptPlanProtocol.test.ts',
  'test/circuitBreaker.test.ts',
  'test/claudeImageRequestBody.test.ts',
  'test/closureIndexRebuildOutcome.test.ts',
  'test/codexAuthentication.test.ts',
  'test/codexDedicatedLoginDesktop.test.ts',
  'test/craftMd.test.ts',
  'test/decodeText.test.ts',
  'test/deconBudget.test.ts',
  'test/deconP4Questionnaires.test.ts',
  'test/embeddingIndexReconcile.test.ts',
  'test/hardenedWindow.test.ts',
  'test/imageIntentPacing.test.ts',
  'test/ipc/rendererDocumentUrl.test.ts',
  'test/ipc/rerankerResourcesIpc.test.ts',
  'test/mainShutdownCoordinator.test.ts',
  'test/mineruInstallation.test.ts',
  'test/model/explicitLoad.test.ts',
  'test/model/owner/embeddingService.test.ts',
  'test/model/owner/worker.test.ts',
  'test/model/transformersBackend.test.ts',
  'test/narrativeProjection.test.ts',
  'test/observabilityEvents.test.ts',
  'test/orisonFileProtocol.test.ts',
  'test/pathGuard.test.ts',
  'test/piDurable/jsonTransport.test.ts',
  'test/piDurable/nativeEnhancedCoreClassification.test.ts',
  'test/piDurable/piGoogleVendorSeams.test.ts',
  'test/piDurable/workbenchSessionMigration.test.ts',
  'test/piDurable/workbenchTaskView.test.ts',
  'test/preloadEnhancedGenerationRuntime.test.ts',
  'test/preloadWorldChanged.test.ts',
  'test/retrievalQuerySession.test.ts',
  'test/runtime/localResources.test.ts',
  'test/sdkNwmIpc.test.ts',
  'test/sdkNwmQuery.test.ts',
  'test/sdkNwmRetrieval.test.ts',
  'test/searchBoostFusion.test.ts',
  'test/securitySurface.test.ts',
  'test/settingMd.test.ts',
  'test/sourceLifecycleIpc.test.ts',
  'test/sourceUpdateCatalogIpc.test.ts',
  'test/sourceUpdateEnhancedConsumer.test.ts',
  'test/strictSecretCodec.test.ts',
  'test/toolNotifyBackupEvent.test.ts',
  'test/updateIpc.test.ts',
  'test/visualDirectorEngine.test.ts',
  'test/wikiSites.test.ts',
  'test/windowMaterial.test.ts',
];

// Fast VM-compatible lightweight-fs & workspace-barrel suites (46 files; zero SQLite /
// pi-durable / native addons / NTFS symlink contention / cross-realm instanceof Error):
// run in per-file isolated `vmThreads` without `./test/setup.ts` during full `test`.
const VM_FAST_TESTS = [
  'test/agyBridgeConsent.test.ts',
  'test/agyRuntimeReleaseGuard.test.ts',
  'test/atlasPngExport.test.ts',
  'test/atomicWrite.test.ts',
  'test/attachmentMeta.test.ts',
  'test/bootstrap/privateProfileBootstrap.test.ts',
  'test/browserNetwork.test.ts',
  'test/browserResearchIpc.test.ts',
  'test/browserSnapshot.test.ts',
  'test/characterGraphExportIpc.test.ts',
  'test/chatgptProduction.test.ts',
  'test/cliBridgeCommon.test.ts',
  'test/codeMode/packagedResources.test.ts',
  'test/createDirectoryGuard.test.ts',
  'test/docParserAdapters.test.ts',
  'test/genreContractHandlers.test.ts',
  'test/localHistoryIgnore.test.ts',
  'test/loggingRegistryIntegration.test.ts',
  'test/loggingRendererBridge.test.ts',
  'test/manuscriptExportIpc.test.ts',
  'test/model/localEmbeddingArtifactBookends.test.ts',
  'test/model/owner/closedAdmission.test.ts',
  'test/model/owner/componentService.test.ts',
  'test/namespaceMigration.test.ts',
  'test/narrativeTime/sourceBoundAnnotations.contract.test.ts',
  'test/netFetch.test.ts',
  'test/novelAiManagedInpaint.test.ts',
  'test/novelAiManagedPixels.test.ts',
  'test/observabilityLoggerIntegration.test.ts',
  'test/outlineHandlers.test.ts',
  'test/piDurable/nativeConsumedFiles.test.ts',
  'test/renderCapture.test.ts',
  'test/research/ownedWindowsProcess.test.ts',
  'test/sdkNwmApplication.test.ts',
  'test/searchBoostEngines.test.ts',
  'test/searchBoostPageHttp.test.ts',
  'test/searchBoostPageService.test.ts',
  'test/searchBoostTransport.test.ts',
  'test/searchChain.test.ts',
  'test/searchEngines.test.ts',
  'test/storyDecisionHandlers.test.ts',
  'test/studioPreferencesStore.test.ts',
  'test/styleInputHandlers.test.ts',
  'test/watchFactory.test.ts',
  'test/wikiHandlers.test.ts',
];

// Schedule multi-minute / slowest integration suites first (even on cold cache)
// so worker 1 starts the critical path at t=0 while remaining workers drain
// `integration`, `vm-fast`, and `unit` in parallel without tail stragglers.
const CRITICAL_PATH_PRIORITY = [
  '/test/piDurable/nativeOrdinaryLedger.test.ts',
  '/test/piDurable/nativeManualLedger.test.ts',
  '/test/piDurable/nativeManualChapterIntake.test.ts',
  '/test/piDurable/mentionSourceIntegration.test.ts',
  '/test/piDurable/ordinaryChapterLanding.test.ts',
  '/test/piDurable/nativeNormalAuthorReplan.test.ts',
  '/test/piDurable/d3ChainNativeLoop.test.ts',
  '/test/researchArchiveNativeReuse.test.ts',
  '/test/piDurable/groundedBeatOccurrences.test.ts',
  '/test/nativeSettingDocumentAuthorProcess.test.ts',
  '/test/nativeGenericAuthorLifecycleProcess.test.ts',
  '/test/nativeAuthorProfileLifecycleProcess.test.ts',
  '/test/nativeAuthorProfileAutoProcess.test.ts',
  '/test/browserRuntime.test.ts',
  '/test/retrievalScale.test.ts',
  '/test/worldStateScale.test.ts',
];

class CriticalPathSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const priorityRank = (spec: TestSpecification): number => {
      const normalized = spec.moduleId.replace(/\\/g, '/');
      const idx = CRITICAL_PATH_PRIORITY.findIndex((suffix) => normalized.endsWith(suffix));
      return idx === -1 ? CRITICAL_PATH_PRIORITY.length : idx;
    };
    return [...sorted].sort((a, b) => priorityRank(a) - priorityRank(b));
  }
}

// agent 包 vitest.config 先例（C3.2 超时漂移教训）补齐到 shell：该包测试以重量级集成
// 形态为主（isomorphic-git 快照 / watcher debounce / temp 目录 db / 400 章压测族），
// 正常耗时 2-4s（gitCreateNodeDeletion 单测本机 3.5s、负载下 5.7s），CI 慢机 + 并行
// worker CPU 争用下越过 vitest 默认 5s testTimeout —— 公仓首推 CI 三平台全红即此
// （08-28 release prep 实录）。统一放宽到 30s；断言失败不受影响。
//
// 池划分（100% 保持文件级隔离 `isolate: true`）：
// - `integration`（兜底通配）：含 Electron-pin、better-sqlite3 / sqlite-vec / pi-durable、
//   isomorphic-git、child_process、重型原生库、NTFS symlink 套件、跨 realm Error 套件、
//   真实 HTTP 服务及所有未来新增测试文件；走 `threads` 池（08-29 R3 保留）+ `./test/setup.ts`
//   （单次 ABI 探针 + 按需懒 GC）。
// - `vm-fast`：46 份实测 <1.5s 且 100% 兼容 vmThreads 的轻 fs 套件，走 `vmThreads` (`512MiB`) 免 setup。
// - `unit`：58 份纯内存无直写 fs 与安全表面快单测（`pnpm run test:fast`），走 `vmThreads` (`512MiB`) 免 setup。
const HEAVY_TESTS = [
  'test/retrievalScale.test.ts',
  'test/worldStateScale.test.ts',
  'test/nativeAuthorProfileLifecycleProcess.test.ts',
  'test/nativeAuthorProfileAutoProcess.test.ts',
  'test/nativeGenericAuthorLifecycleProcess.test.ts',
  'test/nativeSettingDocumentAuthorProcess.test.ts',
  'test/piDurable/freshProcess.test.ts',
  'test/piDurable/freshProcessChild.test.ts',
  'test/piDurable/nativeChapterBudget.test.ts',
  'test/browserRuntime.test.ts',
  'test/piDurable/nativeManualChapterIntake.test.ts',
  'test/piDurable/mentionSourceIntegration.test.ts',
  'test/researchArchiveNativeReuse.test.ts',
  'test/piDurable/nativeManualLedger.test.ts',
  'test/piDurable/groundedBeatOccurrences.test.ts',
];

const isHeavyLane = process.env.CLOSURE_TEST_LANE === 'heavy';
const normalizedCliArgs = process.argv.slice(2).map((arg) => arg.replace(/\\/g, '/'));
const explicitHeavyTargets = new Set(
  HEAVY_TESTS.filter((file) =>
    normalizedCliArgs.some(
      (arg) => !arg.startsWith('-') && (arg === file || arg.endsWith(`/${file}`)),
    ),
  ),
);
const defaultHeavyExclude = isHeavyLane
  ? []
  : HEAVY_TESTS.filter((file) => !explicitHeavyTargets.has(file));

const parsedEnvMaxWorkers = Number.parseInt(process.env.VITEST_MAX_WORKERS ?? '', 10);
// Cap default worker concurrency on CI across all OSes (avoid 7 GiB RAM swap on macOS)
// and on Windows dev hosts to prevent V8 Commit Charge OOM (overridable via VITEST_MAX_WORKERS or CLI --maxWorkers).
const defaultMaxWorkers = isHeavyLane
  ? 1
  : Number.isFinite(parsedEnvMaxWorkers) && parsedEnvMaxWorkers > 0
    ? parsedEnvMaxWorkers
    : process.env.CI
      ? 2
      : process.platform === 'win32'
        ? 4
        : undefined;

export default defineConfig({
  test: {
    ...(defaultMaxWorkers !== undefined ? { maxWorkers: defaultMaxWorkers } : {}),
    testTimeout: isHeavyLane ? 300_000 : process.env.CI ? 60_000 : 30_000,
    hookTimeout: isHeavyLane ? 120_000 : process.env.CI ? 60_000 : 30_000,
    // 2026-10-20 vitest 5 迁移：vitest 5 把 clearMocks 默认值从 false 翻成 true——
    // 收集（collection）与执行（run）两轮求值间会清空 vi.hoisted mock 的 calls，
    // 「模块顶层 registerXxxIpc(...) 经 vi.mock('electron') 的 ipcMain.handle 落账、
    // 用例内 find 断言注册」的既有形态（agentDeleteSessionGuard / projectRunGate /
    // researchCliTelemetryGate 等一族）整族假红（注册被清，find 恒空）。
    // 本仓测试按 vitest 4 语义写（beforeEach 自管 mockReset），显式还原默认。
    clearMocks: false,
    sequence: {
      sequencer: CriticalPathSequencer,
    },
    projects: isHeavyLane
      ? [
          {
            extends: true,
            test: {
              name: 'heavy',
              environment: 'node',
              pool: 'threads',
              setupFiles: ['./test/setup.ts'],
              include: HEAVY_TESTS,
            },
          },
        ]
      : [
          {
            extends: true,
            test: {
              name: 'integration',
              environment: 'node',
              pool: 'threads',
              // 08-29 vitest 4 迁移专项 S1：每测试文件收尾按需显式关 main/db 单例句柄 + 懒 GC（详 test/setup.ts）。
              setupFiles: ['./test/setup.ts'],
              sequence: { groupOrder: 0 },
              include: ['test/**/*.test.ts'],
              exclude: [...UNIT_TESTS, ...VM_FAST_TESTS, ...defaultHeavyExclude],
            },
          },
          {
            extends: true,
            test: {
              name: 'vm-fast',
              environment: 'node',
              pool: 'vmThreads',
              vmMemoryLimit: '512MiB',
              setupFiles: [],
              sequence: { groupOrder: 1 },
              include: VM_FAST_TESTS,
            },
          },
          {
            extends: true,
            test: {
              name: 'unit',
              environment: 'node',
              pool: 'vmThreads',
              vmMemoryLimit: '512MiB',
              setupFiles: [],
              sequence: { groupOrder: 2 },
              include: UNIT_TESTS,
            },
          },
        ],
  },
});
