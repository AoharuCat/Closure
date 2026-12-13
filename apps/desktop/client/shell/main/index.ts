// MR-3 D5（root Decision 2 + no-final recovery 增量）：normal bootstrap 私有档隔离缝。
// **本 import 必须保持全文件第一**——ESM 模块体执行顺序 = import 声明序（bundle 成
// CJS 后 require 同序），privateProfile 模块体（加载即同步执行 bootstrap）先于本文件
// 一切其他 import 的模块级代码运行：任何 imported writer/child/credential/network
// 的路径解析与副作用都发生在私有档重定向之后。未设 ORISON_PRIVATE_PROFILE（一切正常
// 安装/开发运行）→ 模块体 {active:false} 零效应早退，正常缺省字节级保持；已设 →
// app.setPath + 进程 env 重定向 + 私有档内同步 prewrite admission 日志（详情见
// bootstrap/privateProfile.ts 模块头）。
import { privateProfileBootstrapResult as privateProfileBootstrap } from './bootstrap/privateProfile';
import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { stopVectorIntegrationAdmission, closeVectorIntegration } from './db/vectorIntegration';
import * as vectorIntegrationMod from './db/vectorIntegration';
import {
  ordinaryAppInstanceAcquired,
  ordinaryGlobalMaterialStartup,
} from './bootstrap/ordinaryGlobalMaterialStartup';
import {
  openAndBindGlobalMaterialOwner,
  openAndBindGlobalMaterialOwnerForAuthor,
  initializeAndBindGlobalMaterialLibrary,
} from './bootstrap/globalMaterialFirstRelease';
import { fetchStudioResource } from './studioProtocol';
import { createHardenedBrowserWindow, resolveMainRendererEntry } from './security/hardenedWindow';
import { setGuardedIpcSandboxEnforcer } from './security/guardedIpc';
import { registerImageStudioIpc } from './ipc/imageStudioIpc';
import { registerVisualDirectorIpc } from './ipc/visualDirectorIpc';
import { registerCreditsIpc } from './ipc/creditsIpc';
import { scrubLegacyStudioPreferencesOnStartup } from './imageStudio/studioPreferencesStore';
import {
  createControlledVisualPipelineExecutor,
  createNovelAiAnlasBalanceReader,
  disposeSharedVisualPipelineService,
} from './imageStudio/visualPipelineService';
import {
  attachWindowCloseGuard,
  createMainShutdownCoordinator,
} from './lifecycle/mainShutdownCoordinator';
import { applyApplicationMenu, setApplicationMenuCallbacks } from './appMenu';
import { createMacosLifecycleController } from './platform/macosLifecycle';
import { createTrayManager } from './platform/trayManager';
import {
  applyMemorySlimmingChromiumSwitches,
  startMainMemoryTrimMaintenance,
  stopMainMemoryTrimMaintenance,
} from './runtime/memorySlimming';
import {
  attachBeforeInputShortcutGuard,
  attachMacosFullScreenSync,
  createAppMenuCallbacks,
  resolveMacosWindowChromeOptions,
} from './platform/macosWindow';
import { hydrateMacosProcessPathSync } from './platform/macosShellPath';
import { setDefaultDialogMainWindowGetter } from './platform/macosDialog';
import { attachNativeContextMenu } from './platform/macosContextMenu';
import { createMacosExternalOpenController } from './platform/macosExternalOpen';
import { attachPowerMonitorBridge } from './platform/macosDesktopIntegration';
import { activeChildGroups } from './platform/activeChildGroups';
import { app, BrowserWindow, dialog, ipcMain, protocol } from 'electron';
import path from 'node:path';
import {
  applyLinuxStartupWmClass,
  attachMaximizedStateBroadcast,
  installPosixSignalHandlers,
  POSIX_SIGNAL_NUMBERS,
  resolveAppIcon,
  resolveSafeDocumentsDir,
} from './bootstrap/linuxWindowAndSignals';
import { ensureLinuxShellEnvHydrated } from './bootstrap/linuxShellEnv.js';
export {
  installPosixSignalHandlers,
  POSIX_SIGNAL_NUMBERS,
  resolveAppIcon,
  resolveSafeDocumentsDir,
};
import { registerScenePlanIpc } from './ipc/scenePlanIpc';
import { registerCharacterGraphIpc } from './characterGraph/registration';
import {
  registerAtlasEcosystemIpc,
  registerAtlasSyncConflictInboxIpc,
  registerAtlasWorkspaceIpc,
} from './atlas/registration';
import { registerPromiseWorkspaceIpc } from './ipc/promiseWorkspaceIpc';
import { registerCharacterGraphExportIpc } from './ipc/characterGraphExportIpc';
import { existsSync, statSync } from 'node:fs';
import {
  disposeAllSessionTranscriptSinks,
  setBundledSkillsRoots,
  setPromptsBaseDir,
} from '@closure/desktop-agent';
import * as desktopAgentHostSeams from '@closure/desktop-agent';
import {
  INTERFACE_SCALE_DEFAULT,
  clampUsageRetentionDays,
  type ModelConfig,
} from '@closure/shared-contracts';
import { getLogger, getLogsDirPath, installGlobalErrorHandlers, closeDesktopLogs } from './logger';
import { startObservability, stopObservability } from './observability/runtime';
import { writeStartupSummary } from './observability/startup';
import {
  registerProjectIpc,
  getSenderWatchedProjectAssociation,
  getSenderWatchedProjectRegistrationIdentity,
} from './ipc/projectIpc';
import {
  cancelAllProjectOpenSessions,
  isAnyProjectHydratingCriticalStage,
} from './ipc/projectOpenCoordinator';
import * as showcaseSandboxIpc from './ipc/showcaseSandboxIpc';
import * as projectRepository from './db/projectRepository';
import { registerManuscriptExportIpc } from './ipc/manuscriptExportIpc';
import { registerSourceLifecycleIpc } from './ipc/sourceLifecycleIpc';
import { registerSourceUpdatesIpc } from './ipc/sourceUpdatesIpc';
import { registerFocusedStateRepairIpc } from './ipc/focusedStateRepairIpc';
import { registerChapterSwipesIpc } from './ipc/chapterSwipesIpc';
import { initProjectsRoot } from './ipc/pathGuard';
import { loadWindowState, trackWindowState } from './windowState';
import {
  applyNativeThemeSource,
  rememberAppliedMaterial,
  resolveInitialWindowMaterial,
} from './windowMaterialRuntime';
import { registerWindowIpc } from './ipc/windowIpc';
import {
  registerConfigIpc,
  readUserPreferencesFromDisk,
  readModelConfigFromDisk,
  setUserPreferencesChangedListener,
  updateModelConfigFromMain,
  updateUserPreferencesFromMain,
  getModelDir,
} from './ipc/configIpc';
import { initAppProxyManager, shutdownAppProxy } from './net/appProxyManager';
import { createProductionEmbeddingSettings } from './model/embeddingSettingsProduction';
import {
  reclaimStaleLocalLlamaLease,
  resolveLocalLlamaLeasePath,
  sweepLocalLlamaDebris,
} from './model/localLlama/runtimeLease';
import {
  createH2oResourceService,
  type H2oResourceService,
} from './model/localLlama/h2oResourceService';
import { registerLocalLlamaResourcesIpc } from './ipc/localLlamaResourcesIpc';
import { setOptionalDecisionLocalRuntimeResolver } from './model/optionalDecisionRunner';
import { createProductionSdkNwmApplication } from './graphRag/applicationProduction';
import { registerSdkNwmIpc } from './ipc/sdkNwmIpc';
import { createGlobalMaterialRunBudget } from './model/globalMaterialRunBudget';
import type { EmbeddingGlobalIndexCapture } from './model/embeddingSettings';
import { createMainMineruInstallation } from './bootstrap/mineruInstallation';
import {
  getDocumentParseIndexResources,
  sealDocumentParseIntake,
  withDocumentParseNativeOwnerOpening,
  type DocumentParseIndexWrite,
  type DocumentParseLifecycleFence,
} from './research/documentParseService';
import { registerEmbeddingSettingsIpc } from './ipc/embeddingSettingsIpc';
import { createProductionRerankerResources } from './model/rerankerResourcesProduction';
import { registerRerankerResourcesIpc } from './ipc/rerankerResourcesIpc';
import { setLocalRerankResolver } from './db/closureRerank';
import { createRerankAssignmentResolver } from './ipc/rerankAssignmentResolver';
import { registerFieldSyncIpc } from './ipc/fieldSyncIpc';
import { notifyUI } from './ipc/toolNotify';
import { subscribeProjectSaved } from './sync';
import { registerModelProviderIpc } from './ipc/modelProviderIpc';
import { registerChatGPTIpc } from './ipc/chatgptIpc';
import { createProductionChatGPTAuth } from './auth/chatgpt/production';
import { ChatGPTFault } from './auth/chatgpt/errors';
import {
  createProductionOpenRouterService,
  type OpenRouterService,
} from './auth/openrouter/service';
import { createAuthProxyAwareFetch } from './auth/authProxyFetch';
import { registerOpenRouterIpc } from './ipc/openrouterIpc';
import { disposeAgyBridgeRuntime, setProtocolFetch } from '@closure/model-protocols';
import { systemFetch } from './net/systemFetch';
import { registerModelGatewayIpc } from './ipc/modelGatewayIpc';
// 子4 agy MCP 工具桥（09-12-agy-mcp-tool-bridge W4）：桥内核装配（假宿四件套 + 管道注册
// 表注入 model-protocols bridgeTurn）+ 同意/状态三通道 + 退出关停。
import {
  getProductionAgyBridgeRegistry,
  installShellAgyBridgeCore,
  setProductionAgyBridgeRuntime,
} from './ipc/agyBridge';
import { registerAgyBridgeIpc, wasAgyBridgeUsed } from './ipc/agyBridgeIpc';
import {
  migrateLegacyGlobalTextAgentProduction,
  registerAgyTextAgentIpc,
} from './ipc/agyTextAgentIpc';
import { installUsageMeteringProduction, registerUsageIpc } from './ipc/usageIpc';
import { registerEnhancedGenerationRuntimeIpc } from './ipc/enhancedGenerationRuntimeIpc';
import { registerTavernCompatIpc, shutdownTavernCompatRuntime } from './ipc/tavernCompatIpc';
import {
  createDefaultTavernDecisionRunner,
  createDefaultTavernNovelizeTextRunner,
} from './runtime/tavernCompat/store';
import { installToolGatewayShellCore } from './ipc/toolGatewayInstall';
import {
  closeDurableGatewayOnQuit,
  installDurableGatewayShellCore,
  runDurableStartupRecovery,
  stopDurableRuntimeAdmission,
} from './ipc/durableGatewayInstall';
import {
  closeAllDialogueHosts,
  sealNativeDialogueForRestore,
  readProjectDocumentParseIndex,
  setNativeLocalDecisionRuntimeResolver,
  routeNativeDocSummaryForProject,
} from './runtime/piDurable/dialogueHostRegistry';
import { disposeAntigravityAcpHostPool } from './runtime/cliBridge/antigravityAcpHostPool';
import { configureCodeModeResources } from './runtime/codeMode/resources';
import { pruneExpiredLedger } from './db/llmUsageLedgerRepository';
import { registerTaskIpc } from './ipc/taskIpc';
import { registerAssetIpc } from './ipc/assetIpc';
import { registerLogIpc } from './ipc/logIpc';
import { registerUpdateIpc, checkForUpdateOnStartup } from './ipc/updateIpc';
import {
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from './ipc/gitIpc';
import {
  createGitBranchSwitchCoordinator,
  createGitRestoreCoordinator,
  type ExecuteGitBranchSwitch,
  type ExecuteGitRestore,
} from './ipc/gitRestoreCoordinator';
import { registerSafeDeleteIpc } from './ipc/safeDeleteCoordinator';
import { registerCardSchemaIpc } from './ipc/toolHandlers/cardSchemaAndGraphHandlers';
import { reconcileProjectSources } from './fs/sourceObserver';
import {
  sealProjectWatchersForRestore,
  sealProjectTranscriptsForRestore,
} from './runtime/restoreResourceHolds';
import { sealMaterialResourcesForRestore } from './db/materialIndexer';
import { captureAuthorizedNativeProject } from './ipc/nativeProjectAuthority';
// C4.2 W1（自动备份）：BackupScheduler 接线——saveProject 汇聚点 + chapter/file 写盘
// 内部事件并面 + 项目关闭/app 退出兜底 flush（机制详述见 backupScheduler.ts 文件头）。
import {
  AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS,
  flushAllForQuitWithBudget,
  hasBackupSchedulerPendingWork,
  wireBackupScheduler,
  sealBackupSchedulerForRestore,
} from './ipc/backupScheduler';
import {
  getAgentRuntime,
  isProjectLeaderRunActive,
  registerAgentIpc,
  sealAgentRunsForRestore,
} from './ipc/agentIpc';
import { registerWorkbenchIpc } from './ipc/workbenchIpc';
import { registerMcpEntryIpc } from './ipc/mcpEntryIpc';
import { registerBrowserResearchIpc } from './ipc/browserResearchIpc';
import { browserResearchHost } from './research/browserHost';
import { stopManagedResearchEngine } from './research/managedResearchEngine';
import { registerResearchAuthorIpc } from './ipc/researchAuthorIpc';
import { registerDeepInquiryIpc } from './ipc/deepInquiryIpc';
import { hasActiveDeepWork } from './runtime/deepInquiry/multiOpenConcurrency';
import { reconcileAllStaleDeepInquiryWorkOnStartup } from './runtime/deepInquiry/resumabilityBridge';
import { closeAllDeepInquiryStores } from './runtime/deepInquiry/sqliteStore';
import { registerClosureCraftIpc } from './ipc/closureCraftIpc';
import { registerCraftKbAndPresetHubIpc } from './ipc/craftKbAndPresetHubIpc';
import { registerCocreationKernelIpc } from './ipc/cocreationKernelIpc';
import { registerClosureIndexIpc } from './ipc/closureIndexIpc';
import { registerClosureChainIpc } from './ipc/closureChainIpc';
import { registerAuthorProfileIpc } from './ipc/authorProfileIpc';
import { registerResearchConfigIpc } from './ipc/researchConfigIpc';
import { registerLintIpc } from './ipc/lintIpc';
import { registerWorldIpc } from './ipc/worldIpc';
import { registerWorldSimV2Ipc } from './ipc/worldSimV2Ipc';
import { registerInboxAttachmentIpc } from './ipc/toolHandlers/parseDocumentHandlers';
import { registerMaterialIpc } from './ipc/materialIpc';
import {
  bindGlobalMaterialOwner,
  sealGlobalMaterialResourcesForMaintenance,
  captureGlobalMaterialOwnerReadWitness,
  readGlobalDocumentParseIndex,
} from './db/materialIndexer';
import type { DocumentParseIndexRead } from './db/documentParseIndexConsumer';
import {
  closeAllGlobalMaterialOwners,
  type GlobalMaterialOwnerRuntime,
} from './runtime/piDurable/globalMaterialOwner';
import * as globalMaterialNative from './runtime/piDurable/globalMaterialOwner';
import * as globalMaterialLegacyReaders from './bootstrap/globalMaterialLegacyState';
// Story 10.1 Wave C：材料 LLM 兜底生产装配（extraction 任务档 → resolveModel → generateText，
// materialIngest.ts JSDoc 指定链）+ 全局材料车道启动扫描/watcher（~/.orison/materials/）。
import { installMaterialLLMCoreProduction } from './ipc/toolHandlers/materialLLMCore';
// E10.2b（task 09-05）W3：蒸馏管线 LLM 缝生产装配（slot 路由 extraction/review-judge 档，
// craftDistillPipeline.ts JSDoc 指定链）+ 手艺蒸馏两通道（craft:distill-run/status）。
import { installCraftDistillLlmCoreProduction } from './ipc/toolHandlers/craftDistillLlmCore';
// E10.3a（task 09-05）W2：拆解管线 LLM 缝生产装配（slot 路由 extraction/review-judge/
// writer-draft 档——deconLlmCore.ts JSDoc 指定链，materialLLMCore 同型先装后用）。
import { installDeconLlmCoreProduction } from './decon/deconLlmCore';
// MR-3 D5：docSummary native 路由（db 层防环 setter 缝 + 生产 router 装配）。
import { setDocSummaryNativeRouter } from './db/docSummaryNativeRoute';
// E10.3a（task 09-05，CR-1）：拆解 job 启动对账（kill/崩溃残留 running → paused 可续跑）。
import { reconcileStaleDeconJobsOnStartup } from './decon/deconJob';
// dogfood R4 F5：蒸馏台账启动对账（进程重启后非终态行必为中断残留 → failed + 中断 note）。
import { closeStaleRunningDistills } from './db/closureCraftDistillRepository';
import { registerCraftIpc } from './ipc/craftIpc';
// E10.3a（task 09-05）W6：拆解管线七通道（decon:create/start/pause/cancel/delete/get/list +
// decon:progress 广播埋点在 deconIpc 编排层）。
import { registerDeconIpc } from './ipc/deconIpc';
import { backfillGlobalMaterials } from './db/materialIndexer';
import {
  startGlobalMaterialWatcher,
  stopGlobalMaterialWatcher,
  stopProjectMaterialWatcher,
} from './db/materialWatcher';
import { fetchClosureFile } from './orisonFileProtocol';
import { getDb } from './db';
import * as dbMod from './db';
import { reconcileEmbeddingIndexOnStartup } from './db/embeddingIndexReconcile';
import { scheduleAutoBackfillIfPendingOnProviderReady } from './db/embeddingAutoBackfill';
import { startCraftKbWatcher, stopCraftKbWatcher } from './db/craftKbWatcher';
import { stopAssetCardsWatcher } from './db/assetCardsWatcher';
import { stopSettingMdWatcher } from './db/settingMdWatcher';
import { stopChapterChunkWatcher } from './db/chapterChunkWatcher';
import * as projectWatcherMod from './fs/projectWatcher';

/* ── CSP ── */

/**
 * dev 口径单源（BMad CR 组4：isDev/isPackaged 双轨并存收敛）：一切「dev 才…」的
 * 判定一律用 `!app.isPackaged`。与 ELECTRON_RENDERER_URL 的关系——后者只在 vite dev
 * 启动器下被注入、指向 renderer dev server，它是 **loadURL 的数据来源**，不是 dev/
 * 打包判据：打包产物即使被注入该 env 也按打包态处理（CSP 不放开 unsafe-eval、
 * localhost 不进导航白名单），而 dev 实例直接加载 file:// 时仍是 dev（CDP 调试口照开）。
 * 下文 renderer 加载分支仍读该 env——那是取 URL 值，不是判态。
 */
const isDev = !app.isPackaged;

/**
 * CI 启动冒烟通道（W5 R8 / design D4）：ORISON_SMOKE=1 时走**正常全量 init 路径**
 * （db 打开、协议注册、IPC 注册、主窗口创建、ready-to-show）——冒烟的价值在真实启动
 * 路径，不走捷径分支。ready-to-show 后打 `ORISON_SMOKE_READY` marker → `app.exit(0)`。
 * 差异仅一处无人值守适配：注册库初始化失败的原生弹窗改 console.error（CI 无人可点，
 * 弹窗 = 挂死——#101② 先例的 CI 形态），退出码语义不变（exit(1)）。无网络依赖
 * （更新器本就 not-configured，且冒烟在 ready-to-show 即退、走不到 did-finish-load）。
 */
const smokeMode = readNamespaceEnvironment('SMOKE') === '1';
const backgroundWindow =
  Boolean(readNamespaceEnvironment('PRIVATE_PROFILE')) &&
  readNamespaceEnvironment('BACKGROUND_WINDOW') === '1';
const SMOKE_READY_MARKER = 'CLOSURE_SMOKE_READY';

/**
 * 桥会话池退出等待窗口 = 池内 belt 硬杀时限（GRACEFUL_EXIT_KILL_MS = 5s）+ 1s 余量；
 * 到点 app.exit(0) 强退兜底。
 */
const AGY_BRIDGE_QUIT_GRACE_MS = 6_000;

/**
 * dev-only CDP 调试口：e2e/dogfood 的附着式自检约定——Claude 经
 * playwright connectOverCDP 附着「用户正在看的这个 dev 实例」实时截图/驱动
 * 找 bug（工具侧 = apps/desktop/e2e/src/attach.ts）。打包产物不开
 * （isPackaged 守卫，见上方 isDev 单源）。ORISON_CDP_PORT 数值校验：仅接受十进制
 * 数字串且落在 1–65535；非法值 warn + 回落默认 9222（附着面失联必须可诊断，不静默）。
 * '0' 仍是显式关闭语义（合法通道）。
 */
declare const __CLOSURE_ENABLE_PACKAGED_TEST_CDP__: boolean | undefined;
const PACKAGED_TEST_CDP_BUILD =
  typeof __CLOSURE_ENABLE_PACKAGED_TEST_CDP__ === 'boolean' &&
  __CLOSURE_ENABLE_PACKAGED_TEST_CDP__ === true;
const rawCdpPort = readNamespaceEnvironment('CDP_PORT');
const allowPackagedTestCdp =
  PACKAGED_TEST_CDP_BUILD && backgroundWindow && Boolean(rawCdpPort) && rawCdpPort !== '0';
if (!app.isPackaged || allowPackagedTestCdp) {
  const CDP_PORT_DEFAULT = '9222';
  const rawPort = rawCdpPort;
  let cdpPort = CDP_PORT_DEFAULT;
  if (rawPort === undefined || rawPort === '') {
    // 未设 = 默认口（旧行为保持）。
  } else if (rawPort === '0') {
    cdpPort = ''; // 显式关闭
  } else if (/^\d+$/.test(rawPort)) {
    const portNum = Number(rawPort);
    if (portNum >= 1 && portNum <= 65535) {
      cdpPort = String(portNum); // 规范化前导零等写法
    } else {
      getLogger().warn(
        { value: rawPort },
        `ORISON_CDP_PORT out of range (1-65535) — falling back to ${CDP_PORT_DEFAULT}`,
      );
    }
  } else {
    getLogger().warn(
      { value: rawPort },
      `ORISON_CDP_PORT must be a decimal number (1-65535, or "0" to disable) — falling back to ${CDP_PORT_DEFAULT}`,
    );
  }
  if (cdpPort !== '') {
    app.commandLine.appendSwitch('remote-debugging-port', cdpPort);
  }
}

applyLinuxStartupWmClass();
if (app?.commandLine) applyMemorySlimmingChromiumSwitches(app.commandLine);

function resolveRendererHtmlPath(): string {
  return path.join(__dirname, '../renderer/index.html');
}

function resolveTrustedRendererDocumentUrl(): string {
  return resolveMainRendererEntry({
    isDev,
    rendererHtmlPath: resolveRendererHtmlPath(),
    devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    logger: getLogger(),
  }).entryUrl;
}

// Single live window; IPC handlers resolve it lazily via getMainWindow() so handlers register once.
let mainWindow: BrowserWindow | null = null;
const getMainWindow = (): BrowserWindow | null => mainWindow;
const macosLifecycle = createMacosLifecycleController();
const trayManager = createTrayManager({
  smokeMode,
  backgroundWindow,
  getMainWindow,
  createWindow,
  focusApp: () => {
    if (typeof app.focus === 'function') app.focus();
  },
  isShutdownStarted: () => shutdownCoordinator.isQuitStarted(),
  isMacosQuitting: () => macosLifecycle.isQuitting(),
  hasMainProcessActiveWork: () => hasActiveDeepWork(),
  onExplicitQuitRequested: () => macosLifecycle.markBeforeQuit(),
  onCloseCancelled: () => macosLifecycle.cancelQuitIntent(),
  requestAppQuit: () => app.quit(),
  readPreferences: readUserPreferencesFromDisk,
  persistCloseBehavior: (closeBehavior) => {
    updateUserPreferencesFromMain({ closeBehavior });
  },
  logger: {
    warn: (objOrMsg, msg) => {
      const log = getLogger();
      if (msg !== undefined) log.warn(objOrMsg as Record<string, unknown>, msg);
      else log.warn(objOrMsg as string);
    },
  },
});
const macosExternalOpen = createMacosExternalOpenController();
const detachExternalOpenAppListeners = macosExternalOpen.registerAppListeners(app);
setDefaultDialogMainWindowGetter(getMainWindow);
let detachPowerMonitorBridge: (() => void) | undefined;

let ipcRegistered = false;
let mainGlobalMaterialOwner: GlobalMaterialOwnerRuntime | undefined;
let embeddingSettings: ReturnType<typeof createProductionEmbeddingSettings> | undefined;
let localLlamaStartup: Promise<void> | undefined;
const localLlamaStartupAbort = new AbortController();
let sdkNwmApplication: ReturnType<typeof createProductionSdkNwmApplication> | undefined;
let sdkNwmEmbeddingOff: (() => void) | undefined;
let sdkNwmIpcOff: (() => void) | undefined;
let mineruInstallation: ReturnType<typeof createMainMineruInstallation> | undefined;
let mineruStartup: Promise<void> | undefined;
const mineruStartupAbort = new AbortController();
const coldStartSweepAbort = new AbortController();
let mineruRestore: Promise<unknown> | undefined;
let mineruMaintenanceFailure: unknown;
let parserLifecycleFence: DocumentParseLifecycleFence | undefined;
let rerankerResources: ReturnType<typeof createProductionRerankerResources> | undefined;
let rerankerResourcesIpcOff: (() => void) | undefined;
let h2oResourceService: H2oResourceService | undefined;
let localLlamaResourcesIpcOff: (() => void) | undefined;
let chatGPTAuth: ReturnType<typeof createProductionChatGPTAuth> | undefined;
let openRouterService: OpenRouterService | undefined;
let openRouterIpcOff: (() => void) | undefined;
let atlasSyncConflictInboxIpcOff: (() => void) | undefined;
let atlasEcosystemIpcOff: (() => void) | undefined;
let worldSimV2IpcOff: (() => void) | undefined;
let visualDirectorIpcOff: (() => void) | undefined;
let craftKbAndPresetHubIpcOff: (() => void) | undefined,
  cocreationKernelIpcOff: (() => void) | undefined;

/** Retain only the actual admitted owner already bound by the existing startup/action path. */
function bindMainGlobalMaterialOwner(owner: GlobalMaterialOwnerRuntime): void {
  bindGlobalMaterialOwner(owner);
  mainGlobalMaterialOwner = owner;
}

/** Called only by the command handler after its actual sender check. */
function captureEmbeddingGlobalIndex(
  event: import('electron').IpcMainInvokeEvent,
): EmbeddingGlobalIndexCapture | undefined {
  const owner = mainGlobalMaterialOwner;
  if (!owner) return undefined;
  const capture = owner.captureAuthorizationForMainFrame(event);
  const assertCurrent = () => {
    if (physicalQuitStarted || mainGlobalMaterialOwner !== owner)
      throw new Error('mineru-main-owner-not-current');
    capture.assertCurrent();
  };
  assertCurrent();
  return { owner, capture, assertCurrent };
}

function activateGlobalDocumentParser(
  event: import('electron').IpcMainInvokeEvent,
): Promise<() => void> {
  return withDocumentParseNativeOwnerOpening(async () => {
    const owner = mainGlobalMaterialOwner;
    if (!owner) throw new Error('global-material-owner-unavailable');
    const capture = owner.captureAuthorizationForMainFrame(event);
    const witness = captureGlobalMaterialOwnerReadWitness(owner.binding);
    const assertCurrent = () => {
      if (physicalQuitStarted || mainGlobalMaterialOwner !== owner)
        throw new Error('mineru-main-owner-not-current');
      capture.assertCurrent();
      witness.assertCurrent();
    };
    assertCurrent();
    await owner.registerDocumentParser();
    assertCurrent();
    return assertCurrent;
  });
}

const readMainDocumentParseIndex: DocumentParseIndexRead = (locator) => {
  if (locator.namespace.kind === 'project') return readProjectDocumentParseIndex(locator);
  return readGlobalDocumentParseIndex(locator);
};

/** Use only the already registered factory pair; admission remains with its owner. */
const indexMainDocumentParseArtifact: DocumentParseIndexWrite = async (job, artifact) => {
  if (physicalQuitStarted) throw new Error('mineru-main-owner-not-current');
  const resources = getDocumentParseIndexResources(job.original.namespace);
  await resources.indexDocumentParseArtifact(job, artifact);
};

/** Observation only: supplied inputs become a capability only after installation. */
export function getMainMineruRuntime() {
  return mineruInstallation?.current;
}

async function installMainMineruRuntime(): Promise<void> {
  const core = embeddingSettings,
    installation = mineruInstallation;
  if (!core || !installation || physicalQuitStarted) return;
  const signal = mineruStartupAbort.signal;
  const assertMainCurrent = () => {
    signal.throwIfAborted();
    if (embeddingSettings !== core || mineruInstallation !== installation || physicalQuitStarted) {
      throw new Error('mineru-main-owner-not-current');
    }
  };
  const { supplyProductionMineruRuntimeResources } = await import(
    './model/mineruRuntimeProduction'
  );
  assertMainCurrent();
  const supplied = await supplyProductionMineruRuntimeResources(signal);
  assertMainCurrent();
  if (!supplied.supplied) {
    getLogger().warn(
      { reason: supplied.reason, err: supplied.cause },
      'MinerU resources not supplied',
    );
    return;
  }
  const { withDocumentParseLocalQuiescence } = await import('./research/documentParseService');
  await installation.install(
    { ...supplied.options, quiesceForIndex: withDocumentParseLocalQuiescence },
    () => {
      assertMainCurrent();
      supplied.assertCurrent();
    },
  );
}

function currentParserLifecycleFence(): DocumentParseLifecycleFence | undefined {
  return parserLifecycleFence;
}

/** A stop failure does not release entered native work from the real drain. */
async function drainMainDocumentParseIntake(): Promise<void> {
  const fence = sealDocumentParseIntake();
  parserLifecycleFence = fence;
  const failures: unknown[] = [];
  try {
    fence.stopWaiting();
  } catch (error) {
    failures.push(error);
  }
  try {
    await fence.drain();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) throw new AggregateError(failures, 'mineru-main-native-drain-incomplete');
}

/** Parser retirement precedes the existing coordinator's native/store close. */
function withMainMineruRestore(restore: ExecuteGitRestore): ExecuteGitRestore {
  return (request, capture, actions) => {
    capture.assertCurrent();
    if (physicalQuitStarted || mineruRestore || parserLifecycleFence || mineruMaintenanceFailure)
      throw new Error('mineru-main-maintenance-held');
    const installation = mineruInstallation,
      core = embeddingSettings;
    const assertMainCurrent = () => {
      if (
        physicalQuitStarted ||
        installation !== mineruInstallation ||
        core !== embeddingSettings
      ) {
        throw new Error('mineru-main-owner-not-current');
      }
    };
    const assertCurrent = () => {
      capture.assertCurrent();
      assertMainCurrent();
    };
    const flight = (async (): Promise<Awaited<ReturnType<ExecuteGitRestore>>> => {
      const failures: unknown[] = [];
      try {
        installation?.seal();
      } catch (error) {
        failures.push(error);
      }
      const nativeDrain = drainMainDocumentParseIntake();
      void nativeDrain.catch(() => {});
      if (mineruStartup) await mineruStartup;
      // retire retains both native and physical failures and always attempts close.
      try {
        if (installation) await installation.retire(nativeDrain);
        else await nativeDrain;
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) {
        mineruMaintenanceFailure = new AggregateError(
          failures,
          'mineru-main-retirement-incomplete',
        );
        throw mineruMaintenanceFailure;
      }
      try {
        assertCurrent();
      } catch (requestError) {
        // No restore ran: request authority may expire while Main and its real
        // native owners remain current. Recover only under those owner guards.
        try {
          assertMainCurrent();
          const fence = currentParserLifecycleFence();
          if (!fence)
            throw new Error('mineru-native-intake-fence-unavailable', { cause: requestError });
          await installMainMineruRuntime();
          assertMainCurrent();
          fence.resume();
          parserLifecycleFence = undefined;
        } catch (recoveryError) {
          mineruMaintenanceFailure = new AggregateError(
            [requestError, recoveryError],
            'mineru-main-pre-restore-recovery-incomplete',
          );
        }
        throw requestError;
      }
      const result = await restore(
        request,
        { projectPath: capture.projectPath, assertCurrent },
        actions,
      );
      if (result.state === 'partial-or-unknown') return result;
      const fence = currentParserLifecycleFence();
      if (!fence) throw new Error('mineru-native-intake-fence-unavailable');
      const reinstall = async () => {
        assertCurrent();
        await installMainMineruRuntime();
        assertCurrent();
      };
      try {
        if (result.state === 'restored') {
          // The coordinator has closed/unregistered its old native owner. Native
          // replacements remain lazy at the real explicit action route.
          let entered = false;
          try {
            await fence.rebind(async () => {
              entered = true;
              await reinstall();
            });
          } catch (error) {
            // A project restore can leave other current global/project owners.
            // The real fence alone qualifies their settled, unsealed survival.
            if (
              entered ||
              !(error instanceof Error) ||
              error.message !== 'mineru-native-owner-unregister-required'
            )
              throw error;
            await reinstall();
            fence.resume();
          }
        } else {
          // A refused restore may leave live owners. Never undo their own seals.
          await reinstall();
          fence.resume();
        }
        parserLifecycleFence = undefined;
      } catch (error) {
        // Retain the actual current fence and any partially installed object.
        mineruMaintenanceFailure = error;
        parserLifecycleFence = sealDocumentParseIntake();
        const originalFailure = result.error
          ? `${result.error.code}: ${result.error.detail}`.slice(0, 230) + '; '
          : '';
        return {
          ...result,
          state: result.state === 'restored' ? 'partial-or-unknown' : result.state,
          error: {
            code: 'unquiesced',
            detail:
              `${originalFailure}Parser maintenance remains held: ${error instanceof Error ? error.message : String(error)}`.slice(
                0,
                512,
              ),
          },
        };
      }
      return result;
    })();
    mineruRestore = flight;
    const settled = () => {
      if (mineruRestore === flight) mineruRestore = undefined;
    };
    void flight.then(settled, settled);
    return flight;
  };
}

/** Parser retirement precedes parallel narrative branch switch checkout/reconcile. */
export function withMainMineruBranchSwitch(
  branchSwitch: ExecuteGitBranchSwitch,
): ExecuteGitBranchSwitch {
  return (request, capture, actions) => {
    capture.assertCurrent();
    if (physicalQuitStarted || mineruRestore || parserLifecycleFence || mineruMaintenanceFailure) {
      throw new Error('mineru-main-maintenance-held');
    }
    const installation = mineruInstallation;
    const core = embeddingSettings;
    const assertMainCurrent = () => {
      if (
        physicalQuitStarted ||
        installation !== mineruInstallation ||
        core !== embeddingSettings
      ) {
        throw new Error('mineru-main-owner-not-current');
      }
    };
    const assertCurrent = () => {
      capture.assertCurrent();
      assertMainCurrent();
    };
    const flight = (async (): Promise<Awaited<ReturnType<ExecuteGitBranchSwitch>>> => {
      const failures: unknown[] = [];
      try {
        installation?.seal();
      } catch (error) {
        failures.push(error);
      }
      const nativeDrain = drainMainDocumentParseIntake();
      void nativeDrain.catch(() => {});
      if (mineruStartup) await mineruStartup;
      try {
        if (installation) await installation.retire(nativeDrain);
        else await nativeDrain;
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) {
        mineruMaintenanceFailure = new AggregateError(
          failures,
          'mineru-main-retirement-incomplete',
        );
        throw mineruMaintenanceFailure;
      }
      try {
        assertCurrent();
      } catch (requestError) {
        try {
          assertMainCurrent();
          const fence = currentParserLifecycleFence();
          if (!fence)
            throw new Error('mineru-native-intake-fence-unavailable', { cause: requestError });
          await installMainMineruRuntime();
          assertMainCurrent();
          fence.resume();
          parserLifecycleFence = undefined;
        } catch (recoveryError) {
          mineruMaintenanceFailure = new AggregateError(
            [requestError, recoveryError],
            'mineru-main-pre-restore-recovery-incomplete',
          );
        }
        throw requestError;
      }
      const result = await branchSwitch(
        request,
        { projectPath: capture.projectPath, assertCurrent },
        actions,
      );
      // Fail-closed parity with withMainMineruRestore: if branch switch left native maintenance
      // unquiesced or repository state partial (e.g. drain/latch release failed or HEAD moved with
      // incomplete reconcile), retain parserLifecycleFence without reinstalling or resuming MinerU.
      if (
        !result.ok &&
        (result.error?.code === 'unquiesced' ||
          result.error?.code === 'partial-or-unknown' ||
          result.error?.code === 'reconcile-failed' ||
          result.currentBranch !== result.previousBranch ||
          result.createdBranch ||
          Boolean(result.headOid))
      ) {
        return result;
      }
      const fence = currentParserLifecycleFence();
      if (!fence) throw new Error('mineru-native-intake-fence-unavailable');
      const reinstall = async () => {
        assertCurrent();
        await installMainMineruRuntime();
        assertCurrent();
      };
      try {
        if (result.ok) {
          let entered = false;
          try {
            await fence.rebind(async () => {
              entered = true;
              await reinstall();
            });
          } catch (error) {
            if (
              entered ||
              !(error instanceof Error) ||
              error.message !== 'mineru-native-owner-unregister-required'
            ) {
              throw error;
            }
            await reinstall();
            fence.resume();
          }
        } else {
          await reinstall();
          fence.resume();
        }
        parserLifecycleFence = undefined;
      } catch (error) {
        mineruMaintenanceFailure = error;
        parserLifecycleFence = sealDocumentParseIntake();
        const originalFailure = result.error
          ? `${result.error.code}: ${result.error.detail}`.slice(0, 230) + '; '
          : '';
        return {
          ...result,
          ok: false,
          error: {
            code: 'unquiesced',
            detail:
              `${originalFailure}Parser maintenance remains held: ${error instanceof Error ? error.message : String(error)}`.slice(
                0,
                512,
              ),
          },
        };
      }
      return result;
    })();
    mineruRestore = flight;
    const settled = () => {
      if (mineruRestore === flight) mineruRestore = undefined;
    };
    void flight.then(settled, settled);
    return flight;
  };
}

/**
 * dogfood #48：探测 agent 契约 prompts 真实基址并注入（setPromptsBaseDir）。
 * 候选：打包 resources/prompts（extraResources——release prep 待建，craft KB 同款债）；
 * dev 仓库布局 shell → ../../agent/prompts。全不中 → warn（yaml 契约将 degrade，
 * researcher/写章链节点拿到空 system+brief）。
 */
function wireAgentPromptsDir(): void {
  const log = getLogger();
  const candidates = [
    app.isPackaged ? path.join(process.resourcesPath, 'prompts') : null,
    path.resolve(app.getAppPath(), '..', '..', 'agent', 'prompts'),
    // dogfood R2 #97：build 产物直启（electron dist/main/index.cjs，e2e harness 即此形态）
    // 时 getAppPath() 解析到 dist/main 而非 shell 根 → dev 布局候选落空、契约静默 degrade。
    // __dirname 候选两态皆中：build = dist/main（↑4 = apps/desktop）/ dev = shell/main
    // 源码（↑4 同样 = apps/desktop）→ + agent/prompts。existsSync 不中即跳过，零风险。
    path.resolve(__dirname, '..', '..', '..', '..', 'agent', 'prompts'),
  ].filter((p): p is string => p !== null);
  for (const dir of candidates) {
    if (existsSync(dir)) {
      setPromptsBaseDir(dir);
      log.info({ dir }, 'agent prompts base dir wired');
      return;
    }
  }
  log.warn({ candidates }, 'agent prompts base dir not found — yaml contracts degrade to empty');
}

/**
 * E9.2（D-2）：探测 bundled 方法论 skill 库真实基址并注入（setBundledSkillsRoots）。
 * 候选镜像 wireAgentPromptsDir 三上下文：打包 resources/skills（extraResources）；
 * dev 仓库布局 shell resources/skills（打包源目录即 dev 目录）；build 产物直启
 * （electron dist/main/index.cjs）时 getAppPath() 解析到 dist/main → __dirname 候选兜底。
 * 全不中 → warn（bundled 库缺省 = 新项目零官方方法论可发现，不崩）。
 */
function wireBundledSkillsDir(): void {
  const log = getLogger();
  const candidates = [
    app.isPackaged ? path.join(process.resourcesPath, 'skills') : null,
    path.resolve(app.getAppPath(), 'resources', 'skills'),
    path.resolve(__dirname, '..', '..', '..', '..', 'client', 'shell', 'resources', 'skills'),
  ].filter((p): p is string => p !== null);
  for (const dir of candidates) {
    // CR-14：existsSync 之外加 isDirectory 守卫——文件名恰为 skills 的路径（误放/产物残片）
    // 不能接线，否则后续 readdir 整库静默空。
    if (existsSync(dir) && statIsDirectory(dir)) {
      setBundledSkillsRoots([dir]);
      log.info({ dir }, 'bundled skills root wired');
      return;
    }
  }
  log.warn({ candidates }, 'bundled skills root not found — bundled methodology library absent');
}

/** statSync 可能因权限/竞态抛错——探测失败按「不是目录」处理（degrade，不炸启动装配）。 */
function statIsDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function wireCodeModeResources(): void {
  const log = getLogger();
  try {
    const resources = configureCodeModeResources({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      mainDir: __dirname,
    });
    log.info(resources, 'codemode resources wired');
  } catch (error) {
    log.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'codemode resources unavailable',
    );
  }
}

