export * from './contracts/onboarding';
export * from './contracts/project-meta';
export * from './contracts/project';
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
export * from './contracts/creativeFields/projectEditLockErrors';
export * from './contracts/creativeFields/assetCardActions';
export * from './contracts/creativeFields/characterTierCompleteness';
export * from './contracts/creativeFields/relationshipGraph';
export * from './contracts/creativeFields/sceneGraph';
export * from './contracts/literaryTime';
export * from './contracts/narrativeAccessors';
export * from './contracts/promiseUnified';
export * from './contracts/curveResolver';
export * from './contracts/scene-graph-analytics';
// Author calendar/time-plan dedicated surface (scene_graph.narrativeTime); generic engine
// helpers stay in the narrative-time modules (wiring macro 2026-10-23 — additive only).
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
// Moved to @closure/shared-contracts/server: ./contracts/narrative-time/scene-plan-receipt-output
export * from './contracts/atomic-edit';
export * from './contracts/pattern-seeds';
export * from './contracts/narrative-enums';
export type * from './contracts/agent-contract';
export * from './contracts/workflow-sync';
export type * from './contracts/memory-tags';
export type * from './contracts/story-memory';
export type * from './contracts/novel-orchestration';
export * from './contracts/generation';
export * from './contracts/modelRetry';
export type * from './contracts/runPhase';
export * from './contracts/usage';
export * from './contracts/model';
export * from './contracts/modelTimeoutPolicy';
export * from './contracts/local-model';
export * from './contracts/enhancedGeneration';
export * from './contracts/tavernCompat';
export * from './contracts/safetyRefusalSignal';
export * from './contracts/contentRating';
export * from './contracts/effective-rating-track';
export * from './contracts/decision';
export * from './contracts/decisionRouting';
export * from './contracts/openrouter';
export * from './contracts/local-llama-resources';
export * from './contracts/google';
export * from './contracts/closure-retrieval';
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
export * from './contracts/closure-mention';
export * from './contracts/closure-decon';
export * from './contracts/style-exemplars';
export type * from './contracts/retrieval-eval';
export type * from './contracts/cast-declaration';
export * from './contracts/catalog';
export * from './contracts/craft-type-vocab';
export * from './contracts/genre-taxonomy';
export * from './contracts/setting-prefix';
export * from './contracts/setting-gate-rules';
export type * from './contracts/setting-assembly';
export type * from './contracts/setting-coverage';
export * from './contracts/setting-md-edit';
export type * from './contracts/style-stats';
export type * from './contracts/chapter-brief';
export * from './contracts/story-decision';
export * from './contracts/chapter-chain-artifacts';
export * from './contracts/chapter-review-presentation';
export * from './contracts/chapter-integration';
export * from './contracts/read-context';
export * from './contracts/chapter-ordering';
export * from './contracts/chapter-frontmatter';
export * from './contracts/manuscript-export';
export * from './contracts/stylometry';
export * from './contracts/wordbanks';
export * from './contracts/world-state';
export type * from './contracts/ripple-source-impact';
export * from './contracts/world-state-reduce';
export * from './contracts/arc-registry';
export type * from './contracts/cognition';
export * from './contracts/emotion-verify';
export * from './contracts/pacing-breath';
export type * from './contracts/foreshadow-migration';
export * from './contracts/arc-coverage';
export type * from './contracts/pipeline-stage';
export type * from './contracts/author-profile';
export * from './contracts/completeness-candidates';
export * from './contracts/attachment';
export { normalizeRevisionScope } from './contracts/revision-intent';
export type * from './contracts/revision-intent';
export * from './contracts/passage-splice';
export * from './contracts/revision-guard-l1';
export * from './contracts/revision-guard';
export * from './contracts/feedback-ledger';
export type * from './contracts/ripple-impact';
export * from './contracts/batch-runs';
export * from './contracts/research';
export * from './contracts/research-brief';
export * from './contracts/compile-report';
export * from './contracts/storytime-drift';
export type * from './contracts/as-of-invariants';
export type * from './contracts/lint';
export type * from './contracts/world-panel';
export type * from './contracts/toolGateway';
// MR-1 S3（mr1-store 交付 / mr1-impl 根出口登记）：durable 运行契约——run/node/
// attempt/artifact/effect/outbox/child-binding/budget 的跨包共享类型与词表。
export type * from './contracts/durableRuntime';
// MR-3 D1（mr3-d1 唯一集成 owner）：pi-durable 五公开接缝的 additive DTO——
// invocation carrier、attempt/occurrence/binding/provenance 行类型与准入缝。
export type * from './contracts/piDurablePorts';
// MR-3 D2（mr3-d2 唯一集成 owner）：native dialogue/child/card 注入端口 DTO——
// shell → agent 的进程内函数注入缝（不经 IPC 序列化）。
export * from './contracts/piDialoguePorts';
export * from './contracts/toolEffectPolicy';
export * from './contracts/agentMessagePresentation';
// MR-6 R1 / MR-3（唯一集成 owner）：host-native 研究卡桥 DTO——run/卡绑定、
// source 快照回执、冻结预算与 typed 不可变 artifact 接受。
export type * from './contracts/researchBridge';
// MR-6 R2 / MR-3（唯一集成 owner）：深度创作活动链 additive DTO——活动/阶段/
// 作者专家消息三档范围、pause/resume/stop/恢复摘要与确定性报告引用。消费 R1
// lane 驱动全部模型轮次；renderer 消费语义冻结于设计审阅边界（见文件头）。
export * from './contracts/researchActivity';
// MR-6 R3 / MR-3（唯一集成 owner）：完整研究域 additive DTO——问题 DAG/frontier
// 选项/outcome、六处置/errata、版本引用/精确 stale/pin。R3 启用门 =
// ResearchActivityCreateInput.domainLimits（缺省 R2 链逐字节不变）。
export * from './contracts/researchDomain';
// MR-6 R4 / MR-3（唯一集成 owner）：材料谱系 + 有界上下文 additive DTO——
// source consultation（U19 四档 outcome）、citation 闭包（U18）、source manifest
// （U20/U21）、bounded query（U24/U25）与 context packet（U24）。
export * from './contracts/researchMaterial';
// MR-6 R4 / MR-3（唯一集成 owner）：报告链 additive DTO——survey/draft/exact
// independent final review（U27 强合同）/typed adjudication/final manifest
// （U28）。报告子状态行真值细化 'reporting' phase；发布零 canon 写（R5 边界）。
export * from './contracts/researchReport';
// MR-6 R5 / MR-3（唯一集成 owner）：exact author application additive DTO——
// generic staged generated-proposal 协议（stage/decide/apply/repair-index +
// 精确 baseline descriptor / 逐目标 typed outcome receipt）。批准权威 =
// closure_pi_decisions；逐目标真值 = closure_pi_occurrences（零新 ledger）。
export * from './contracts/researchAuthorApplication';
// MR-6 R6：deep-research producer bridge additive DTO（report -> R5 staged proposal；
// 校验冻结 manifest/工件 refs，单次 stage 幂等，零新 ledger）。
export * from './contracts/researchProducer';
export * from './contracts/mcpEntry';
export * from './contracts/scene-plan-ui';
export * from './ipc';
export type * from './ipc/channelRegistry';
export type * from './ipc/desktopApi05x';
export type * from './contracts/model-capability-probe';
export * from './contracts/cliBridge';
export * from './contracts/codex-login';
export * from './config-yaml';
export * from './model-registry';
export * from './model-thinking-profiles';
export * from './contracts/workbench';
export * from './contracts/read-context-question';
export type * from './contracts/read-evidence';
export * from './contracts/workbench-task-view';
export * from './contracts/workbench-discussion';
// Keep the historical storyboard schema at its existing public name.
export { sourceRefSchema } from './contracts/project';
export { sourceRefSchema as sourceLifecycleRefSchema } from './contracts/source-lifecycle';
export * from './contracts/source-lifecycle';
export * from './contracts/source-lifecycle-ui';
export * from './contracts/workbench-source-update';
export * from './contracts/source-update-ui';
export type * from './contracts/source-update-axis-usage';
export * from './contracts/source-update-catalog';
export * from './contracts/git-restore';
// Note: atomicWriteFileSync is Node.js only — import from sub-path
// import { atomicWriteFileSync } from '@orison/shared-contracts/fs/atomicWrite'
// (kept out of barrel to prevent renderer bundling Node.js APIs)

