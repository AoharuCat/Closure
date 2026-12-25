/**
 * Eager core-port wiring and lightweight startup IPC barrel.
 *
 * Triggered in `main/index.ts` `whenReady()` before `registerAllIpc()` so all
 * Partition A (eager) core ports, lightweight standby services, agent/restore
 * holds, and security-critical IPC channels are bound synchronously while
 * keeping `main/index.ts` under Rule 19's static import budget.
 *
 * Heavy feature domains (Partition B) and background sweeps (Partition C) MUST
 * NOT be imported here — they load lazily via `lazyFeatureRegistry.ts` or
 * `idle-after-window` dynamic `import()`.
 */
export {
  registerProjectIpc,
  getSenderWatchedProjectAssociation,
  getSenderWatchedProjectRegistrationIdentity,
} from '../ipc/projectIpc';
export { registerSourceLifecycleIpc } from '../ipc/sourceLifecycleIpc';
export { registerSourceUpdatesIpc } from '../ipc/sourceUpdatesIpc';
export { registerWindowIpc } from '../ipc/windowIpc';
export { registerFieldSyncIpc } from '../ipc/fieldSyncIpc';
export { registerLogIpc } from '../ipc/logIpc';
export { registerUpdateIpc, checkForUpdateOnStartup } from '../ipc/updateIpc';
export { registerModelProviderIpc } from '../ipc/modelProviderIpc';
export { registerModelGatewayIpc } from '../ipc/modelGatewayIpc';
export { registerChatGPTIpc } from '../ipc/chatgptIpc';
export { ChatGPTFault } from '@closure/pi-runtime-host/auth/chatgpt/errors';
export {
  createProductionOpenRouterService,
  type OpenRouterService,
} from '@closure/pi-runtime-host/auth/openrouter/service';
export { createAuthProxyAwareFetch } from '@closure/pi-runtime-host/auth/authProxyFetch';
export { registerOpenRouterIpc } from '../ipc/openrouterIpc';
export {
  getProductionAgyBridgeRegistry,
  installShellAgyBridgeCore,
  setProductionAgyBridgeRuntime,
} from '../ipc/agyBridge';
export { registerAgyBridgeIpc, wasAgyBridgeUsed } from '../ipc/agyBridgeIpc';
export {
  migrateLegacyGlobalTextAgentProduction,
  registerAgyTextAgentIpc,
} from '../ipc/agyTextAgentIpc';
export { installUsageMeteringProduction, registerUsageIpc } from '../ipc/usageIpc';
export { registerTextModelReadinessProbeBridge } from '../ipc/preWriteStyleContextBridge';
export { createProductionEmbeddingSettings } from '../model/embeddingSettingsProduction';
export { createProductionRerankerResources } from '../model/rerankerResourcesProduction';
export { createGlobalMaterialRunBudget } from '@closure/pi-runtime-host/model/globalMaterialRunBudget';
export {
  createH2oResourceService,
  type H2oResourceService,
} from '@closure/pi-runtime-host/model/localLlama/h2oResourceService';
export {
  reclaimStaleLocalLlamaLease,
  resolveLocalLlamaLeasePath,
} from '@closure/pi-runtime-host/model/localLlama/runtimeLease';
export { setOptionalDecisionLocalRuntimeResolver } from '@closure/pi-runtime-host/model/optionalDecisionRunner';
export { registerEmbeddingSettingsIpc } from '../ipc/embeddingSettingsIpc';
export { registerRerankerResourcesIpc } from '../ipc/rerankerResourcesIpc';
export { registerLocalLlamaResourcesIpc } from '../ipc/localLlamaResourcesIpc';
export { setLocalRerankResolver } from '../db/closureRerank';
export { createRerankAssignmentResolver } from '../ipc/rerankAssignmentResolver';
export {
  getDocumentParseIndexResources,
  sealDocumentParseIntake,
  withDocumentParseNativeOwnerOpening,
  type DocumentParseIndexWrite,
  type DocumentParseLifecycleFence,
} from '../research/documentParseService';
export { installToolGatewayShellCore } from '../ipc/toolGatewayInstall';
export { registerAgentIpc } from '../ipc/agentIpc';
export {
  getAgentRuntime,
  isProjectLeaderRunActive,
  sealAgentRunsForRestore,
} from '../ipc/agentIpc/runLeaseRegistry';
export { registerWorkbenchIpc } from '../ipc/workbenchIpc';
export {
  registerGitIpc,
  setRestoreProjectRunChecker,
  setRestoreSourceReconciler,
} from '../ipc/gitIpc';
export {
  createGitBranchSwitchCoordinator,
  createGitRestoreCoordinator,
  type ExecuteGitBranchSwitch,
  type ExecuteGitRestore,
} from '../ipc/gitRestoreCoordinator';
export { reconcileProjectSources } from '../fs/sourceObserver';
export {
  sealProjectWatchersForRestore,
  sealProjectTranscriptsForRestore,
} from '../runtime/restoreResourceHolds';
export {
  sealMaterialResourcesForRestore,
  bindGlobalMaterialOwner,
  sealGlobalMaterialResourcesForMaintenance,
  captureGlobalMaterialOwnerReadWitness,
  readGlobalDocumentParseIndex,
} from '../db/materialIndexer';
export {
  closeAllGlobalMaterialOwners,
  type GlobalMaterialOwnerRuntime,
} from '../runtime/piDurable/globalMaterialOwner';
export * as globalMaterialNative from '../runtime/piDurable/globalMaterialOwner';
export * as globalMaterialLegacyReaders from './globalMaterialLegacyState';
export { disposeAntigravityAcpHostPool } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpHostPool';
export { configureCodeModeResources } from '@closure/pi-runtime-host/runtime/codeMode/resources';
export * as projectWatcherMod from '../fs/projectWatcher';
export { stopAssetCardsWatcher } from '../db/assetCardsWatcher';
export { stopSettingMdWatcher } from '../db/settingMdWatcher';
export { stopChapterChunkWatcher } from '../db/chapterChunkWatcher';
export { stopCraftKbWatcher } from '../db/craftKbWatcher';
export {
  stopGlobalMaterialWatcher,
  stopProjectMaterialWatcher,
} from '../db/materialWatcher';
export { createPolicyProtocolFetch } from '@closure/shell-core/net/llmSystemFetch';
export { initAppProxyManager, shutdownAppProxy } from '@closure/shell-core/net/appProxyManager';
export { loadWindowState, trackWindowState } from '../windowState';
export {
  applyNativeThemeSource,
  rememberAppliedMaterial,
  resolveInitialWindowMaterial,
} from '../windowMaterialRuntime';
export { applyApplicationMenu, setApplicationMenuCallbacks } from '../appMenu';
export { getAppVersion } from '../appVersion';
export { fetchStudioResource } from '../studioProtocol';
export { fetchClosureFile } from '../orisonFileProtocol';
export { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
export { notifyUI } from '@closure/shell-core/core/toolNotify';
export { setDocSummaryNativeRouter } from '@closure/storage-engine/db/docSummaryNativeRoute';
export {
  applyLinuxStartupWmClass,
  attachMaximizedStateBroadcast,
  installPosixSignalHandlers,
  POSIX_SIGNAL_NUMBERS,
  resolveAppIcon,
  resolveSafeDocumentsDir,
} from './linuxWindowAndSignals';
export {
  registerElectronHostPorts,
  resetElectronHostPortsRegistrationForTest,
} from './registerHostPlatform';
export async function ensureLinuxShellEnvHydrated(opts?: { timeoutMs?: number }) {
  const { getHostPlatformAdapter } = await import('@closure/shell-core/platform/adapter');
  return getHostPlatformAdapter().shellEnv.hydrateProcessPath(opts);
}
export { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';

/** Idempotent hook invoked early in `whenReady()` before `registerAllIpc()`. */
export function wireEagerCorePorts(): void {
  // Eager port provider modules self-register on import above.
  // Kept as an explicit call site so startup ordering remains auditable.
}