function wireLiveStoryRadarHostProvider(): void {
  let register: typeof desktopAgentHostSeams.setLiveStoryRadarHostProvider | undefined;
  try {
    register = desktopAgentHostSeams.setLiveStoryRadarHostProvider;
  } catch {
    return;
  }
  if (typeof register !== 'function') return;
  const resolveAllowAdult = async (
    projectPath: string,
    opts?: { allowAdult?: boolean; episodeId?: string },
  ): Promise<boolean> => {
    const resolved = path.resolve(projectPath);
    const { isShowcaseSandboxTarget, resolveProjectEffectiveRatingTrack } = await import(
      './ipc/showcaseExecutionPolicy'
    );
    if (opts?.allowAdult === false || isShowcaseSandboxTarget({ projectPath: resolved }))
      return false;
    return resolveProjectEffectiveRatingTrack(
      resolved,
      opts?.episodeId ? { targetEpisodeId: opts.episodeId } : undefined,
    ).allowAdult;
  };
  register({
    async summarizeDeepInquiryForRadar(projectPath, options) {
      const [{ summarizeDeepInquiryForRadar }, allowAdult] = await Promise.all([
        import('./runtime/deepInquiry/novelContextTools'),
        resolveAllowAdult(projectPath, options),
      ]);
      const summary = summarizeDeepInquiryForRadar(projectPath, { allowAdult });
      if (!summary.hasStore) return undefined;
      return [
        ...summary.activeRuns
          .slice(0, 4)
          .map((r) => `[进行中:${r.status}] ${r.title || r.runId}：${r.rootQuestion}`),
        ...summary.completedRuns
          .slice(0, 3)
          .map((r) => `[已完成] ${r.title || r.runId}：${r.rootQuestion}`),
        ...summary.pendingDecisions
          .slice(0, 4)
          .map((p) => `[待作者决策:${p.kind}] ${p.title}${p.detail ? ` — ${p.detail}` : ''}`),
        ...summary.keyAppliedInsights.slice(0, 4).map((i) => `[已落地洞见] ${i.summary}`),
        ...summary.activeReadingSessions
          .slice(0, 3)
          .map((s) => `[共读:${s.status}] ${s.title || s.sessionId}`),
      ];
    },
    async summarizeWorkbenchDraftsForRadar(projectPath, _sessionId, options) {
      const [
        { summarizeWorkbenchDraftsForRadar },
        { collectAdultProjectEpisodeIds },
        { stripRestrictedTextBlocks },
        allowAdult,
      ] = await Promise.all([
        import('./runtime/piDurable/workbenchDrafts'),
        import('./db/worldStateRepository'),
        import('./ipc/toolHandlers/restrictedBlockSanitizer'),
        resolveAllowAdult(projectPath, options),
      ]);
      const entries = summarizeWorkbenchDraftsForRadar(projectPath, { limit: 8 });
      if (entries.length === 0) return [];
      const adultEps = allowAdult
        ? new Set<string>()
        : collectAdultProjectEpisodeIds(path.resolve(projectPath));
      return entries.flatMap((e) => {
        if (!allowAdult && adultEps.has(e.draftId)) return [];
        const raw = e.title || e.draftId;
        const clean = allowAdult
          ? raw
          : stripRestrictedTextBlocks(raw, { stripAuthorOnly: false, stripAdultOnly: true }).trim();
        return !allowAdult && !clean && raw.trim()
          ? []
          : [`${clean || e.draftId} [${e.targetKind}/${e.status}]`];
      });
    },
    async summarizeWorldStateWithAmendmentsForRadar(projectPath, options) {
      const resolved = path.resolve(projectPath);
      const [
        { getProject },
        { resolveWorldRadarStoryTime, summarizeWorldStateWithAmendmentsForRadar },
        { collectAdultAssetCardIds },
        allowAdult,
      ] = await Promise.all([
        import('./db/projectRepository'),
        import('./db/worldStateRepository'),
        import('./ipc/worldIpc'),
        resolveAllowAdult(resolved, options),
      ]);
      const projectId = getProject(resolved)?.projectId;
      if (!projectId) return undefined;
      const at = resolveWorldRadarStoryTime(projectId, resolved, options);
      const adultSubjectIds = allowAdult ? undefined : collectAdultAssetCardIds(resolved);
      return summarizeWorldStateWithAmendmentsForRadar(projectId, {
        ...(at !== undefined ? { at } : {}),
        allowAdult,
        ...(adultSubjectIds ? { adultSubjectIds } : {}),
        pov: options?.pov,
        projectPath: resolved,
      }).promptText;
    },
    async summarizeCustomWorldTablesForRadar(projectPath, options) {
      const resolved = path.resolve(projectPath);
      const [
        { getProject },
        { resolveWorldRadarStoryTime },
        { summarizeCustomWorldTablesForRadar },
        { collectAdultAssetCardIds },
        allowAdult,
      ] = await Promise.all([
        import('./db/projectRepository'),
        import('./db/worldStateRepository'),
        import('./db/worldCustomTablesRepository'),
        import('./ipc/worldIpc'),
        resolveAllowAdult(resolved, options),
      ]);
      const projectId = getProject(resolved)?.projectId;
      if (!projectId) return undefined;
      const atStoryTime = resolveWorldRadarStoryTime(projectId, resolved, options);
      const adultSubjectIds = allowAdult ? undefined : collectAdultAssetCardIds(resolved);
      return summarizeCustomWorldTablesForRadar(projectId, {
        ...(atStoryTime !== undefined ? { atStoryTime } : {}),
        allowAdult,
        ...(adultSubjectIds ? { adultSubjectIds } : {}),
      }).promptText;
    },
    async getTimelineRadarSummary(projectPath) {
      const summary = await (
        await import('./ipc/milestoneCheckpointService')
      ).getTimelineRadarSummary(projectPath);
      return summary.isRepo
        ? {
            branch: summary.currentBranch,
            headOid: summary.latestCommit?.oid ?? null,
            latestCommitSummary: summary.latestCommit?.message ?? null,
            uncommittedCount: summary.dirtyCount,
          }
        : undefined;
    },
  });
}

