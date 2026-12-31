export {
  HINDSIGHT_GLOBAL_DB_FILENAME,
  HINDSIGHT_PROJECT_DB_FILENAME,
  HINDSIGHT_SCHEMA_VERSION,
  HINDSIGHT_TABLE_NAMES,
  initHindsightSchema,
  type HindsightBankKind,
} from './schema';

export {
  acquireGlobalHindsightDbForRead,
  acquireProjectHindsightDbForRead,
  closeAllHindsightDbs,
  closeGlobalHindsightDb,
  closeProjectHindsightDb,
  computeSummaryLabel,
  cosineSimilarity,
  decodeMemoryVector,
  dedupeTrimmedStrings,
  estimateTokenCount,
  isGlobalHindsightDbOpen,
  isHindsightVecLoaded,
  isProjectHindsightDbOpen,
  listOpenHindsightDatabasePaths,
  mapDomainToMentalModelKeys,
  markMentalModelsDirty,
  normalizeCanonicalKey,
  openGlobalHindsightDb,
  openProjectHindsightDb,
  resolveGlobalHindsightDbPath,
  resolveProjectHindsightDbPath,
  rowToDirective,
  rowToMemoryLink,
  rowToMemoryUnit,
  rowToMentalModel,
  upsertMemoryVector,
  type HindsightStoreOptions,
} from './store';

export {
  HindsightDualTrackViolationError,
  HindsightLockedConflictError,
  HindsightRetractedTombstoneError,
  isSameScopeConflictTarget,
  normalizeHindsightFingerprint,
  redactSecretsAndPii,
  retainHindsightMemory,
  type RetainMemoryOptions,
} from './retain';

export {
  consolidateUnitsForMentalModel,
  domainsForMentalModelKey,
  promoteHindsightScope,
  type ConsolidatedCluster,
} from './consolidation';

export {
  DEFAULT_MENTAL_MODEL_MAX_TOKENS,
  HARD_MENTAL_MODEL_MAX_TOKENS,
  compileBoundedMentalModelMarkdown,
  promoteScopeAndReflect,
  reflectHindsightMentalModels,
  reflectMentalModelsInDb,
  type ReflectInDbOptions,
} from './reflect';

export {
  normalizePatternSignature,
  recordSelfRevisionLesson,
  type SelfRevisionLessonOptions,
} from './selfEvolution';

export {
  restoreSupersededHindsightMemory,
  retractHindsightMemory,
  type RestoreSupersededOptions,
  type RestoreSupersededResult,
  type RetractOptions,
} from './retractions';

export {
  DEFAULT_COMPILED_OPINIONS_MAX_CHARS,
  HINDSIGHT_RRF_K,
  compileEffectiveAuthorOpinionsBlock,
  recallHindsightMemories,
  type CompileAuthorOpinionsBlockParams,
  type HindsightRecallOptions,
} from './recall';

export {
  migrateHindsightSchemaV1ToV2,
  type HindsightV1ToV2MigrationResult,
} from './migrateV1ToV2';

export {
  createEditDiffTasteThrottleState,
  detectAuthorTasteDialogueSignals,
  evaluateEditDiffTasteSuggestion,
  measureEffectiveEditDiff,
  rejectEditDiffTasteSuggestion,
  resolveDualConservativeTasteRatingScope,
  type DetectedAuthorTasteSignal,
  type EditDiffTasteThrottleState,
  type EvaluateEditDiffTasteInput,
  type EvaluateEditDiffTasteResult,
} from './authorTasteAutoRetain';
