/**
 * `@closure/shared-contracts` browser/renderer condition entry.
 *
 * Re-exports ONLY renderer-consumed runtime symbols + full erased types so the
 * Electron renderer bundle never evaluates server/agent-only Zod schemas or
 * Node-oriented modules (`workflow-sync`, `world-state`, `chapter-chain-artifacts`,
 * `unified-retrieval`, `generation`, `compile-report`, etc.) at boot.
 */

export * from './contracts/onboarding';
export * from './contracts/project-meta';
export type * from './contracts/project';
export * from './contracts/project-parse';
export * from './contracts/user-preferences';
export * from './contracts/material-style-constants';
export * from './contracts/observability-constants';
export type {
  AtlasWorkspaceApi,
  AtlasWorkspaceSession,
  AtlasWorkspaceCall,
  AtlasSessionCall,
  AtlasAuthorRead,
  AtlasAuthorRequest,
  AtlasAuthorDelivery,
  AtlasGenerationRequest,
  AtlasGenerationDelivery,
  AtlasSourceNavigationSelector,
  AtlasSourceNavigationResult,
  AtlasBindingLocator,
  AtlasBindingChoice,
  AtlasBindingPage,
  AtlasEntryTarget,
  AtlasEntryMatch,
  AtlasEntryResolution,
  AtlasHorizonMember,
  AtlasTimeMember,
  AtlasViewpointMember,
  AtlasContextOptions,
  AtlasContextSelection,
  AtlasSelectedRead,
  AtlasSelectedCall,
  AtlasQualifiedPage,
  AtlasQualifiedQuery,
  AtlasQualifiedScene,
  AtlasFileSaveResult,
  AtlasFilePreview,
  AtlasManagedImage,
} from './contracts/atlas-workspace';
export type * from './contracts/chatgpt';
export type * from './contracts/project-patch';
export type * from './contracts/tasks';
export * from './contracts/creativeFields/fieldMetadata';
export * from './contracts/creativeFields/plotRulerPresetsSpecAndResolver';
export * from './contracts/creativeFields/creativeBriefAndWorld';
export * from './contracts/creativeFields/outlineV2SchemaAndHelpers';
export * from './contracts/creativeFields/episodeActions';
export * from './contracts/creativeFields/outlineAndEpisodeActions';
export * from './contracts/creativeFields/promiseRegistry';
export * from './contracts/creativeFields/promiseActions';
export * from './contracts/creativeFields/curvesAndInfoRelease';
export * from './contracts/creativeFields/assetCardDomainFields';
export * from './contracts/creativeFields/assetCardWorldFields';
export * from './contracts/creativeFields/assetCardUnionSchema';
export * from './contracts/creativeFields/assetCardLockGuard';
export * from './contracts/creativeFields/assetCardActions';
export * from './contracts/creativeFields/characterTierCompleteness';
export * from './contracts/creativeFields/relationshipGraph';
export * from './contracts/creativeFields/sceneGraph';
export * from './contracts/literaryTime';
export * from './contracts/narrativeAccessors';
export * from './contracts/promiseUnified';
export * from './contracts/curveResolver';
export * from './contracts/scene-graph-analytics';
export * from './contracts/narrative-time';
export {
  scenePlanTimeQuerySchema,
  parseScenePlanTimeQuery,
} from './contracts/narrative-time/scene-plan-query-contract';
export type {
  ScenePlanTimeQuery,
  ScenePlanTimeQuestion,
  ScenePlanTimeEndpoint,
} from './contracts/narrative-time/scene-plan-query-contract';
export {
  queryScenePlanTime,
  serializeScenePlanTimeQueryOutput,
} from './contracts/narrative-time/scene-plan-query';
export type {
  ScenePlanTimeAnswer,
  ScenePlanTimeQueryResult,
  EffectiveAuthorTimeEndpoint,
  EffectiveAuthorPlanTiming,
} from './contracts/narrative-time/scene-plan-query';
export type * from './contracts/atomic-edit';
export * from './contracts/pattern-seeds';
export * from './contracts/narrative-enums';
export type * from './contracts/agent-contract';
export type * from './contracts/workflow-sync';
export type * from './contracts/memory-tags';
export type * from './contracts/story-memory';
export type * from './contracts/novel-orchestration';
export type * from './contracts/generation';
export * from './contracts/modelRetry';
export type * from './contracts/runPhase';
export * from './contracts/usage';
export * from './contracts/model';
export * from './contracts/modelTimeoutPolicy';
export * from './contracts/local-model';
export * from './contracts/enhancedGeneration';
export * from './contracts/tavernNovelizerConstants';
export * from './contracts/tavernTrackBindingHelpers';
export * from './contracts/tavernBindingResolver';
export type * from './contracts/tavernCompat';
export * from './contracts/contentRating';
export * from './contracts/effective-rating-track';
export * from './contracts/decision';
export * from './contracts/decisionRouting';
export * from './contracts/openrouter';
export * from './contracts/local-llama-resources';
export * from './contracts/google';
export type * from './contracts/closure-retrieval';
export type * from './contracts/chapter-chunking';
export type * from './contracts/chapter-splitting';
export * from './contracts/material';
export type * from './contracts/subtitle-parsing';
export * from './contracts/media-evidence';
export type * from './contracts/native-cue-artifact';
export type * from './contracts/closure-craft-retrieval';
export * from './contracts/closure-craft-card';
export type * from './contracts/closure-craft-distill';
export type * from './contracts/closure-index';
export type * from './contracts/closure-mention';
export * from './contracts/closure-decon';
export * from './contracts/style-exemplars-constants';
export type * from './contracts/style-exemplars';
export type * from './contracts/retrieval-eval';
export type * from './contracts/cast-declaration';
export type * from './contracts/catalog';
export * from './contracts/craft-type-vocab';
export * from './contracts/genre-taxonomy';
export * from './contracts/setting-prefix';
export type * from './contracts/setting-gate-rules';
export type * from './contracts/setting-assembly';
export type * from './contracts/setting-coverage';
export * from './contracts/setting-md-edit';
export type * from './contracts/style-stats';
export type * from './contracts/chapter-brief';
export type * from './contracts/story-decision';
export type * from './contracts/chapter-chain-artifacts';
export * from './contracts/chapter-review-presentation';
export * from './contracts/chapter-integration';
export * from './contracts/read-context';
export * from './contracts/chapter-ordering';
export * from './contracts/chapter-frontmatter';
export * from './contracts/manuscript-export';
export type * from './contracts/stylometry';
export * from './contracts/wordbanks';
export type * from './contracts/world-state';
export type * from './contracts/ripple-source-impact';
export * from './contracts/world-state-reduce';
export type * from './contracts/arc-registry';
export type * from './contracts/cognition';
export * from './contracts/emotion-verify';
export type * from './contracts/pacing-breath';
export type * from './contracts/foreshadow-migration';
export type * from './contracts/arc-coverage';
export type * from './contracts/pipeline-stage';
export type * from './contracts/author-profile';
export * from './contracts/completeness-candidates';
export * from './contracts/attachment';
export type * from './contracts/revision-intent';
export type * from './contracts/passage-splice';
export * from './contracts/revision-guard-l1';
export type * from './contracts/revision-guard';
export type * from './contracts/feedback-ledger';
export type * from './contracts/ripple-impact';
export * from './contracts/batch-runs';
export * from './contracts/research';
export * from './contracts/research-brief';
export type * from './contracts/compile-report';
export type * from './contracts/storytime-drift';
export type * from './contracts/as-of-invariants';
export type * from './contracts/lint';
export type * from './contracts/world-panel';
export type * from './contracts/toolGateway';
export type * from './contracts/durableRuntime';
export type * from './contracts/piDurablePorts';
export * from './contracts/piDialoguePorts';
export * from './contracts/toolEffectPolicy';
export type * from './contracts/agentMessagePresentation';
export type * from './contracts/researchBridge';
export type * from './contracts/researchActivity';
export type * from './contracts/researchDomain';
export type * from './contracts/researchMaterial';
export type * from './contracts/researchReport';
export type * from './contracts/researchAuthorApplication';
export type * from './contracts/researchProducer';
export type * from './contracts/mcpEntry';
export * from './contracts/scene-plan-ui';
export type * from './ipc';
export type * from './ipc/channelRegistry';
export type * from './ipc/desktopApi05x';
export type * from './contracts/model-capability-probe';
export * from './contracts/cliBridge';
export * from './contracts/codex-login';
export type * from './config-yaml';
export * from './model-registry';
export * from './model-thinking-profiles';
export * from './contracts/workbench';
export * from './contracts/read-context-question';
export type * from './contracts/read-evidence';
export * from './contracts/workbench-task-view';
export * from './contracts/workbench-discussion';
export type { sourceRefSchema } from './contracts/project';
export { sourceRefSchema as sourceLifecycleRefSchema } from './contracts/source-lifecycle';
export * from './contracts/source-lifecycle';
export * from './contracts/source-lifecycle-ui';
export * from './contracts/workbench-source-update';
export * from './contracts/source-update-ui';
export type * from './contracts/source-update-axis-usage';
export * from './contracts/source-update-catalog';
export * from './contracts/git-restore';
export * from './contracts/scene-graph-structure';
export * from './contracts/promise-projection';
export type * from './contracts/source-bound-annotations';
export type {
  PiNativeGlobalMaterialBinding,
  PiNativeGlobalMaterialScope,
} from './contracts/nativeGlobalMaterialOwner';
export type * from './contracts/local-embedding';
export * from './contracts/document-parse';
export type * from './contracts/local-reranker-resources';
export type * from './contracts/native-research-manifest';
export * from './contracts/workspace-paths';
export type * from './paths/xdgUserDirs';
export type * from './contracts/image-operation';
export type * from './contracts/character-graph';
export type * from './contracts/character-graph-bridge';
export * from './contracts/card-temporal-state';
export type * from './contracts/atlas-sync-review';
export type { AtlasBindingTargetInput, AtlasBindingTargetKind } from './atlas/bindingTargetId';
export type * from './contracts/spatial-world-issue';
export type * from './contracts/sdk-nwm-runtime';
export type * from './contracts/sdk-nwm-settings';
export * from './contracts/narrative-domain';
export type * from './contracts/narrative-state';
export * from './contracts/narrative-read-usage';
export type * from './contracts/agent-resumability';
export * from './contracts/deepInquiry';
export type * from './contracts/deepInquiryBranch';
export type * from './contracts/readingDag';
export type * from './contracts/toolArgumentCoercion';
export type * from './contracts/observability';
export type * from './contracts/runtimeIncident';
export const RUNTIME_INCIDENT_SUMMARY_MAX_BYTES = 1500 as const;
export const MAX_AUTO_RESUME_ATTEMPTS = 1 as const;
export * from './contracts/enhanced-generation-runtime';
export * from './contracts/world-guardrail-presets';
export * from './contracts/writing-rules';
export * from './contracts/episode-batch-review';
export * from './contracts/leader-persona';
export type * from './contracts/read-tools';
export type * from './contracts/world-sim-precheck';
export * from './contracts/world-sim-v2';
export type * from './contracts/unified-retrieval';
export * from './contracts/world-custom-tables';
export type * from './contracts/world-custom-tables-shorthand';
export type * from './contracts/pre-write-valve';
export type * from './contracts/safe-delete';
export * from './contracts/card-schema';
export * from './contracts/card-stage-resolver';
export * from './contracts/visual-studio-constants';
export type * from './contracts/image-studio';
export * from './contracts/visual-operation';
export type * from './contracts/visual-recipe';
export type * from './contracts/canon-evidence';
export type * from './contracts/prompt-codex';
export type * from './contracts/publish';
export * from './contracts/visual-director';
export type * from './utils/novelAiStealthPng';
export type * from './utils/dirtyMarkupMasker';
export * from './utils/llmJsonExtractor';
export type * from './utils/charThreeWayMerge';
export type * from './utils/pureHelpers';
export * from './utils/wordCount';
export * from './contracts/writing-rules-presets';
export * from './contracts/world-sim-presets';
export * from './atlas/genre-presets';
export * from './contracts/genre-bundles';
export type * from './contracts/preset-hub';
export * from './ipc/cocreationKernelTypes';
export type * from './platform/posixProcess';
export * from './platform/pathNormalization';
export * from './platform/macosJunkFilter';
export * from './contracts/windowTray';
export * from './contracts/agyQuotaSaver';
export type * from './naming/nameAudit';
export type * from './naming/nameGenerator';
export * from './contracts/hindsightMemory';
export * from './contracts/author-taste-constants';
export * from './contracts/authorial-governance-constants';
export * from './contracts/macro-review-constants';
export * from './contracts/screenwritingBlueprint';
export * from './contracts/character-design-schools';
export * from './contracts/character-pipeline-radar';
export * from './contracts/screenwritingContextCompiler';
export type * from './contracts/chapter-final-landing';
export type * from './contracts/chatgptPlanAccounting';
export type * from './contracts/grounded-beat';
export type * from './contracts/manual-chapter';
export type * from './contracts/promise-author-workspace';
export * from './contracts/workbench-recall';
export type * from './contracts/world-field-evidence';
export type {
  CapabilityDecision,
  CapabilityState,
  ConnectionGateView,
  EffectiveVisualPlan,
  ImageCapability,
  ImageCarrier,
  ImageOperation,
  ImageRefusal,
  ImageRequestNeeds,
  ImageTarget,
  IntervalPreferences,
  QualifiedTarget,
  RecoveryAction as VisualRecoveryAction,
  RecoveryFacts as VisualRecoveryFacts,
  SendWindow,
  VisualChange,
} from './contracts/visual-asset-policy';
export * from './contracts/setting-md-section-lock';
export type * from './contracts/setting-md-surgical-guard';
export type * from './contracts/focused-state-repair';
export type * from './contracts/epistemic-gating';
export type * from './contracts/epistemic-partition';
export type * from './contracts/chapter-swipes';
export type * from './contracts/cloudSyncGit';
export type * from './contracts/cloudSync';
export * from './contracts/conditional-feedback-matcher';
export type * from './contracts/conditional-feedback';
export type * from './contracts/depiction-drift-epistemic';
export * from './contracts/chapter-checkpoint-error-policy';
export * from './contracts/settingGateSummary';
export { FOCUSED_REPAIR_CHANNELS } from './contracts/channels';
export const FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS = 400 as const;
export const FOCUSED_REPAIR_MAX_RETRIES = 1 as const;
export const FOCUSED_REPAIR_MAX_CANDIDATE_OPS = 24 as const;