function readOptionalModuleExport<T>(getter: () => T): T | undefined {
  try {
    return getter();
  } catch {
    return undefined;
  }
}

/** Register every IPC handler exactly once. Window-bound ones use getMainWindow. */
function registerAllIpc() {
  if (ipcRegistered) return;
  ipcRegistered = true;
  const startupEpochMs = Date.now();
  setNativeLocalDecisionRuntimeResolver(() =>
    !physicalQuitStarted
      ? (h2oResourceService?.getColdStartDecisionRuntime?.() ??
        h2oResourceService?.getDecisionRuntime())
      : undefined,
  );
  setOptionalDecisionLocalRuntimeResolver(() => {
    if (physicalQuitStarted) return undefined;
    const service = h2oResourceService;
    return {
      runtime: service?.getTrackedDecisionRuntime?.() ?? service?.getDecisionRuntime(),
      registration: service?.getActiveRegistration(),
      ...(service?.ensureLoadedForCall
        ? {
            ensureLoaded: async (signal?: AbortSignal) => {
              if (physicalQuitStarted) return undefined;
              const loaded = await service.ensureLoadedForCall(signal);
              if (!loaded || physicalQuitStarted) return undefined;
              return { runtime: loaded.runtime, registration: loaded.registration };
            },
          }
        : {}),
    };
  });
  // 文档目录用系统 Known Folder 解析（Windows 重定位文档后 homedir/Documents 失真；
  // Linux 无 xdg-user-dirs 时 app.getPath('documents') 可能抛错或退化为 homedir），
  // 须在首个消费者（registerProjectIpc 的根目录 mkdir/picker defaultPath）之前生效。
  initProjectsRoot(resolveSafeDocumentsDir());
  // dogfood #48：yaml 契约 prompts 基址注入——agent 被打进 dist/main/index.cjs 后
  // agentPrompt 的 import.meta.url heuristic 解析到 shell/prompts（不存在）→ 全部
  // degrade empty（researcher 丢 brief 实录）。dev 仓库布局 / 打包 resources 两候选。
  wireAgentPromptsDir();
  // E9.2：bundled 方法论库根注入（mirror prompts 注入缝，catalog 第三根）。
  wireBundledSkillsDir();
  // Wave 7 M1：LiveStoryRadar 宿主 SQLite / Git / DeepInquiry / Drafts 只读探针注入缝。
  wireLiveStoryRadarHostProvider();
  registerProjectIpc();
  showcaseSandboxIpc.registerShowcaseSandboxIpc();
  const installPathGuard = readOptionalModuleExport(
    () => showcaseSandboxIpc.installShowcasePathWriteGuard,
  );
  if (typeof installPathGuard === 'function') {
    installPathGuard();
  }
  const sandboxEnforcer = readOptionalModuleExport(
    () => showcaseSandboxIpc.assertNotShowcaseSandboxWrite,
  );
  if (typeof sandboxEnforcer === 'function') {
    setGuardedIpcSandboxEnforcer(sandboxEnforcer);
  }
  registerManuscriptExportIpc();
  registerSourceLifecycleIpc();
  const trustedRendererDocumentUrl = resolveTrustedRendererDocumentUrl();
  registerCreditsIpc({ getMainWindow, rendererDocumentUrl: trustedRendererDocumentUrl });
  registerScenePlanIpc(getMainWindow, trustedRendererDocumentUrl);
  registerPromiseWorkspaceIpc(getMainWindow, trustedRendererDocumentUrl);
  registerCharacterGraphIpc({ getMainWindow, rendererDocumentUrl: trustedRendererDocumentUrl });
  registerAtlasWorkspaceIpc({ getMainWindow, rendererDocumentUrl: trustedRendererDocumentUrl });
  atlasSyncConflictInboxIpcOff = registerAtlasSyncConflictInboxIpc({
    getMainWindow,
    rendererDocumentUrl: trustedRendererDocumentUrl,
  });
  atlasEcosystemIpcOff = registerAtlasEcosystemIpc({
    getMainWindow,
    rendererDocumentUrl: trustedRendererDocumentUrl,
  });
  registerCharacterGraphExportIpc();
  registerWindowIpc(getMainWindow, trayManager);
  registerConfigIpc();
  setUserPreferencesChangedListener((next) => trayManager.syncPreferences(next));
  const configPort = {
    readModelConfig: () => readModelConfigFromDisk(),
    writeModelConfig: (next: ModelConfig) => {
      updateModelConfigFromMain(() => next);
    },
  };
  setLocalRerankResolver(
    createRerankAssignmentResolver(() =>
      !physicalQuitStarted
        ? (rerankerResources?.getCallableProvider?.() ?? rerankerResources?.currentProvider)
        : undefined,
    ),
  );
  try {
    const budgetUserData = app.getPath('userData');
    let budgetCore: ReturnType<typeof createProductionEmbeddingSettings> | undefined;
    const globalBudget = createGlobalMaterialRunBudget(budgetUserData, () => {
      if (
        physicalQuitStarted ||
        !budgetCore ||
        embeddingSettings !== budgetCore ||
        app.getPath('userData') !== budgetUserData
      ) {
        throw new Error('embedding-global-budget-owner-not-current');
      }
    });
    embeddingSettings = budgetCore = createProductionEmbeddingSettings(
      readMainDocumentParseIndex,
      indexMainDocumentParseArtifact,
      globalBudget.plans,
      globalBudget.prepareForRebuild,
    );
    const registerVectorColdStart = readOptionalModuleExport(
      () => vectorIntegrationMod.setVectorIntegrationColdStartHook,
    );
    if (typeof registerVectorColdStart === 'function') {
      registerVectorColdStart(async (signal?: AbortSignal) => {
        if (physicalQuitStarted || !embeddingSettings?.ensureLoadedForCall) return false;
        return embeddingSettings.ensureLoadedForCall(signal);
      });
    }
    mineruInstallation = createMainMineruInstallation(embeddingSettings);
    registerEmbeddingSettingsIpc(
      embeddingSettings,
      getMainWindow,
      trustedRendererDocumentUrl,
      captureEmbeddingGlobalIndex,
      globalBudget,
    );
    rerankerResources = createProductionRerankerResources(embeddingSettings);
    rerankerResourcesIpcOff = registerRerankerResourcesIpc(
      rerankerResources,
      getMainWindow,
      trustedRendererDocumentUrl,
    );
  } catch (error) {
    getLogger().warn({ err: error }, 'local model settings unavailable');
  }
  const localLlamaBaseDir = path.join(app.getPath('userData'), 'local-llama');
  const localLlamaLeasePath = resolveLocalLlamaLeasePath(localLlamaBaseDir);
  let startupLeaseReclaim: Promise<void> | undefined;
  const reclaimStaleLeaseOnce = (): Promise<void> => {
    if (!startupLeaseReclaim) {
      startupLeaseReclaim = reclaimStaleLocalLlamaLease(localLlamaLeasePath, {
        signal: localLlamaStartupAbort.signal,
      })
        .then((result) => {
          if (result.status === 'reclaimed') {
            getLogger().info(
              { pid: result.pid },
              'reclaimed orphaned local llama-server process from previous crash',
            );
          }
        })
        .catch((error) => {
          getLogger().warn(
            { err: error },
            'local llama stale lease reclamation failed (non-fatal)',
          );
        });
    }
    return startupLeaseReclaim;
  };
  try {
    h2oResourceService = createH2oResourceService({
      modelsDir: path.join(localLlamaBaseDir, 'models'),
      localResources: embeddingSettings?.sharedLocalResources,
      configPort,
      autoEnableWhenUnconfigured: true,
      reclaimStaleLease: reclaimStaleLeaseOnce,
    });
    localLlamaResourcesIpcOff = registerLocalLlamaResourcesIpc(
      h2oResourceService,
      getMainWindow,
      trustedRendererDocumentUrl,
    );
  } catch (error) {
    getLogger().warn({ err: error }, 'local llama resource service unavailable');
  }
  // B1 startup lifecycle: H2O-Lightning-4B stays in lightweight `ready` standby
  // (zero child process / zero ~3 GB RAM/VRAM at boot) and cold-starts on demand.
  // Run non-blocking startup orphan-lease reclamation + crash debris self-healing
  // across local-llama and local-embedding/reranker artifact staging directories.
  const startupSignal = localLlamaStartupAbort.signal;
  localLlamaStartup = (async () => {
    if (physicalQuitStarted || startupSignal.aborted) return;
    await reclaimStaleLeaseOnce();
    if (physicalQuitStarted || startupSignal.aborted) return;
    await Promise.allSettled([
      sweepLocalLlamaDebris({
        baseDir: localLlamaBaseDir,
        createdBeforeMs: startupEpochMs,
        isDownloadActive: () => h2oResourceService?.isDownloadActive?.() ?? false,
      }).then((summary) => {
        if (summary.removed.length > 0) {
          getLogger().info(
            { removedCount: summary.removed.length },
            'local llama startup debris sweep removed stale staging/partial artifacts',
          );
        }
      }),
      embeddingSettings?.sweepStaleArtifactDebris?.({ createdBeforeMs: startupEpochMs }),
      rerankerResources?.sweepStaleArtifactDebris?.({ createdBeforeMs: startupEpochMs }),
    ]);
  })();
  void localLlamaStartup.catch((error) => {
    if (!startupSignal.aborted) {
      getLogger().warn({ err: error }, 'local model startup recovery sweep failed (non-fatal)');
    }
  });
  registerModelProviderIpc();
  sdkNwmApplication = createProductionSdkNwmApplication();
  sdkNwmIpcOff = registerSdkNwmIpc(sdkNwmApplication, getMainWindow, trustedRendererDocumentUrl);
  if (embeddingSettings) {
    const sdkNwm = sdkNwmApplication;
    let lastVectorAdmitted = embeddingSettings.snapshot?.vectorAdmission === true;
    sdkNwmEmbeddingOff = embeddingSettings.subscribe((status) => {
      const retired = sdkNwm
        .embeddingChanged()
        .catch(() => getLogger().error('SDK/NWM embedding owner retirement failed'));
      const nowAdmitted = status?.vectorAdmission === true;
      const becameAdmitted = !lastVectorAdmitted && nowAdmitted;
      lastVectorAdmitted = nowAdmitted;
      if (becameAdmitted && !physicalQuitStarted && !coldStartSweepAbort.signal.aborted) {
        if (coldStartSweepsDispatched && !isAnyProjectHydratingCriticalStage())
          scheduleAutoBackfillIfPendingOnProviderReady({ signal: coldStartSweepAbort.signal });
        void retired
          .then(() =>
            import('./graphRag/applicationProduction').then((m) =>
              m.handleSdkNwmEmbeddingBecameAdmitted?.({
                application: sdkNwm,
                signal: coldStartSweepAbort.signal,
              }),
            ),
          )
          .catch(() => undefined);
      }
    });
  }
  try {
    chatGPTAuth = createProductionChatGPTAuth(ordinaryAppInstanceAcquired);
  } catch {
    getLogger().warn('ChatGPT secure storage bootstrap unavailable');
  }
  registerChatGPTIpc(getMainWindow, trustedRendererDocumentUrl, () => {
    if (!chatGPTAuth) throw new ChatGPTFault('storage-failed');
    return chatGPTAuth.getService();
  });
  try {
    openRouterService = createProductionOpenRouterService({
      modelDir: () => getModelDir(),
      configPort,
      fetch: createAuthProxyAwareFetch(),
    });
    openRouterIpcOff = registerOpenRouterIpc(
      openRouterService,
      getMainWindow,
      trustedRendererDocumentUrl,
    );
  } catch (error) {
    getLogger().warn({ err: error }, 'OpenRouter bootstrap unavailable');
  }
  registerModelGatewayIpc();
  // 子4 agy MCP 工具桥（W4）：同意/状态/关闭回收三通道（machine 级，无窗口面）。
  registerAgyBridgeIpc();
  // 09-19 CLI 白名单（W3）：Closure 文本 Agent 状态面三通道（machine 级，无窗口面）。
  registerAgyTextAgentIpc();
  // 09-12 usage-panel（子5 W3）：应用内用量面（聚合读 + 清空；machine 级，无窗口面）。
  registerUsageIpc();
  registerEnhancedGenerationRuntimeIpc();
  registerTavernCompatIpc({
    getDecisionRunner: createDefaultTavernDecisionRunner,
    novelizeText: createDefaultTavernNovelizeTextRunner(),
  });
  registerFieldSyncIpc(getMainWindow, trustedRendererDocumentUrl);
  // dogfood R2 #77：creative fields 文档变更广播——盘上 project.yaml 是单一真相源，
  // UI 收敛（纯时间序 last-write-wins，不按写入方分优先级）。saveProject 是 yaml 唯一
  // 写入口（local-bff 订阅钩子），落盘后推 ToolEvent 孤儿类型 outline:changed（契约既有、
  // 此前零发射零消费）。刻意绕开 projectWatcher 的 file:changed——其自写抑制（tab 冲突
  // 保护）语义留给编辑器文件，本事件由写入口确定性发射。registerAllIpc 幂等 = 恰注册一次。
  subscribeProjectSaved((projectPath) => {
    notifyUI({ type: 'outline:changed', projectPath });
    void import('./graphRag/applicationProduction')
      .then((m) =>
        m.scheduleBestEffortSdkNwmPostWriteRefresh({
          projectPath,
          reason: 'project_yaml_saved',
        }),
      )
      .catch(() => undefined);
  });
  // C4.2 W1：备份调度器触发面接线（saveProject 第二订阅 + 内部事件面；幂等——
  // wireBackupScheduler 内部恰一次守卫）。
  wireBackupScheduler();
  registerTaskIpc();
  registerAssetIpc();
  registerImageStudioIpc();
  // Wave 9B：统一视觉工作室 / 视觉导演 / 词典 FTS / 个人法典 / 出版与可选工具 IPC 通道
  // Wave A1（#983 / M-P1-05）：接入真实 `/user/subscription` Anlas 余额读取器，打通 `stopAnlas` 硬熔断闭环。
  visualDirectorIpcOff = registerVisualDirectorIpc({
    executeVisualPipelineItem: createControlledVisualPipelineExecutor(),
    readAnlasBalance: createNovelAiAnlasBalanceReader(),
  });
  registerLogIpc(getMainWindow, trustedRendererDocumentUrl);
  try {
    startObservability(getMainWindow, trustedRendererDocumentUrl);
  } catch {
    recordSafeStartupFailure('startup');
    getLogger().warn({ code: 'observability-startup-failed' }, 'diagnostic sender unavailable');
  }
  registerUpdateIpc(getMainWindow);
  // C4.2 W2（design §2.2 / D5）：恢复在途 run 拦截装配——gitIpc 叶模块经注入缝取判定
  //（mirror setGenerateTextFn 装配先例；漏装配 = 拦截静默失效，mainIndex 装配序列测试钉死）。
  setRestoreProjectRunChecker(isProjectLeaderRunActive);
  setRestoreSourceReconciler(async (projectPath) => {
    const summary = reconcileProjectSources(projectPath, { channel: 'git-restore' });
    if ('error' in summary)
      return {
        state: 'failed',
        errorCode: 'reconcile-failed',
        totalFailures: 1,
        failures: [summary.message.slice(0, 256)],
      };
    return {
      state: summary.failures.length === 0 ? 'completed' : 'failed',
      totalFailures: summary.failures.length,
      failures: summary.failures.slice(0, 64).map((failure) => failure.slice(0, 256)),
      ...(summary.failures.length === 0 ? {} : { errorCode: 'reconcile-failed' as const }),
    };
  });
  const sealRestoreResources: Parameters<typeof createGitRestoreCoordinator>[0]['sealResources'] = (
    owner,
  ) => {
    sealAgentRunsForRestore(owner);
    sealNativeDialogueForRestore(owner);
    sealBackupSchedulerForRestore(owner);
    // Watcher debounces join their existing material admission before that lane closes.
    sealProjectWatchersForRestore(owner);
    sealMaterialResourcesForRestore(owner);
    sealProjectTranscriptsForRestore(owner);
  };
  registerGitIpc(
    captureAuthorizedNativeProject,
    withMainMineruRestore(createGitRestoreCoordinator({ sealResources: sealRestoreResources })),
    withMainMineruBranchSwitch(
      createGitBranchSwitchCoordinator({ sealResources: sealRestoreResources }),
    ),
  );
  registerSafeDeleteIpc();
  registerAgentIpc(getMainWindow);
  registerWorkbenchIpc({ runtime: getAgentRuntime });
  registerSourceUpdatesIpc();
  registerFocusedStateRepairIpc();
  registerChapterSwipesIpc();
  registerMcpEntryIpc();
  registerBrowserResearchIpc();
  registerResearchAuthorIpc();
  registerClosureCraftIpc({ signal: coldStartSweepAbort.signal });
  craftKbAndPresetHubIpcOff = registerCraftKbAndPresetHubIpc();
  cocreationKernelIpcOff = registerCocreationKernelIpc();
  registerClosureIndexIpc({
    autoBackfillOnStatus: true,
    signal: coldStartSweepAbort.signal,
  });
  registerClosureChainIpc(getMainWindow, captureAuthorizedNativeProject);
  registerCardSchemaIpc();
  registerAuthorProfileIpc();
  registerResearchConfigIpc(activateGlobalDocumentParser);
  // C1.2 llmlint：全稿静态扫描 / LLM 语境判断 / 机械修复应用（lintIpc 自含三 handler）。
  registerLintIpc();
  // dogfood R2 #92：世界状态面板读面三通道（world:overview / world:slice-detail /
  // world:subject-detail——纯读，无窗口面；world:changed 推送不经本注册器，发射埋三写入口
  // 经 worldNotify 全窗口广播）。
  registerWorldIpc();
  // Wave 9A：世界模拟系统 V2 七通道（getDashboardState / setAutonomyMode / runManualTick /
  // rollbackLastTick / overrideItem / getChapterSubtextPacket / promoteCharacterToActiveActor）。
  worldSimV2IpcOff = registerWorldSimV2Ipc();
  // A 波 09-01：inbox 附件（上传预解析 + 哈希身份 resolve + description 回写）。
  registerInboxAttachmentIpc();
  // Story 10.1 Wave D：材料库管理面（list/get/delete 四清/reingest/import/update-provenance
  // + material:changed 广播埋点）。
  registerMaterialIpc({
    initializeGlobalOwner: (event) => {
      const sender = event.sender;
      const association = getSenderWatchedProjectAssociation(sender.id);
      const registration = getSenderWatchedProjectRegistrationIdentity(sender.id);
      return withDocumentParseNativeOwnerOpening(() =>
        openAndBindGlobalMaterialOwnerForAuthor(
          ordinaryGlobalMaterialStartup,
          event,
          globalMaterialNative,
          bindMainGlobalMaterialOwner,
          () => {
            if (
              getSenderWatchedProjectAssociation(sender.id) !== association ||
              getSenderWatchedProjectRegistrationIdentity(sender.id) !== registration
            )
              throw new Error('native IPC: project-association-changed');
          },
        ),
      );
    },
    getGlobalLibraryStatus: (event) => {
      if (ordinaryGlobalMaterialStartup.getGlobalLibraryStatus === undefined)
        throw new Error('global-material-status-unavailable');
      return ordinaryGlobalMaterialStartup.getGlobalLibraryStatus(
        event,
        globalMaterialNative,
        globalMaterialLegacyReaders,
      );
    },
    initializeLegacyGlobalLibrary: (event, snapshotKey) => {
      const sender = event.sender;
      const association = getSenderWatchedProjectAssociation(sender.id);
      const registration = getSenderWatchedProjectRegistrationIdentity(sender.id);
      return withDocumentParseNativeOwnerOpening(() =>
        initializeAndBindGlobalMaterialLibrary(
          ordinaryGlobalMaterialStartup,
          event,
          snapshotKey,
          globalMaterialNative,
          bindMainGlobalMaterialOwner,
          () => {
            if (
              getSenderWatchedProjectAssociation(sender.id) !== association ||
              getSenderWatchedProjectRegistrationIdentity(sender.id) !== registration
            )
              throw new Error('native IPC: project-association-changed');
          },
          globalMaterialLegacyReaders,
        ),
      );
    },
  });
  // E10.2b（task 09-05）W3：手艺蒸馏管线两通道（craft:distill-run 批量入队 +
  // craft:distill-status 台账查询；review 侧九通道归 W4/W5 UI waves）。
  registerCraftIpc();
  // E10.3a（task 09-05）W6：拆解管线七通道（child A P0-P2 + 断点底座的控制面；
  // canon 浏览/reports 等消费面通道归 child B 增补）。
  registerDeconIpc();
  // Stage 2: Deep Inquiry v20 + /read 8-action co-reading + R40 Consultation + CardBoard (16 invoke + 1 event push).
  registerDeepInquiryIpc();
}

