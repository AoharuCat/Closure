export {
  MAX_SCRIPT_STORAGE_KEYS,
  MAX_SCRIPT_STORAGE_VALUE_BYTES,
  applySandboxedStorageMutation,
  assertSafeTavernId,
  deriveSafeTavernProjectId,
  type SandboxStorageMutationEvent,
  type ScriptStorageBackend,
} from './storageGuards';

export {
  TAVERN_COMPAT_SUBDIR,
  createTavernAssetStore,
  getDefaultTavernAssetStore,
  type TavernAssetStore,
  type TavernAssetStoreOptions,
} from './assetStore';

export {
  TAVERN_BINDING_FILENAME,
  TAVERN_BINDING_RELATIVE_PATH,
  cloneDefaultTavernBinding,
  deleteProjectTavernBinding,
  readProjectTavernBinding,
  readProjectTavernBindingIfExists,
  resolveProjectTavernBindingPath,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';

export {
  TAVERN_GLOBAL_BINDING_FILENAME,
  _setGlobalTavernBindingPathForTest,
  isProjectTavernArmed,
  readEffectiveTavernBindingForTrack,
  readGlobalTavernBinding,
  resolveGlobalTavernBindingPath,
  writeGlobalTavernBinding,
  type ReadEffectiveTavernBindingForTrackInput,
} from './globalBindingStore';

export {
  DEFAULT_DIAGNOSTIC_RING_CAPACITY,
  createDiagnosticRingBuffer,
  getDefaultDiagnosticRingBuffer,
  type TavernDiagnosticRingBuffer,
} from './diagnosticRingBuffer';

export {
  createDefaultTavernDecisionRunner,
  createDefaultTavernNovelizeTextRunner,
  selectTavernNovelizeModelRef,
  type CreateDefaultTavernDecisionRunnerOptions,
} from './novelizerModelBridge';

export {
  DEFAULT_SMART_COMPILE_FAILURE_COOLDOWN_MS,
  createTavernSmartCompileScheduler,
  type SmartCompileRunResult,
  type SmartCompileScheduleRequest,
  type SmartCompileScheduleResult,
  type TavernSmartCompileScheduler,
  type TavernSmartCompileSchedulerDeps,
} from './smartCompileScheduler';

export {
  executeApplySmartRecommendations,
  executeDryRunPreset,
  type DryRunPresetQueryRequest,
} from './smartAdaptHandlers';