export * from './contracts/scene-graph-structure';

export * from './contracts/promise-projection';
export type * from './contracts/source-bound-annotations';

// Main-owned global material continuity contracts; DTOs grant no write authority.
// Moved to @closure/shared-contracts/server: ./contracts/nativeGlobalMaterialOwner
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
export * from './contracts/character-graph';
export type * from './contracts/character-graph-bridge';
export * from './contracts/card-temporal-state';

export * from './contracts/atlas-sync-review';
export type { AtlasBindingTargetInput, AtlasBindingTargetKind } from './atlas/bindingTargetId';
export type * from './contracts/spatial-world-issue';
export type * from './contracts/sdk-nwm-runtime';
export type * from './contracts/sdk-nwm-settings';
export * from './contracts/narrative-domain';
export type * from './contracts/narrative-state';
export * from './contracts/narrative-read-usage';
export * from './contracts/agent-resumability';
export * from './contracts/deepInquiry';
export * from './contracts/deepInquiryBranch';
export * from './contracts/readingDag';
export type * from './contracts/toolArgumentCoercion';
export * from './contracts/observability';
export * from './contracts/runtimeIncident';
export * from './contracts/enhanced-generation-runtime';
export * from './contracts/world-guardrail-presets';
export * from './contracts/writing-rules';
export * from './contracts/episode-batch-review';
export * from './contracts/leader-persona';
export * from './contracts/read-tools';
export * from './contracts/world-sim-precheck';
export * from './contracts/world-sim-v2';
export * from './contracts/unified-retrieval';
export * from './contracts/world-custom-tables';
export * from './contracts/world-custom-tables-shorthand';
export type * from './contracts/pre-write-valve';
export type * from './contracts/safe-delete';
export * from './contracts/card-schema';
export * from './contracts/card-stage-resolver';
// Wave 9B Visual Studio & NovelAI Hybrid System shared contracts + pure TS metadata parser
export * from './contracts/image-studio';
export * from './contracts/visual-operation';
export * from './contracts/visual-recipe';
export type * from './contracts/canon-evidence';
export * from './contracts/prompt-codex';
export * from './contracts/publish';
export * from './contracts/visual-director';
export type * from './utils/novelAiStealthPng';
export * from './utils/dirtyMarkupMasker';
export * from './utils/llmJsonExtractor';
export type * from './utils/charThreeWayMerge';
export { DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS } from './utils/charThreeWayMerge';
export * from './utils/pureHelpers';
export * from './utils/wordCount';
// Wave 10 Preset Modernization & Unified Knowledge Base Single Source of Truth
export * from './contracts/writing-rules-presets';
export * from './contracts/world-sim-presets';
export * from './atlas/genre-presets';
export * from './contracts/genre-bundles';
export type * from './contracts/preset-hub';
export * from './ipc/cocreationKernelTypes';
export * from './platform/posixProcess';
export * from './platform/pathNormalization';
export * from './platform/macosJunkFilter';
export * from './contracts/windowTray';
export * from './contracts/agyQuotaSaver';
export type * from './naming/nameAudit';
export * from './naming/nameGenerator';
export * from './contracts/hindsightMemory';
export * from './contracts/author-taste';
export * from './contracts/authorial-governance';
export * from './contracts/macro-review';
export * from './contracts/screenwritingBlueprint';
export * from './contracts/character-design-schools';
export * from './contracts/character-pipeline-radar';
export * from './contracts/screenwritingContextCompiler';
export type * from './contracts/chapter-final-landing';
export * from './contracts/chatgptPlanAccounting';
export * from './contracts/grounded-beat';
export * from './contracts/manual-chapter';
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
export * from './contracts/setting-md-surgical-guard';
export * from './contracts/focused-state-repair';
export * from './contracts/epistemic-gating';
export * from './contracts/epistemic-partition';
export * from './contracts/chapter-swipes';
export * from './contracts/cloudSyncGit';
export * from './contracts/cloudSync';
export * from './contracts/conditional-feedback';
export * from './contracts/depiction-drift-epistemic';
export * from './contracts/chapter-checkpoint-error-policy';
export * from './contracts/settingGateSummary';
export { FOCUSED_REPAIR_CHANNELS } from './contracts/channels';
// Moved to @closure/shared-contracts/server: ./contracts/narrative-time/value