function createWindow() {
  const isMac = process.platform === 'darwin';

  // 上次的窗口大小/位置/所在显示器（dogfood 2026-08-21）；显示器已拔/尺寸失真时
  // loadWindowState 返回 null → 走默认居中，绝不恢复到屏幕外。
  const savedWindowState = loadWindowState();

  // 09-29 UI 美化 W1-A（design §2.2）：窗口材质启动读盘解析（同 zoom 读盘路径）。原生
  // 材质（Win11 Mica/Acrylic、macOS vibrancy）传构造选项 + 全透明底色；模拟/无返回空
  // 增量 = 既有不透明缺省逐项不变（零回归）。
  const startupPrefs = readUserPreferencesFromDisk();
  // 系统材质按 nativeTheme 亮暗渲染：建窗前与应用主题偏好（含自定义三色主题）对齐。
  applyNativeThemeSource(startupPrefs.theme, startupPrefs.customTheme);
  const initialMaterial = resolveInitialWindowMaterial(startupPrefs);

  const hardened = createHardenedBrowserWindow({
    isDev,
    rendererHtmlPath: resolveRendererHtmlPath(),
    preloadPath: path.join(__dirname, '../preload/index.cjs'),
    devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    logger: getLogger(),
    windowOptions: {
      width: savedWindowState?.width ?? 1440,
      height: savedWindowState?.height ?? 960,
      x: savedWindowState?.x,
      y: savedWindowState?.y,
      minWidth: 1100,
      minHeight: 720,
      // CI 冒烟（ORISON_SMOKE=1）：藏窗创建。ready-to-show（首帧渲染信号）只在隐藏
      // 窗上可靠发射——show:true 即显即绘不保证该事件（本机实测 120s 不发）；CI 也
      // 无需真实显示窗口。默认启动不变；私有档可后台验收，避免抢占焦点。
      show: !smokeMode && !backgroundWindow,
      icon: isMac ? undefined : resolveAppIcon(),
      autoHideMenuBar: !isMac,
      ...resolveMacosWindowChromeOptions(),
      ...initialMaterial.options,
    },
  });
  mainWindow = hardened.window;
  if (!isMac && typeof mainWindow.setMenuBarVisibility === 'function')
    mainWindow.setMenuBarVisibility(false);
  rememberAppliedMaterial(
    mainWindow,
    initialMaterial.resolution,
    initialMaterial.state,
    initialMaterial.backgroundColor,
  );
  if (savedWindowState?.isMaximized && !backgroundWindow) mainWindow.maximize();
  trackWindowState(mainWindow);
  const detachFullScreenSync = attachMacosFullScreenSync(mainWindow);

  const win = mainWindow;
  attachMaximizedStateBroadcast(win);
  attachBeforeInputShortcutGuard(win);
  const detachContextMenu = attachNativeContextMenu(win, {
    getLocale: () => readUserPreferencesFromDisk().locale,
  });

  // Guard window close — tray close policy runs first, then renderer unsaved-file guard
  attachWindowCloseGuard(trayManager.wrapWindowForCloseGuard(win), ipcMain, {
    onTimeout: () =>
      getLogger().warn('window close confirmation timed out after 4s; forcing close'),
    onCloseCancelled: () => {
      macosLifecycle.cancelQuitIntent();
      trayManager.cancelExplicitQuit();
    },
    onClosed: () => {
      detachContextMenu();
      detachFullScreenSync();
      if (mainWindow === win) mainWindow = null;
      macosLifecycle.handleWindowClosed({
        isShutdownStarted: () => shutdownCoordinator.isQuitStarted(),
        requestQuit: () => app.quit(),
      });
    },
  });

  // R8 全局界面缩放：启动即读偏好整体缩放（Chromium 页面级 zoom，机制选型注释在
  // shared-contracts clampInterfaceScale / configIpc 施加点）。读路径已钳回合法带，
  // 缺键/非法值回默认——这里拿到的一定是可用数值；缺键回退走契约单一源
  // INTERFACE_SCALE_DEFAULT（BMad CR 组4：散布 `?? 1` 收敛）。
  win.webContents.setZoomFactor(
    readUserPreferencesFromDisk().interfaceScale ?? INTERFACE_SCALE_DEFAULT,
  );

  macosExternalOpen.attachWindow(win, { waitForFinishLoad: true });
  void hardened.loadRenderer();

  // CI 启动冒烟（W5 R8 / design D4）：真实启动路径全量走到 renderer 首帧
  //（ready-to-show——BrowserWindow 级事件，非 webContents），打 marker 后强退
  //（app.exit 不走 will-quit——冒烟进程无在途状态需要善后，db 为 WAL 短连接、
  // 进程死即恢复）。stdout 接管道时 write 异步缓冲——flush 回调里再退防 marker
  // 被强退截杀；2s belt 防回调失联挂死（脚本侧另有 120s 超时兜底红）。
  if (smokeMode) {
    win.once('ready-to-show', () => {
      process.stdout.write(`${SMOKE_READY_MARKER}\n`, () => app.exit(0));
      setTimeout(() => app.exit(0), 2_000);
    });
  }

  // Silent update check on startup (packaged builds only). The renderer
  // surfaces a guided prompt only if a newer version is found. Delay so the
  // window/renderer is ready to receive the `update:event` stream.
  if (readUserPreferencesFromDisk().autoCheckUpdates !== false) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => void checkForUpdateOnStartup(), 5000);
    });
  }
}

/* ── Custom protocol for serving local project files ── */
// Privileged schemes are registered by bootstrapEntry before migration can yield to app readiness.

/**
 * dogfood R2 #101①：注册库初始化失败 = 启动关键路径断裂。旧实现是本文件 whenReady 回调内
 * 直接 `throw err`——`.then()` 回调里的 throw 变 unhandledRejection，而 installGlobalErrorHandlers
 * 只记不退 → registerAllIpc/createWindow 永不执行 = 无窗静默死（用户面零信号，仅两行日志）。
 * 修法：原生错误对话框承载可复制诊断（Windows 下 Ctrl+C 整框复制——UI 侧无 copy-diagnostics
 * 实现）+ `app.exit(1)` 非零码退出（Electron 原生出口，对 e2e/启动器可见）。showErrorBox
 * 同步模态天然给 pino 异步 flush（destination sync:false）留时，不加人为延时。
 * installGlobalErrorHandlers 的「只记不退」全局语义不动——运行期单点错误不杀 app，仅启动
 * 关键路径局部收紧。deps（getDb/showErrorBox/exit）注入供测试替换；返回 false 时调用方中止
 * 启动序列（不再注册 IPC / 开窗——与旧 throw 的中止语义等价但可诊断）。
 */
function recordSafeStartupFailure(kind: 'database' | 'startup'): void {
  try {
    const result = writeStartupSummary({
      profileDirectory: app.getPath('userData'),
      kind,
      release: app.getVersion(),
      buildId: process.env.CLOSURE_BUILD_ID,
    });
    if (result === 'written') return;
  } catch {
    /* Profile lookup can itself fail during startup; keep the original exit path. */
  }
  process.stderr.write('Closure: safe startup diagnostic summary could not be saved.\n');
}
export function initProjectRegistryOrExit(
  deps: {
    getDb: () => unknown;
    showErrorBox: (title: string, content: string) => void;
    exit: (code: number) => void;
  } = {
    getDb,
    // 冒烟或已准入的私有后台验收不弹原生窗口——改 console.error 承载同一份
    // 可诊断文案，exit(1) 语义不变。默认 deps 每调用现构造，注入测试（registryInitFailure
    // 显式传 deps）不受此分支影响。
    showErrorBox:
      smokeMode || backgroundWindow
        ? (title, content) => {
            console.error(`${title}\n${content}`);
          }
        : (title, content) => dialog.showErrorBox(title, content),
    exit: (code) => app.exit(code),
  },
): boolean {
  try {
    deps.getDb();
    getLogger().info('project registry initialized');
    return true;
  } catch (err) {
    recordSafeStartupFailure('database');
    const logger = getLogger();
    logger.fatal({ err }, 'project registry initialization failed');
    const code =
      err !== null && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : null;
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    deps.showErrorBox(
      'Closure 启动失败',
      `项目注册库初始化失败，应用将以非零码退出。\n\n${code ? `code: ${code}\n` : ''}${detail}\n\n` +
        `日志目录：${getLogsDirPath()}\n` +
        'better-sqlite3 13 为 N-API prebuild（随包分发、Node/Electron 同一制品），正常安装无需重建；' +
        '若加载失败请重装依赖：pnpm install --force。',
    );
    deps.exit(1);
    return false;
  }
}

app
  .whenReady()
  .then(async () => {
    if (process.platform === 'linux' && !process.env.VITEST && process.env.NODE_ENV !== 'test')
      void ensureLinuxShellEnvHydrated();
    // Register orison-file:// protocol to serve local files from sandbox
    protocol.handle('closure-studio', (request) =>
      fetchStudioResource(request.url, path.join(__dirname, '../renderer/studio'), request.method),
    );
    for (const scheme of ['closure-file', 'orison-file']) {
      protocol.handle(scheme, (request) => fetchClosureFile(request));
    }

    installGlobalErrorHandlers();
    hydrateMacosProcessPathSync();
    setProtocolFetch(systemFetch);
    void initAppProxyManager();
    const logger = getLogger();
    wireCodeModeResources();
    logger.info(
      {
        platform: process.platform,
        version: app.getVersion(),
        privateProfile: privateProfileBootstrap.active
          ? { profileDir: privateProfileBootstrap.profileDir }
          : false,
      },
      'desktop main starting',
    );
    // Run registry DB migration before IPC/window creation; exit with diagnostic dialog on failure.
    if (!initProjectRegistryOrExit()) return;
    startMainMemoryTrimMaintenance();
    // Only the retained pre-import physical creation can enroll a new namespace.
    // All other starts resolve qualified existing native state.
    try {
      await withDocumentParseNativeOwnerOpening(() =>
        openAndBindGlobalMaterialOwner(ordinaryGlobalMaterialStartup, bindMainGlobalMaterialOwner),
      );
    } catch (err) {
      getLogger().warn(
        { err },
        'global material native owner unavailable; qualified recovery required',
      );
    }
    // 09-12 usage-panel（子5 W3）：生成计量 sink 生产装配——协议层两公共入口 wrapper
    // （先行批已落）→ insertUsageLog 落 closure_llm_log。时序：db 已开（上一步）+ IPC
    // 注册前（任何 generate 都不漏计）；mirror installDeconLlmCoreProduction 先例。
    installUsageMeteringProduction();
    // MR-1 S1：ToolExecutionGateway shell 服务装配——紧邻计量 sink installer（同点并列纪律）；
    // 先于 registerAllIpc / 窗口创建 = 先于任何工具执行。产品缺省 legacy/record；
    // 显式 CLOSURE_/旧 ORISON_ 模式仍由现有解析器选择，off 保持关闭。
    const toolGatewayServices = installToolGatewayShellCore();
    // MR-1 S3–S6：durable runtime 装配（off 档 no-op）——紧随 S1 installer（同 run-frozen
    // 窗口内追加 durable 钩 + run bridge + transcript outbox source）。启动恢复 best-effort
    // fire-and-forget（transcript outbox 补发 + recover 档 planRecovery 呈报；失败留账不阻启动）。
    installDurableGatewayShellCore(toolGatewayServices);
    void runDurableStartupRecovery().catch((err) => {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'durable startup recovery failed (non-fatal)',
      );
    });
    // R5 启动期滚动保留裁剪：过期行删除（读时过滤会让表无界增长）。retention 读侧
    // lenient——preferences 的 usageRetentionDays 经 readUserPreferencesFromDisk 读入并钳回
    // 合法带 [7,730]（缺键/带外 → clamp 默认 90）；prune best-effort（失败不阻启动）。
    try {
      const pruned = pruneExpiredLedger(
        clampUsageRetentionDays(readUserPreferencesFromDisk().usageRetentionDays),
      );
      if (pruned > 0) {
        getLogger().info({ pruned }, 'usage ledger: startup retention prune removed expired rows');
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'usage ledger: startup retention prune failed (non-fatal)',
      );
    }
    // E10.3a（task 09-05，CR-1）：拆解 job 启动对账——kill/崩溃残留的 status='running' 拆解
    // job 翻 paused（可续跑态——pass_state 台账在，用户 start 即重入；否则 startDeconJob 的
    // running no-op 分支会让 AC2 的 IPC 断点路径永远打不开）。进程重启时在途注册表恒空，
    // running 必为残留（mirror reconcileStaleProjectRuns D4 先例）。best-effort。
    try {
      const flipped = reconcileStaleDeconJobsOnStartup();
      if (flipped > 0) {
        getLogger().info({ flipped }, 'decon: stale running jobs reconciled to paused on startup');
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'decon: stale-job startup reconciliation failed (non-fatal)',
      );
    }
    // dogfood R4 F5：蒸馏台账启动对账——蒸馏在途表是纯内存结构，进程重启后恒空，此刻台账
    // 里的非终态行（running/pending）必为上次进程中断的残留（kill/崩溃/强退都跳不过管线
    // finally 释放）。decon 同款纪律：decon 有断点续跑翻 paused；蒸馏无续跑语义 → 翻
    // failed + 中断 note（UI 徽章回落失败态，craft 页重跑入口天然可用）。时序在
    // registerAllIpc 之前——UI 首次读台账（craft:distill-status）必见对账后真相。
    // best-effort（失败不阻启动）。
    try {
      const closed = closeStaleRunningDistills();
      if (closed > 0) {
        getLogger().info(
          { closed },
          'craft distill: stale non-terminal ledgers reconciled to failed on startup',
        );
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'craft distill: startup ledger reconciliation failed (non-fatal)',
      );
    }
    try {
      const reconciled = reconcileAllStaleDeepInquiryWorkOnStartup();
      if (reconciled.reconciledRuns > 0 || reconciled.reconciledReadingSessions > 0) {
        getLogger().info(
          reconciled,
          'deep inquiry: stale running work reconciled to interrupted on startup',
        );
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'deep inquiry: startup reconciliation failed (non-fatal)',
      );
    }
    // App-wide proxy is initialized right after setProtocolFetch(systemFetch) via initAppProxyManager().
    // Story 10.1 Wave C：材料分章 LLM 兜底内核装配（watcher 链上的 ingestMaterial 在启动扫描
    // 期即可能触发兜底——先装后扫）。每调用现解析（档位/配置即时生效），安装期零副作用。
    installMaterialLLMCoreProduction();
    // E10.2b（task 09-05）W3：蒸馏管线 LLM 内核装配（materialLLMCore 同型——先装后用；蒸馏由
    // 用户触发非启动扫描，装配点在 registerAllIpc 之前即满足时序，与材料内核并列置此收口）。
    installCraftDistillLlmCoreProduction();
    // E10.3a（task 09-05）W2：拆解管线 LLM 内核装配（同上先装后用——拆解由用户触发，装配点在
    // registerAllIpc 之前即满足时序；温度随档契约见 deconLlmCore.ts）。
    installDeconLlmCoreProduction();
    setDocSummaryNativeRouter(routeNativeDocSummaryForProject);
    // 子4 agy MCP 工具桥（W4）：桥内核装配（model-protocols bridgeTurn 内核注入——假宿
    // 四件套 + 管道注册表 + 桥会话池）+ 生产单例登记。时序：先于 registerAllIpc（agentIpc
    // 的桥 seam 注入经单例取注册表）且先于任何桥 turn。
    // CR-10（子4 CR 批）：装配失败降级桥 off（生产单例保持 undefined——turn 入口响亮拒、
    // lane resolver 未注入回纯文本），**不得断 whenReady 链**（IPC/窗口创建不得被桥拖死）。
    try {
      const agyBridgeRegistry = installShellAgyBridgeCore();
      setProductionAgyBridgeRuntime(agyBridgeRegistry);
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'agy-bridge core install failed — bridge disabled for this run (non-fatal)',
      );
    }
    // 名形、mtime 和 marker pid 不能证明目录归本应用所有。暂停两条旧启动清扫，
    // 未证明归属的残留保留；正常会话/认证 lease 的退出清理仍按各自边界执行。
    // 恢复自动清扫前必须提供独立的创建/所有权见证，不能收编未知目录。
    getLogger().info(
      { cleanupPolicy: 'retain-unproved-startup-directories' },
      'legacy AGY startup sweeps deferred until directory ownership is proved',
    );
    // 09-25 工作区通道切换（R6/AC5）：α 时代写进用户真实全局的遗留注入文件一次性清理
    //（验 Closure 尾标记才删；外来同名不动 + warn；幂等——缺失静默）。替换旧启动对账
    //（工作区注入构造上恒 current，无版本对账面）。同步毫秒级小文件 IO。best-effort——
    // 失败不阻启动（新通道零全局写入，遗留文件仅卫生/可见性问题）。
    try {
      migrateLegacyGlobalTextAgentProduction();
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'agy-text-agent: legacy global file migration failed (non-fatal)',
      );
    }
    // Wave A1/A2（M-P0-04）：启动期自动无感清洗老用户 `~/.orison/studio-preferences.json`
    // 与活跃 `studio-preferences.json` 明文凭据残留（统一迁入 StrictSecretVault）。best-effort。
    try {
      const scrubResult = scrubLegacyStudioPreferencesOnStartup();
      if (scrubResult.scrubbedFiles.length > 0) {
        getLogger().info(
          {
            scrubbedFileCount: scrubResult.scrubbedFiles.length,
            migratedFields: scrubResult.migratedFields,
          },
          'studio preferences: legacy plaintext credentials scrubbed on startup',
        );
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'studio preferences: startup legacy plaintext scrub failed (non-fatal)',
      );
    }
    // Story 2.1: scan the global craft KB (~/.orison/craft-kb/ + bundled seeds) and
    // incrementally reindex new/changed docs into closure_craft_* on startup. Fire-
    // and-forget: craft reindex does async embeds (slow), must not block app launch.
    // Best-effort: per-doc failures are logged + skipped inside the scan.
    //
    // dogfood #39 (T2 Batch C1): chain the embedding-index reconcile AFTER the craft
    // scan — a previous model-change rebuild that failed (dim probe 失败 left-as-is)
    // left the vector arm silently FTS-only; the reconcile re-detects the mismatch at
    // every startup and re-runs the rebuild sweep, replacing the luck-based
    // "next model change" self-heal. Chained (not parallel) so the two startup embed
    // passes stay serialized; equally fire-and-forget + best-effort.
    //
    // 🔑 CR-005（BMad 2026-09-02）：全局材料车道 backfill + watcher 排在本链**末尾**串行——
    // craft 扫描的 vec dim-swap（ensureCraftVecDim 对 closure_craft_vec 的 DROP+reCREATE）与
    // 材料全局车道 INSERT 是跨 await 的两条异步链：并行时 dim-swap 窗口期（表已 DROP 未重建/
    // 旧维表）落材料 craft_vec 行 = 旧维污染或直接失败。better-sqlite3 单连接同步不救跨链交错
    // （同步语句在两条 async 链间仍会交错执行），故把材料 backfill/watcher 排进同一条 promise
    // 链消竞态（每段 catch 后恢复，后续段照跑——单段失败不阻断整链）。watcher 也压后：其事件
    // 链（registerMaterial → INSERT）与 dim-swap 同竞态面。仍 fire-and-forget：craft 全量
    // embed 慢，不阻窗口创建（mirror 原注释语义）。
    registerAllIpc();
    // Restore embedding provider settings non-blockingly so vector integration is configured,
    // while deferring heavy cold-start Craft KB / embedding reconcile / global material sweeps
    // until first window ready +8s AND no active project Stage 1/2A hydration (#228).
    const embeddingStartupReady = Promise.resolve()
      .then(() => embeddingSettings?.restoreStartup())
      .catch((err) => {
        getLogger().warn(
          { err },
          'embedding provider startup restoration failed; indexes remain pending',
        );
      });
    startCraftKbWatcher();
    mineruStartup = installMainMineruRuntime().catch((err) => {
      getLogger().warn({ err }, 'MinerU installation unavailable');
    });
    // Keep the startup flight for quit/restore; optional parser preparation
    // must not gate the first application window.
    if (physicalQuitStarted) return;
    const focusApp = typeof app.focus === 'function' ? () => app.focus() : undefined;
    setApplicationMenuCallbacks(
      createAppMenuCallbacks({
        getMainWindow,
        createWindow,
        focusApp,
        canRecreateWindow: () =>
          !shutdownCoordinator.isQuitStarted() &&
          !macosLifecycle.isQuitting() &&
          !smokeMode &&
          !backgroundWindow,
      }),
    );
    try {
      applyApplicationMenu({ locale: readUserPreferencesFromDisk().locale, isDev });
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'application menu initialization failed (non-fatal)',
      );
    }
    macosExternalOpen.setWindowRequester(() => {
      if (
        !shutdownCoordinator.isQuitStarted() &&
        !macosLifecycle.isQuitting() &&
        !smokeMode &&
        !backgroundWindow
      )
        createWindow();
    });
    detachPowerMonitorBridge = attachPowerMonitorBridge({ getMainWindow });
    createWindow();
    trayManager.initialize();
    scheduleDeferredColdStartGlobalSweeps(embeddingStartupReady);

    app.on('activate', () => {
      macosLifecycle.handleActivate({
        isShutdownStarted: () => shutdownCoordinator.isQuitStarted(),
        isBackgroundOrSmoke: smokeMode || backgroundWindow,
        getMainWindow,
        getAllWindowCount: () =>
          typeof BrowserWindow.getAllWindows === 'function'
            ? BrowserWindow.getAllWindows().length
            : mainWindow
              ? 1
              : 0,
        createWindow,
        focusApp,
      });
    });
  })
  .catch((error) => {
    recordSafeStartupFailure('startup');
    // Preserve the existing global rejection handling and startup/exit semantics.
    throw error;
  });

export function focusMainWindowOnSecondInstance(
  win: Pick<
    BrowserWindow,
    'isDestroyed' | 'isMinimized' | 'restore' | 'show' | 'focus'
  > | null = getMainWindow(),
): boolean {
  return (
    macosLifecycle.handleSecondInstance({
      isShutdownStarted: () => shutdownCoordinator.isQuitStarted(),
      isBackgroundOrSmoke: smokeMode || readNamespaceEnvironment('BACKGROUND_WINDOW') === '1',
      getMainWindow: () => win,
      createWindow,
      focusApp: typeof app.focus === 'function' ? () => app.focus() : undefined,
    }) !== 'ignored'
  );
}
app.on('before-quit', () => {
  macosLifecycle.markBeforeQuit();
});
app.on('second-instance', () => {
  focusMainWindowOnSecondInstance();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !shutdownCoordinator.isQuitStarted()) app.quit();
});

const COLD_START_SWEEP_DELAY_MS = 8_000;
const COLD_START_HYDRATION_RETRY_MS = 2_000;
let coldStartSweepTimer: ReturnType<typeof setTimeout> | null = null;
let coldStartSweepsDispatched = false;

function scheduleDeferredColdStartGlobalSweeps(embeddingStartupReady: Promise<unknown>): void {
  if (physicalQuitStarted || coldStartSweepsDispatched || coldStartSweepAbort.signal.aborted)
    return;

  const armSweepAfterDelay = (delayMs: number) => {
    if (physicalQuitStarted || coldStartSweepsDispatched || coldStartSweepAbort.signal.aborted)
      return;
    if (coldStartSweepTimer !== null) {
      clearTimeout(coldStartSweepTimer);
      coldStartSweepTimer = null;
    }
    const timer = setTimeout(() => {
      coldStartSweepTimer = null;
      if (physicalQuitStarted || coldStartSweepsDispatched || coldStartSweepAbort.signal.aborted)
        return;
      if (isAnyProjectHydratingCriticalStage()) {
        armSweepAfterDelay(COLD_START_HYDRATION_RETRY_MS);
        return;
      }
      coldStartSweepsDispatched = true;
      const signal = coldStartSweepAbort.signal;
      void embeddingStartupReady
        .then(() => {
          if (physicalQuitStarted || signal.aborted) return;
          // Unified gated startup reconcile covers craft-kb + registered works inside
          // embeddingSweepGate so UI immediately observes `sweepInflight: true` without
          // an un-gated pre-scan stalling before reconcile starts.
          return reconcileEmbeddingIndexOnStartup(signal);
        })
        .catch((err) => {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err) },
            'embedding index startup reconcile failed - continuing',
          );
        })
        .then(() => {
          if (physicalQuitStarted || signal.aborted) return;
          return backfillGlobalMaterials();
        })
        .catch((err) => {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err) },
            'material global-lane startup backfill failed - continuing',
          );
        })
        .then(() => {
          if (physicalQuitStarted || signal.aborted) return;
          startGlobalMaterialWatcher();
        })
        .catch((err) =>
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err) },
            'global material watcher remains unavailable',
          ),
        );
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    coldStartSweepTimer = timer;
  };

  const win = getMainWindow();
  if (
    win &&
    (typeof win.isDestroyed !== 'function' || !win.isDestroyed()) &&
    win.webContents &&
    (typeof win.webContents.isDestroyed !== 'function' || !win.webContents.isDestroyed()) &&
    typeof win.webContents.isLoading === 'function' &&
    win.webContents.isLoading()
  ) {
    win.webContents.once('did-finish-load', () => {
      armSweepAfterDelay(COLD_START_SWEEP_DELAY_MS);
    });
    // Fallback if did-finish-load was missed or delayed abnormally.
    armSweepAfterDelay(COLD_START_SWEEP_DELAY_MS + 4_000);
  } else {
    armSweepAfterDelay(COLD_START_SWEEP_DELAY_MS);
  }
}

// Release native hosts, local models, watchers, agent session SQLite indexes, and the
// registry SQLite handle through a single testable four-phase shutdown coordinator.
let physicalQuitStarted = false;
const drainAndCloseAllDeepInquiry = async (budgetMs: number): Promise<void> => {
  try {
    const [ig, re] = await Promise.all([
      import('./runtime/deepInquiry/inquiryGraphV20'),
      import('./runtime/deepInquiry/readingEngine'),
    ]);
    await Promise.allSettled([
      ig.stopAndDrainAllInquiryRuns?.(budgetMs),
      re.stopAndDrainAllReadingSessions?.(budgetMs),
    ]);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'drainAllDeepInquiry on quit failed',
    );
  }
  try {
    closeAllDeepInquiryStores();
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'closeAllDeepInquiryStores on quit failed',
    );
  }
};
const closeAllAgentSessionDbsBestEffort = (): void => {
  const closeAll = readOptionalModuleExport(
    () => (desktopAgentHostSeams as { closeAllDbs?: () => void }).closeAllDbs,
  );
  if (typeof closeAll === 'function') closeAll();
};
const closeRegistryDbsBestEffort = (): void => {
  const c = readOptionalModuleExport(() => (dbMod as { closeAllDbs?: () => void }).closeAllDbs);
  if (typeof c === 'function') {
    c();
    return;
  }
  readOptionalModuleExport(() => (dbMod as { closeDb?: () => void }).closeDb)?.();
};
const forceKillRemainingProcessesBestEffort = async (): Promise<void> => {
  const safeSync = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* best-effort */
    }
  };
  safeSync(() => disposeAgyBridgeRuntime());
  safeSync(() => getProductionAgyBridgeRegistry()?.disposeAll());
  await Promise.allSettled([
    Promise.resolve().then(() => drainAndCloseAllDeepInquiry(300)),
    Promise.resolve().then(() => disposeAntigravityAcpHostPool()),
    Promise.resolve().then(() => browserResearchHost.closeAll()),
    Promise.resolve().then(() => stopManagedResearchEngine()),
    Promise.resolve().then(() => shutdownTavernCompatRuntime()),
    Promise.resolve().then(() => h2oResourceService?.close()),
    Promise.resolve().then(() => rerankerResources?.close()),
  ]);
  await activeChildGroups.forceKillAll({ graceMs: 300, forceKillWaitMs: 200 });
};
const shutdownCoordinator = createMainShutdownCoordinator({
  graceBudgetMs: AGY_BRIDGE_QUIT_GRACE_MS,
  backupFlushBudgetMs: AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS,
  logger: {
    info: (objOrMsg: unknown, msg?: string) => {
      const log = getLogger();
      if (msg !== undefined) log.info(objOrMsg as Record<string, unknown>, msg);
      else log.info(objOrMsg as string);
    },
    warn: (objOrMsg: unknown, msg?: string) => {
      const log = getLogger();
      if (msg !== undefined) log.warn(objOrMsg as Record<string, unknown>, msg);
      else log.warn(objOrMsg as string);
    },
    error: (objOrMsg: unknown, msg?: string) => {
      const log = getLogger();
      if (msg !== undefined) log.error(objOrMsg as Record<string, unknown>, msg);
      else log.error(objOrMsg as string);
    },
  },
  stopObservability,
  onBeginQuitDrain: () => {
    physicalQuitStarted = true;
    stopMainMemoryTrimMaintenance();
    trayManager.destroy();
    detachPowerMonitorBridge?.();
    detachPowerMonitorBridge = undefined;
    detachExternalOpenAppListeners();
    void shutdownAppProxy();
    if (coldStartSweepTimer !== null) {
      clearTimeout(coldStartSweepTimer);
      coldStartSweepTimer = null;
    }
    // M-P3-03: cooperatively abort any in-flight 8s deferred vector rebuild immediately on quit.
    coldStartSweepAbort.abort(new Error('app-quit'));
    cancelAllProjectOpenSessions('app-quit');
    localLlamaStartupAbort.abort(new Error('local-llama-main-quit'));
    const clearVectorColdStart = readOptionalModuleExport(
      () => vectorIntegrationMod.setVectorIntegrationColdStartHook,
    );
    if (typeof clearVectorColdStart === 'function') {
      clearVectorColdStart(undefined);
    }
    sdkNwmIpcOff?.();
    sdkNwmIpcOff = undefined;
    sdkNwmEmbeddingOff?.();
    sdkNwmEmbeddingOff = undefined;
    atlasSyncConflictInboxIpcOff?.();
    atlasSyncConflictInboxIpcOff = undefined;
    atlasEcosystemIpcOff?.();
    atlasEcosystemIpcOff = undefined;
    worldSimV2IpcOff?.();
    worldSimV2IpcOff = undefined;
    visualDirectorIpcOff?.();
    visualDirectorIpcOff = undefined;
    craftKbAndPresetHubIpcOff?.();
    craftKbAndPresetHubIpcOff = undefined;
    cocreationKernelIpcOff?.();
    cocreationKernelIpcOff = undefined;
    mineruStartupAbort.abort(new Error('mineru-main-quit'));
    stopVectorIntegrationAdmission();
    embeddingSettings?.stopAdmission();
  },
  sealMineruInstallation: () => {
    mineruInstallation?.seal();
  },
  startNativeParseDrain: async () => {
    const failures: unknown[] = [];
    try {
      if (mineruRestore) await mineruRestore;
    } catch (error) {
      failures.push(error);
    }
    try {
      await drainMainDocumentParseIntake();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, 'mineru-main-native-drain-incomplete');
  },
  awaitMineruStartup: () => mineruStartup,
  startSdkNwmDrain: () => sdkNwmApplication?.close(),
  retireMineruInstallation: async (nativeDrain) => {
    const installation = mineruInstallation;
    if (installation) await installation.retire(nativeDrain);
    else await nativeDrain;
  },
  getMineruMaintenanceFailure: () => mineruMaintenanceFailure,
  startLlamaDrain: async () => {
    try {
      await localLlamaStartup;
    } catch {
      /* Best-effort startup recovery sweep. */
    }
  },
  disposeRerankerResourcesIpc: () => {
    const dispose = rerankerResourcesIpcOff;
    rerankerResourcesIpcOff = undefined;
    dispose?.();
  },
  disposeLocalLlamaResourcesIpc: () => {
    const dispose = localLlamaResourcesIpcOff;
    localLlamaResourcesIpcOff = undefined;
    dispose?.();
  },
  closeH2oResourceService: async () => {
    await h2oResourceService?.close();
  },
  closeRerankerResources: async () => {
    await rerankerResources?.close();
  },
  prepareEmbeddingQuit: async () => {
    await embeddingSettings?.prepareQuit();
  },
  closeBrowserResearchHosts: async () => {
    await Promise.allSettled([
      browserResearchHost.closeAll(),
      stopManagedResearchEngine(),
      shutdownTavernCompatRuntime(),
    ]);
  },
  closeAllDialogueHosts: () => {
    const dialogue = closeAllDialogueHosts();
    const inquiry = drainAndCloseAllDeepInquiry(1_500);
    return Promise.allSettled([dialogue, inquiry]).then(([d]) => {
      if (d.status === 'rejected') throw d.reason;
    });
  },
  disposeAntigravityAcpHostPool: async () => {
    await disposeAntigravityAcpHostPool();
  },
  closeChatGPTAuth: async () => {
    await chatGPTAuth?.close();
  },
  disposeOpenRouterIpc: () => {
    const dispose = openRouterIpcOff;
    openRouterIpcOff = undefined;
    dispose?.();
  },
  cancelOpenRouterSignIn: async () => {
    await openRouterService?.cancelSignIn();
  },
  stopSyncWatchersAndRuntimes: () => {
    const bestEffort = (label: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err) },
          `${label} on quit failed`,
        );
      }
    };
    bestEffort('unwatchProject', () => {
      const unwatch = readOptionalModuleExport(() => projectWatcherMod.unwatchProject);
      if (typeof unwatch === 'function') unwatch();
    });
    bestEffort('stopCraftKbWatcher', () => stopCraftKbWatcher());
    bestEffort('stopAssetCardsWatcher', () => stopAssetCardsWatcher());
    bestEffort('stopSettingMdWatcher', () => stopSettingMdWatcher());
    bestEffort('stopChapterChunkWatcher', () => stopChapterChunkWatcher());
    bestEffort('stopGlobalMaterialWatcher', () => stopGlobalMaterialWatcher());
    bestEffort('stopProjectMaterialWatcher', () => stopProjectMaterialWatcher());
    bestEffort('disposeAgyBridgeRuntime', () => disposeAgyBridgeRuntime());
    bestEffort('agy-bridge registry disposeAll', () =>
      getProductionAgyBridgeRegistry()?.disposeAll(),
    );
    bestEffort('stopDurableRuntimeAdmission', () => stopDurableRuntimeAdmission());
  },
  closeVectorIntegration: (onBeforeClose) => closeVectorIntegration(onBeforeClose),
  stopGlobalMaterialWatcher,
  sealGlobalMaterialResources: sealGlobalMaterialResourcesForMaintenance,
  closeAllGlobalMaterialOwners,
  finishEmbeddingQuit: async () => {
    await embeddingSettings?.finishQuit();
  },
  disposeDerivedIndexBus: async () => {
    if (
      typeof readOptionalModuleExport(
        () => (dbMod as { registerManagedDbCloser?: unknown }).registerManagedDbCloser,
      ) === 'function'
    )
      await (await import('./db/derivedIndexBus')).disposeDerivedIndexBus();
  },
  disposeComputeWorker: async () => {
    const mod = await import('./workers/computeWorkerClient');
    if (mod.hasActiveClosureComputeWorker()) await mod.disposeClosureComputeWorker(1_500);
  },
  disposeVisualPipeline: async () => {
    if (typeof disposeSharedVisualPipelineService === 'function')
      await disposeSharedVisualPipelineService(1_500);
  },
  hasBackupPendingWork: hasBackupSchedulerPendingWork,
  flushBackupsWithBudget: flushAllForQuitWithBudget,
  wasAgyBridgeUsed,
  disposeAllSessionTranscriptSinks,
  closeDurableGatewayOnQuit,
  closeAllAgentSessionDbs: closeAllAgentSessionDbsBestEffort,
  isRegistryDbOpen: () => {
    const isOpenFn = readOptionalModuleExport(
      () => (dbMod as { isDbOpen?: () => boolean }).isDbOpen,
    );
    return typeof isOpenFn === 'function' ? isOpenFn() : false;
  },
  purgeShowcaseGlobalSqliteData: () => {
    const purgeFn = readOptionalModuleExport(
      () => showcaseSandboxIpc.purgeShowcaseGlobalSqliteData,
    );
    if (typeof purgeFn === 'function') purgeFn({ skipIfDbClosed: true });
  },
  clearEphemeralShowcaseProject: () => {
    const clearFn = readOptionalModuleExport(() => projectRepository.clearEphemeralShowcaseProject);
    if (typeof clearFn === 'function') clearFn();
  },
  closeRegistryDb: closeRegistryDbsBestEffort,
  closeDesktopLogs,
  forceKillRemainingProcesses: forceKillRemainingProcessesBestEffort,
  requestAppQuit: () => app.quit(),
  exitApp: (code: number) => app.exit(code),
});
const uninstallPosixSignals =
  !process.env.VITEST && process.env.NODE_ENV !== 'test'
    ? installPosixSignalHandlers({
        graceBudgetMs: AGY_BRIDGE_QUIT_GRACE_MS,
        logger: {
          info: (obj, msg) => getLogger().info(obj, msg),
          warn: (obj, msg) => getLogger().warn(obj, msg),
        },
        requestAppQuit: () => app.quit(),
        forceKillProcesses: forceKillRemainingProcessesBestEffort,
        closeAllDbs: () => {
          closeAllAgentSessionDbsBestEffort();
          closeRegistryDbsBestEffort();
        },
        exitApp: (code: number) => app.exit(code),
      })
    : () => {};
app.on('quit', () => {
  trayManager.destroy();
  uninstallPosixSignals();
  shutdownCoordinator.handleQuitEvent();
});
app.on('will-quit', (event) => {
  shutdownCoordinator.handleWillQuit(event);
});
