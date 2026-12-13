import {
  CARD_RELATIONS_IPC,
  type CardRelationsElectronAPI,
  type CharacterGraphElectronAPI,
} from './contracts/character-graph-bridge';
import type { SdkNwmSettingsDesktopApi } from './contracts/sdk-nwm-settings';
import type {
  DocumentParseTarget,
  DocumentParseAction,
  DocumentParseState,
  DocumentParseAssetView,
} from './contracts/document-parse';
import type {
  CommitSceneGraphStructureInput,
  CommitSceneGraphStructureResult,
} from './contracts/scene-plan-ui';
import { z } from 'zod';
import { OBSERVABILITY_CHANNELS, ENHANCED_GENERATION_RUNTIME_CHANNELS } from './contracts/channels';
import type {
  GlobalMaterialLibraryStatus,
  GlobalMaterialLibraryInitializationInput,
  GlobalMaterialLibraryInitializationResult,
} from './contracts/global-material-library';
export type {
  GlobalMaterialLibraryStatus,
  GlobalMaterialLibraryInitializationInput,
  GlobalMaterialLibraryInitializationResult,
} from './contracts/global-material-library';
import type {
  ReadScenePlanDocumentInput,
  ReadScenePlanDocumentResult,
  ScenePlanChangeInput,
  ScenePlanChangeResult,
} from './contracts/scene-plan-ui';
import {
  WORKBENCH_CHANNELS,
  SOURCE_UPDATE_UI_CHANNELS,
  AGENT_RESUMABILITY_CHANNELS,
  DEEP_INQUIRY_CHANNELS,
  DEEP_INQUIRY_WAVE18_CHANNELS,
  CRAFT_LEARNED_SKILL_CHANNELS,
  OPENROUTER_CHANNELS,
  LOCAL_LLAMA_RESOURCES_CHANNELS,
  RESEARCH_MANAGED_TOOLS_CHANNELS,
  MANUSCRIPT_EXPORT_CHANNELS,
  PROJECT_HYDRATION_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
} from './contracts/channels';
import type {
  CoverageMapAuditReport,
  DeepInquiryControlResult,
  DeepInquiryDecisionInput,
  DeepInquiryDecisionResult,
  DeepInquiryDetailResult,
  DeepReadingSessionSummary,
  ExpertProfileLayer1,
  InquiryConsultationView,
  InquiryGenrePreset,
  LivingGapTreeSnapshot,
  PlanChangeOp,
  RuntimeLimitsPatch,
} from './contracts/deepInquiry';
import type {
  ReadingDagCompareInput,
  ReadingDagForkInput,
  ReadingDagGraphSnapshot,
  ReadingDagPresupposeInput,
  ReadingDagRereadInput,
  ReadingDagTurn,
} from './contracts/readingDag';
import type { CraftKbDesktopApi, PresetHubDesktopApi } from './contracts/preset-hub';
export type { CraftKbDesktopApi, PresetHubDesktopApi } from './contracts/preset-hub';
import type { OpenRouterDesktopApi } from './contracts/openrouter';
import type { LocalLlamaResourcesDesktopApi } from './contracts/local-llama-resources';
import type { NativeDialoguePorts } from './contracts/piDialoguePorts';
import type {
  ResumeTurnInput,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  ListInterruptedWorkInput,
  ListInterruptedWorkResult,
  RecoverInterruptedWorkInput,
  RecoverInterruptedWorkResult,
} from './contracts/agent-resumability';
import type {
  ManuscriptExportRequest,
  ManuscriptExportSnapshot,
} from './contracts/manuscript-export';
import type { WorkbenchChildRoundTarget } from './contracts/workbench-discussion';
import type { EmbeddingSettingsDesktopApi } from './contracts/local-embedding';
import type { RerankerResourcesDesktopApi } from './contracts/local-reranker-resources';
import type { SourceLifecycleDesktopApi } from './contracts/source-lifecycle-ui';
// Story 10.1 Wave D：material:changed 推送通道常量 re-export（shell 发射器
// materialNotify 与 preload 订阅面共同引用的名单源；preload 侧经 channels 叶子深导入
// 取值——本 re-export 供 shell barrel 消费，mirror world-panel 对 WORLD_CHANGED_CHANNEL
// 的 re-export 先例）。E10.2b Wave 1：craft:distill-progress 推送通道常量同款 re-export。
export {
  CRAFT_DISTILL_PROGRESS_CHANNEL,
  DECON_PROGRESS_CHANNEL,
  MATERIAL_CHANGED_CHANNEL,
  AGENT_RESUMABILITY_CHANNELS,
  DEEP_INQUIRY_CHANNELS,
  DEEP_INQUIRY_EVENT_CHANNEL,
  DEEP_INQUIRY_WAVE18_CHANNELS,
  CRAFT_LEARNED_SKILL_CHANNELS,
  OPENROUTER_CHANNELS,
  LOCAL_LLAMA_RESOURCES_CHANNELS,
  RESEARCH_MANAGED_TOOLS_CHANNELS,
  PROJECT_HYDRATION_CHANNELS,
  PROJECT_HYDRATION_PROGRESS_CHANNEL,
  VISUAL_STUDIO_IPC_CHANNELS,
  VISUAL_STUDIO_EVENT_CHANNELS,
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
} from './contracts/channels';
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  GenerateFallbackEntry,
  ImageGenerationRequest,
  ImageGenerationResponse,
  TextGenerationRequest,
  TextGenerationResponse,
} from './contracts/generation';
import type {
  ModelCapability,
  ModelConfig,
  ModelProtocol,
  TaskPresetMutationResult,
  TaskPresetSummary,
} from './contracts/model';
import type {
  DocParserProbeResult,
  ResearchConfigSave,
  ResearchConfigView,
  ResearchManagedToolActionInput,
  ResearchManagedToolsSnapshot,
  VisionCanaryResult,
} from './contracts/research';
import type { NovelStorySyncPayload } from './contracts/novel-orchestration';
import type { FieldPatchEntry } from './contracts/project-patch';
import type {
  CraftRebuildResult,
  RerankPayload,
  RerankResponse,
} from './contracts/closure-craft-retrieval';
import type { IndexStatus, StoryRebuildResult } from './contracts/closure-index';
import type { ChapterBrief } from './contracts/chapter-brief';
import type {
  ChapterAcceptArtifact,
  EscalateFinding,
  NeedsVerificationItem,
} from './contracts/chapter-integration';
// 链流程重排 W4（R6 / 09-13 子3 W6）：derivation-status 查询 + 链外重提取的结果契约
//（输入镜像 Zod 单源 schema，见 chapter-chain-artifacts.ts「W4」段）。
import type {
  ChapterDerivationStatusResult,
  ReExtractChapterResult,
} from './contracts/chapter-chain-artifacts';
import type { StaleChapterNoticeItem } from './contracts/source-update-catalog';
import type { ArcBeat } from './contracts/arc-registry';
import type { ArchiveIssue, CompileReport, ResearchSuspension } from './contracts/research-brief';
import type { StoryTimeDriftWarning } from './contracts/storytime-drift';
import type { RevisionIntent } from './contracts/revision-intent';
import type { RevisionGuardArtifact } from './contracts/revision-guard';
import type { BalancedAskCategory, ParticipationGear } from './contracts/batch-runs';
import type { AcceptSettingMdInput } from './contracts/setting-md-edit';
import type {
  ApplyAuthorProfileNoteInput,
  ApplyAuthorProfileNoteResult,
} from './contracts/author-profile';
import type { LintClassifyResult, LintFixPatch, LintFullReport } from './contracts/lint';
// 09-12 usage-panel（子5）：usage:overview 载荷契约（type-only；类型体单源 contracts/usage.ts，
// 下方「Usage panel」段 re-export 供外部消费）。
import type { UsageOverview } from './contracts/usage';
import type {
  WorldChangedEvent,
  WorldOverview,
  WorldOverviewRequest,
  WorldSliceDetail,
  WorldSliceDetailRequest,
  WorldSubjectDetail,
  WorldSubjectDetailRequest,
} from './contracts/world-panel';
import type {
  CharacterGraphGetDualTrackSnapshotInput,
  CharacterGraphGetDualTrackSnapshotResult,
  DeepInquiryAdoptSandboxInput,
  DeepInquiryAdoptSandboxResult,
  WorldSimV2ApplyStarterPackInput,
  WorldSimV2ApplyStarterPackResult,
  WorldSimV2DesktopApi,
  WorldSimV2GetChapterSubtextPacketInput,
  WorldSimV2GetChapterSubtextPacketResult,
  WorldSimV2GetDashboardStateInput,
  WorldSimV2GetDashboardStateResult,
  WorldSimV2OverrideItemInput,
  WorldSimV2OverrideItemResult,
  WorldSimV2PromoteCharacterInput,
  WorldSimV2PromoteCharacterResult,
  WorldSimV2RollbackLastTickInput,
  WorldSimV2RollbackLastTickResult,
  WorldSimV2RunManualTickInput,
  WorldSimV2RunManualTickResult,
  WorldSimV2SetAutonomyModeInput,
  WorldSimV2SetAutonomyModeResult,
} from './contracts/world-sim-v2';
export type {
  CharacterGraphGetDualTrackSnapshotInput,
  CharacterGraphGetDualTrackSnapshotResult,
  DeepInquiryAdoptSandboxInput,
  DeepInquiryAdoptSandboxResult,
  WorldSimV2ApplyStarterPackInput,
  WorldSimV2ApplyStarterPackResult,
  WorldSimV2DesktopApi,
  WorldSimV2GetChapterSubtextPacketInput,
  WorldSimV2GetChapterSubtextPacketResult,
  WorldSimV2GetDashboardStateInput,
  WorldSimV2GetDashboardStateResult,
  WorldSimV2OverrideItemInput,
  WorldSimV2OverrideItemResult,
  WorldSimV2PromoteCharacterInput,
  WorldSimV2PromoteCharacterResult,
  WorldSimV2RollbackLastTickInput,
  WorldSimV2RollbackLastTickResult,
  WorldSimV2RunManualTickInput,
  WorldSimV2RunManualTickResult,
  WorldSimV2SetAutonomyModeInput,
  WorldSimV2SetAutonomyModeResult,
};

/**
 * Wave 9A 世界模拟系统 V2 invoke 通道常量单源（全部注册于 `desktopIpcSchema`）。
 * 注：Electron preload sandbox（`sandbox: true`）须保持 Zod-free——preload 侧仅 `import type`
 * 本模块类型，运行时传通道字面量或从零依赖 `contracts/channels.ts` 消费，禁止值导入含 Zod 的模块。
 */
export const WORLD_SIM_V2_IPC_CHANNELS = Object.freeze({
  getDashboardState: 'worldSimV2:getDashboardState',
  setAutonomyMode: 'worldSimV2:setAutonomyMode',
  runManualTick: 'worldSimV2:runManualTick',
  rollbackLastTick: 'worldSimV2:rollbackLastTick',
  overrideItem: 'worldSimV2:overrideItem',
  getChapterSubtextPacket: 'worldSimV2:getChapterSubtextPacket',
  promoteCharacterToActiveActor: 'worldSimV2:promoteCharacterToActiveActor',
  getDualTrackSnapshot: 'characterGraph:getDualTrackSnapshot',
  adoptSandboxToUndercurrent: 'deepInquiry:adoptSandboxToUndercurrent',
  applyStarterPack: 'world-sim-v2:apply-starter-pack',
} as const);

/** Wave 9A 世界模拟 V2 变更推送通道（push 事件，不进 `desktopIpcSchema` invoke enum，同 `world:changed` 先例）。 */
export const WORLD_SIM_V2_CHANGED_CHANNEL = 'worldSimV2:changed' as const;
import type {
  Material,
  MaterialChapterConfidence,
  MaterialChapterMethod,
  MaterialFormat,
  MaterialStatus,
} from './contracts/material';
import type {
  CraftCard,
  CraftCardCategory,
  CraftCardStatus,
  CraftTerm,
  CraftTermStatus,
  CraftTeachingRank,
} from './contracts/closure-craft-card';
// MR-3 M2 接缝 D：MCP entry IPC DTO（renderer 只经 preload 消费；mcpEntry.ts 单源）。
import type {
  McpEntryApprovalResult,
  McpEntryConnectResult,
  McpEntryOAuthRedirectEvent,
  McpEntryServerView,
  McpEntryToolView,
} from './contracts/mcpEntry';
// MR-6 R2：深度创作活动链 IPC DTO（researchActivity.ts 单源；renderer 只经 preload
// 消费。payload-only JSON 载荷——无 callback/AbortSignal 入 IPC 面）。
import type {
  ResearchActivityConversationView,
  ResearchActivityCreateInput,
  ResearchActivityCreateResult,
  ResearchActivityDecisionInput,
  ResearchActivityDecisionResult,
  ResearchActivityListResult,
  ResearchActivityMessageInput,
  ResearchCandidateBodyInput,
  ResearchCandidateBodyResult,
  ResearchActivityMessageListView,
  ResearchActivityMessageResult,
  ResearchActivityPauseInput,
  ResearchActivityPauseResult,
  ResearchActivityRecoverySummary,
  ResearchActivityRecord,
  ResearchActivityResumeInput,
  ResearchActivityResumeResult,
  ResearchActivitySeenInput,
  ResearchActivitySeenResult,
  ResearchActivityStopInput,
  ResearchActivityStopResult,
} from './contracts/researchActivity';
// MR-6 R3：完整研究域 IPC DTO（researchDomain.ts 单源；detail/pin 只读 + 显式
// 作者钉住。R3 域行为仍由 researchActivity lane 驱动——本面不新增执行通道）。
import type {
  ResearchDomainDetailResult,
  ResearchDomainPinInput,
  ResearchDomainPinResult,
} from './contracts/researchDomain';
// MR-6 R4：材料谱系/有界上下文/报告链 IPC DTO（researchMaterial.ts /
// researchReport.ts 单源；只读投影 + 有界查询。R4 行为仍由 materials lane /
// researchActivity lane 报告子状态机驱动——本面不新增执行通道）。
import type {
  ResearchContextQueryInput,
  ResearchContextQueryResult,
  ResearchMaterialDetailResult,
} from './contracts/researchMaterial';
import type { ResearchReportDetailResult } from './contracts/researchReport';
// MR-6 R5：exact author application 契约类型（type-only；载荷单源
// contracts/researchAuthorApplication.ts）。
import type {
  AuthorApplyInput,
  AuthorApplyResult,
  AuthorDecideInput,
  AuthorDecideResult,
  AuthorDetailResult,
  AuthorRepairIndexInput,
  AuthorRepairIndexResult,
  AuthorStageInput,
  AuthorStageResult,
  AuthorReviseChoicesInput,
  AuthorSessionPendingResult,
} from './contracts/researchAuthorApplication';
// MR-6 R6：producer bridge 契约类型（report -> staged proposal；载荷单源
// contracts/researchProducer.ts）。
import type {
  ProduceReportCandidatesInput,
  ProduceReportCandidatesResult,
  StageFromReportInput,
  StageFromReportResult,
} from './contracts/researchProducer';
import type {
  CraftDistillLedger,
  CraftDistillPhase,
  CraftDistillStatus,
  CraftMergeReview,
  CraftMergeReviewAction,
} from './contracts/closure-craft-distill';
// E10.3a（task 09-05）W6：拆解管线控制面载荷契约（job/pass 状态/canon/dictionary/entity
// 类型单源 contracts/closure-decon.ts——type-only 零 runtime 内联，preload sandbox 纪律同上）。
// E10.3b（task 09-05）W1 增补：product/report/review 三表行与维度/枚举类型同源。
import type {
  DeconCanonEntry,
  DeconDictionary,
  DeconEntity,
  DeconExportPlotRulerInput,
  DeconExportPlotRulerResult,
  DeconJob,
  DeconJobStatus,
  DeconListPlotRulerSourcesInput,
  DeconListPlotRulerSourcesResult,
  DeconP1Inheritance,
  DeconPassState,
  DeconProductRow,
  DeconReportKind,
  DeconReportMeta,
  DeconReportRow,
  DeconReviewCheckpoint,
  DeconReviewRow,
  DeconTier,
} from './contracts/closure-decon';
import type { AssetCard } from './contracts/creative-fields';
import type {
  BuiltinCardPresetPack,
  CardSchemaSpec,
  CustomFieldDef,
} from './contracts/card-schema';
import type {
  PreWriteCheckResult,
  PreWriteFailedCheck,
  PreWriteValveResult,
} from './contracts/pre-write-valve';
import type {
  ChapterRollbackPolicy,
  DeleteImpactReport,
  DeleteTarget,
  ExternalCleanupHint,
} from './contracts/safe-delete';
import type {
  CustomTableCategory,
  CustomTableCellChange,
  CustomTableDeltaRecord,
  CustomTableInlineTrigger,
  CustomTableMode,
  CustomTableOp,
  CustomTableRow,
  CustomWorldTableDef,
  TableMutationViolation,
} from './contracts/world-custom-tables';
import type { StudioMediaUse } from './contracts/image-studio';
import type {
  AdoptAssetAsBaseImageInput,
  AdoptAssetAsBaseImageResult,
  AtlasCharacterCollisionAlert,
  AtlasCharacterPlacement,
  AtlasFogBindingSummary,
  AtlasLocationMetricCell,
  AtlasLocationMetricSummary,
  AtlasProjectSnapshot,
  AtlasProjectSnapshotOptions,
  AtlasSnapshotConnectionSummary,
  AtlasSnapshotDomainSummary,
  AtlasSnapshotLocationBinding,
  AtlasSnapshotMapSummary,
  AtlasSnapshotNeighborSummary,
  AtlasSnapshotUnmappedLocation,
  AtlasTerritoryOverlay,
  BootstrapAtlasFromProjectOptions,
  BootstrapAtlasFromProjectResult,
  PhaseSpatialAlignmentIssue,
  SpatialContinuityIssue,
  SpatialContinuityIssueCode,
} from './atlas/spatial-plot-alignment';
export type {
  AdoptAssetAsBaseImageInput,
  AdoptAssetAsBaseImageResult,
  AtlasCharacterCollisionAlert,
  AtlasCharacterPlacement,
  AtlasFogBindingSummary,
  AtlasLocationMetricCell,
  AtlasLocationMetricSummary,
  AtlasProjectSnapshot,
  AtlasProjectSnapshotOptions,
  AtlasSnapshotConnectionSummary,
  AtlasSnapshotDomainSummary,
  AtlasSnapshotLocationBinding,
  AtlasSnapshotMapSummary,
  AtlasSnapshotNeighborSummary,
  AtlasSnapshotUnmappedLocation,
  AtlasTerritoryOverlay,
  BootstrapAtlasFromProjectOptions,
  BootstrapAtlasFromProjectResult,
  PhaseSpatialAlignmentIssue,
  SpatialContinuityIssue,
  SpatialContinuityIssueCode,
};

export interface AtlasEcosystemApi {
  getSnapshot(
    input: { projectPath: string } & AtlasProjectSnapshotOptions,
  ): Promise<AtlasProjectSnapshot>;
  bootstrapFromProject(
    input: { projectPath: string } & BootstrapAtlasFromProjectOptions,
  ): Promise<BootstrapAtlasFromProjectResult>;
  computeContinuityIssues(input: { projectPath: string }): Promise<SpatialContinuityIssue[]>;
  adoptAssetAsBaseImage(input: {
    projectPath: string;
    mapId: string;
    relativePath: string;
    placement?: unknown;
  }): Promise<AdoptAssetAsBaseImageResult>;
}

export const desktopIpcSchema = z.object({
  channel: z.enum([
    OBSERVABILITY_CHANNELS.read,
    OBSERVABILITY_CHANNELS.command,
    'atlas-ecosystem:snapshot',
    'atlas-ecosystem:bootstrap',
    'atlas-ecosystem:continuity-issues',
    'atlas-ecosystem:adopt-base-image',
    'character-graph:card-temporal-state',
    ...Object.values(CARD_RELATIONS_IPC),
    ...Object.values(WORKBENCH_CHANNELS),
    ...Object.values(SOURCE_UPDATE_UI_CHANNELS),
    ...Object.values(ENHANCED_GENERATION_RUNTIME_CHANNELS),
    ...Object.values(DEEP_INQUIRY_CHANNELS),
    ...Object.values(DEEP_INQUIRY_WAVE18_CHANNELS),
    ...Object.values(CRAFT_LEARNED_SKILL_CHANNELS),
    'deep-inquiry:delete-run',
    'deep-inquiry:delete-reading-session',
    ...Object.values(OPENROUTER_CHANNELS),
    LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS,
    LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD,
    LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME,
    LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD,
    LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD,
    LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD,
    LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT,
    'project:pick-directory',
    'project:create-directory',
    'project:pick-cover-image',
    'project:copy-cover-image',
    'project:import-docx',
    'project:docx-to-html',
    'project:docx-to-markdown',
    'project:save-meta',
    'project:ensure-document',
    'project:sync-chapters-meta',
    'project:load-meta',
    'project:load-document',
    PROJECT_HYDRATION_CHANNELS.openShell,
    PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta,
    MANUSCRIPT_EXPORT_CHANNELS.capture,
    MANUSCRIPT_EXPORT_CHANNELS.assertCurrent,
    MANUSCRIPT_EXPORT_CHANNELS.pdf,
    'project:read-directory',
    'project:delete-entry',
    'project:rename-entry',
    'project:create-entry',
    'project:read-file',
    'project:read-file-binary',
    'project:write-file',
    'project:word-count',
    'project:path-exists',
    'project:save-base64-image',
    'project:move-file',
    'project:delete-file',
    'project:import-files',
    // 09-01 A 波（inbox 附件）三通道——handler 收在 shell parseDocumentHandlers.ts 同文件
    // （共享解析内核），preload 经 canonical 类型暴露（A3 契约补条目）。
    'project:parse-inbox-doc',
    'project:resolve-inbox-attachment',
    'project:store-attachment-description',
    'project:search',
    'project:watch',
    'project:unwatch',
    'project:ensure-registration',
    'project:list-registered',
    'project:touch-registration',
    'embedding-settings:read',
    'embedding-settings:command',
    'embedding-settings:global-budget-read',
    'embedding-settings:global-budget-update',
    'reranker-resources:read',
    'reranker-resources:command',
    'config:load-model',
    'sdk-nwm:read',
    'sdk-nwm:command',
    'sdk-nwm:build-index',
    'sdk-nwm:cancel-index',
    'config:save-model',
    'config:load-user-preferences',
    'config:save-user-preferences',
    'config:list-imported-fonts',
    'config:list-system-fonts',
    'config:import-fonts',
    'config:import-wallpaper',
    'config:clear-wallpaper',
    // 09-29 UI 美化 W1-A（design §2.2）：窗口材质能力回传（只读 invoke）。推送事件
    // window:material-changed 不进 enum（push 通道同 material:changed / world:changed 先例）。
    'window:get-material-state',
    // macOS Wave 1 + System Tray: 窗口全屏态查询与托盘关闭策略控制 invoke 通道
    'window:is-full-screen',
    'window:resolve-close-request',
    'window:get-tray-state',
    // C3.2 W2 多套预设：任务档预设四通道（machine 级 sidecar 读写，无窗口面无
    // pathGuard 面——mirror usage 通道先例；载荷契约单源 contracts/model.ts
    // taskPreset* 段）。
    'taskPresets:list',
    'taskPresets:save',
    'taskPresets:apply',
    'taskPresets:delete',
    'research:load-config',
    'research:save-config',
    'research:probe-doc-parser',
    'research:test-proxy',
    'research:document-parse-state',
    'research:document-parse-action',
    'research:document-parse-asset',
    'research:canary-vision',
    RESEARCH_MANAGED_TOOLS_CHANNELS.GET_STATUS,
    RESEARCH_MANAGED_TOOLS_CHANNELS.ACTION,
    'model:list-remote-models',
    'model:discover-cli',
    'model:probe-local-runtimes',
    'codexImage:discover',
    'codexImageLogin:start',
    'chatgpt:snapshot',
    'chatgpt:login',
    'chatgpt:cancel-login',
    'chatgpt:select',
    'chatgpt:disconnect',
    'chatgpt:delete',
    'chatgpt:models',
    'chatgpt:usage',
    'chatgpt:acknowledge-plan-notice',
    'codexImageLogin:status',
    'codexImageLogin:cancel',
    'cli-bridge:get-consent',
    'cli-bridge:set-consent',
    'model:generate-text',
    'model:rerank',
    // 09-12 usage-panel（子5 W3）：应用内用量面两通道（聚合读面 + 手动清空）。无推送事件
    // ——设置页「用量」段是瞬态读面（mount 拉取 + 手动刷新 + 清空/保存后重拉），design §5。
    'usage:overview',
    'usage:clear',
    // 子4 agy MCP 工具桥（09-12-agy-mcp-tool-bridge W4）：同意/状态/关闭回收三通道
    //（machine 级读写，无窗口面无 pathGuard 面；revoke 语义 = 状态翻转关闭——design §4.4）。
    'agy-bridge:status',
    'agy-bridge:consent',
    'agy-bridge:revoke',
    // 09-19 CLI 内置工具白名单（W3）：Closure 文本 Agent 状态面三通道（machine 级读写，
    // 无窗口面无 pathGuard 面；store 仅记显式 declined——无记录 = 默认开启，prd R4）。
    'agy-text-agent:status',
    'agy-text-agent:enable',
    'agy-text-agent:disable',
    'closure:rebuild-craft-kb',
    'closure:index-status',
    'closure:rebuild-story-index',
    'closure:check-prewrite-readiness',
    'closure:list-stale-chapters',
    'setting:get-card-schema',
    'setting:save-card-schema',
    'setting:apply-card-preset',
    'lint:scan-full',
    'lint:classify',
    'lint:apply-fix',
    'lint:model-probe',
    'author-profile:apply',
    'field:sync',
    'scene-plan:read',
    'scene-plan:preview',
    'scene-plan:commit',
    'field:apply-agent-patch',
    'field:toggle-lock',
    'git:is-repo',
    'git:init',
    'git:log',
    'git:commit-diff',
    'git:file-at-commit',
    'git:file-diff-at-commit',
    'git:create-node',
    'git:list-branches',
    'git:branch-list',
    'git:current-branch',
    'git:create-branch',
    'git:checkout-branch',
    'git:branch-switch',
    'git:status-count',
    'delete:preview-impact',
    'delete:execute-safe',
    'delete:rollback-chapter',
    'delete:list-trash',
    'delete:restore-trash',
    'task:list',
    'task:upsert',
    'task:update-status',
    'task:delete',
    'asset:list',
    'asset:upsert',
    'asset:update',
    'asset:delete',
    'asset:import-files',
    'world:overview',
    'world:slice-detail',
    'world:subject-detail',
    'world:custom-tables-list',
    'world:custom-table-detail',
    'world:custom-table-upsert',
    'world:custom-table-mutate',
    'world:custom-table-delete',
    // Wave 9A：世界模拟系统 V2 九通道（活棋手暗流驾驶舱 + 明暗双局图谱 + 世界沙盘采纳；
    // 推送通道 `WORLD_SIM_V2_CHANGED_CHANNEL` 不进 invoke enum，同 `world:changed` 先例）。
    WORLD_SIM_V2_IPC_CHANNELS.getDashboardState,
    WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode,
    WORLD_SIM_V2_IPC_CHANNELS.runManualTick,
    WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick,
    WORLD_SIM_V2_IPC_CHANNELS.overrideItem,
    WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
    WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
    WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot,
    WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
    WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack,
    // Story 10.1 Wave D：材料库管理面（list/get/delete/reingest/import/update-provenance）。
    // material:changed 推送事件不进 enum（push 通道同 world:changed 先例，名单源
    // contracts/channels.ts MATERIAL_CHANGED_CHANNEL）。
    'materials:global-library-status',
    'materials:initialize-global-library',
    'materials:list',
    'materials:get',
    'materials:delete',
    'materials:reingest',
    'materials:import',
    'materials:update-provenance',
    // E10.2a：材料显示名编辑（视频标题等——name 列，materialId 路径身份不变，design §3.1）。
    'materials:update-name',
    // E10.4（task 09-20）W1：在线解析生态两通道（URL 直贴导入 + 关键词发现）。载荷契约见
    // 下方「E10.4」段单源；shell handler W1 占位、W2 落实现（在线拉取走 research session
    // 零新网络面——spec shell/research-network 横切不变式）；UI「在线导入」弹窗归 W4。
    'materials:import-online',
    'materials:search-online',
    // E10.2b Wave 1（task 09-05）：手艺卡/蒸馏管线管理面（11 invoke）。craft:distill-progress
    // 推送事件不进 enum（push 通道同 material:changed 先例，名单源 contracts/channels.ts
    // CRAFT_DISTILL_PROGRESS_CHANNEL）。OrisonDesktopApi 接口方法 + preload + shell handler
    // 三层同步的其余两层归 W4/W5 waves 落地——本 wave 只落契约（apps/ 面禁改，此刻补接口
    // 方法会破 shell exposedDesktopApi satisfies OrisonDesktopApi 的 typecheck）。
    'craft:distill-run',
    'craft:card-list',
    'craft:card-get',
    'craft:card-patch',
    'craft:card-delete',
    'craft:card-review',
    'craft:merge-review-list',
    'craft:merge-review-resolve',
    'craft:term-list',
    'craft:term-approve',
    'craft:term-merge',
    'craft:distill-status',
    // E10.3a（task 09-05）W6：拆解管线控制面（七 invoke——child A P0-P2 + 断点底座的通道族；
    // canon 浏览/reports/approve/export-style 等消费面通道归 child B 增补）。decon:progress
    // 推送事件不进 enum（push 通道同 material:changed 先例，名单源 contracts/channels.ts
    // DECON_PROGRESS_CHANNEL）。
    'decon:create',
    'decon:start',
    'decon:pause',
    'decon:cancel',
    'decon:delete',
    'decon:get',
    'decon:list',
    // E10.3b（task 09-05）W1：拆解消费面四通道（products/reports 读侧 + 人审闸门确认 +
    // 风格卡导出）。OrisonDesktopApi 接口方法 + preload + shell handler 三层同步的其余两层
    // 归 W3b/W5/W6 waves 落地——本 wave 只落契约（补接口方法会破 shell exposedDesktopApi
    // satisfies OrisonDesktopApi 的 typecheck，E10.2b W1 同款注记）。
    'decon:products',
    'decon:reports',
    'decon:approve-review',
    'decon:export-style',
    // E10.3b（task 09-05）W7 小补③：stale 确认重跑通道（A 的 confirmDeconRerun 落库函数的
    // IPC 化——刷新双指纹 + 复位派生产物后自动 start 续跑，替代「删除后重拆」引导）。
    'decon:confirm-rerun',
    // Wave 8A.2：拆书 P3 计量 → 自适应节奏标尺 PlotRulerProfile 确定性桥接两通道（可用源查询 + 导出）。
    'decon:list-plot-ruler-sources',
    'decon:export-plot-ruler',
    'agent:create-session',
    'agent:ensure-workbench-local-session',
    'agent:read-workbench-recall',
    'agent:query-workbench-recall',
    'agent:cancel-workbench-recall',
    'agent:read-workbench-recall-evidence',
    'agent:get-session',
    'agent:set-session-mode',
    'agent:set-session-behavior-mode',
    // 9.8 创作模式（design D1）：会话级创作模式标志（开启后 leader system 注入议会协议段）。
    'agent:set-session-creation-mode',
    'agent:set-session-participation-gear',
    'agent:list-sessions',
    'agent:session-delete-preview',
    'agent:delete-session',
    'agent:rename-session',
    'agent:stream-message',
    'agent:resolve-confirmation',
    // 9.3 强制选择互动（task 09-22-e9-3 W3 / design §2.2）：ask_author 提问通道回传面——
    // 提交作者答案（解挂 runLoop 阻塞的 pending promise）+ 待答提问对账查询（断点恢复
    // 重显卡的读侧入口，W4 消费）。与 agent:resolve-confirmation 平级，不走 permission 语义。
    'agent:resolve-question',
    'agent:list-pending-questions',
    'agent:list-skills',
    'agent:execute-skill',
    'agent:native-history',
    'agent:native-fork',
    'agent:list-continuations',
    'agent:restore-continuation',
    'agent:abort-run',
    // 09-21-subagent-bg-decouple W4：后台任务注册表只读查询（per-project 全量行——running +
    // 终态历史）。UI「后台任务」条 hydrate（重启后 interrupted 如实呈现，R7）数据源；运行期
    // 增量走 bg-update 事件（本查询只在项目打开/面板挂载时调）。
    'agent:bg-tasks',
    AGENT_RESUMABILITY_CHANNELS.resumeBgTask,
    AGENT_RESUMABILITY_CHANNELS.listInterruptedWork,
    AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
    'agent:compact-session',
    'agent:list-skill-packages',
    'agent:set-package-enabled',
    'agent:set-skill-enabled',
    // ── MR-3 M2 接缝 D（mcp-entry）：现有 MCP 配置面/确认 DTO 通道 ──
    // 正常安装默认注册；注册不执行工具、模型或 OAuth，启用/权限仍由宿主验证。
    'mcp:servers',
    'mcp:discover-external-configs',
    'browser-research:list',
    'browser-research:control',
    'research-author:detail',
    'research-author:stage',
    'research-author:decide',
    'research-author:apply',
    'research-author:repair-index',
    // ── Wave 9B：Visual Studio / Hybrid Compiler / Dictionary FTS / Personal Codex /
    //    Visual Director / Cover Studio / Publish / Export Visual 通道（纯字符串常量单源
    //    contracts/channels.ts，推送通道 VISUAL_STUDIO_EVENT_CHANNELS 不进 invoke enum）──
    ...Object.values(VISUAL_STUDIO_IPC_CHANNELS),
    // ── Wave 10：Craft-KB 浏览/覆写/技能 + 跨书个人预设包中心（纯字符串常量单源
    //    contracts/channels.ts，Preload 沙箱零 Zod）──
    ...Object.values(CRAFT_KB_IPC_CHANNELS),
    ...Object.values(PRESET_HUB_IPC_CHANNELS),
    'log:open-dir',
    'log:write',
    'app:get-version',
    'update:check',
    'update:download',
    'update:install',
  ]),
});

/* ── Skill Package types ── */

export type SkillPackageInfo = {
  name: string;
  path: string;
  enabled: boolean;
  skills: Array<{ name: string; description?: string; enabled: boolean }>;
};

/* ── Project registry (SQLite, ~/.orison) ── */

/**
 * A project registered in the local machine registry (`~/.orison/data/projects.db`).
 * This is the durable source of truth for "which projects exist on this machine",
 * surviving app version changes / reinstalls (unlike the localStorage recent list).
 */
export type RegisteredProject = {
  projectId: string;
  name: string;
  type: 'novel' | 'script';
  /** Absolute path to the project folder (also the registry's unique fingerprint). */
  path: string;
  coverImage?: string;
  /** Lightweight summary metadata cached from project.yaml during project:list-registered. */
  logline?: string;
  synopsis?: string;
  genre?: string;
  chapterCount?: number;
  /** ISO timestamp of the last time the project was opened. */
  lastOpenedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type ProjectShellSnapshot = {
  projectId: string;
  openEpoch: number;
  meta: Record<string, unknown>;
  creativeFields: Record<string, unknown>;
  fieldMetadata?: Record<string, unknown>;
  sceneGraphSnapshot?: unknown;
  storedChapters: Array<Record<string, unknown>>;
  initialWordCount: number;
};

export type ReconcileChaptersMetaResult = {
  openEpoch: number;
  chapters: Array<Record<string, unknown>>;
  totalWordCount: number;
  changed: boolean;
};

export type ProjectHydrationProgressPhase = 'shell' | 'chapters' | 'sources' | 'indexing' | 'ready';

export type ProjectHydrationProgressEvent = {
  projectPath: string;
  epoch: number;
  phase: ProjectHydrationProgressPhase;
  current?: number;
  total?: number;
};

export type ExportManuscriptPdfPayload = {
  outputPath?: string;
  suggestedFileName?: string;
  useSaveDialog?: boolean;
  locale?: string;
  title: string;
  html: string;
};

export type ExportManuscriptPdfResult = {
  ok: boolean;
  outputPath?: string;
  cancelled?: boolean;
  error?: string;
};

export type ProjectLifecycleError =
  | 'invalid-name'
  | 'name-exists'
  | 'not-found'
  | 'protected-path'
  | 'operation-failed';

export type ProjectLifecycleResult =
  | { ok: true; project?: RegisteredProject }
  | { ok: false; error: ProjectLifecycleError };

/* ── Shared types ── */

export type {
  ModelCapability,
  ModelProtocol,
  DiscoveredModel,
  ApiKeyConfig,
  ApiKeyEntry,
  ModelConfig,
  ResolvedModel,
} from './contracts/model';

/* ── Usage panel（09-12 usage-panel，design §3——usage:overview 载荷契约）── */
export type {
  UsageOverview,
  UsageWindowTotals,
  UsageModelKeyRow,
  UsageModelBreakdown,
  UsageTaskBreakdown,
  UsageRecentCall,
  UsageCostTokenInput,
  BudgetState,
  BudgetStatus,
} from './contracts/usage';
export { estimateUsageCost } from './contracts/usage';

/**
 * usage:clear 模式 A 结果（09-12 usage-panel，design §3）：确认对话框语义归 UI 侧，
 * handler 只做清空；db 错误内部 catch + warn 后返 'operation-failed'（不上抛 renderer）。
 */
export type UsageClearResult =
  | { ok: true; deleted: number }
  | { ok: false; error: 'operation-failed' };

/**
 * Request to list models from a remote endpoint. `customHeaders`/`verifySsl`
 * (09-12 子3, design §2 #6) ride the ad-hoc path (first-key setup, no keyId
 * yet): a gateway authenticating via custom headers would otherwise make the
 * discovery request fail forever. The keyId path ignores them — the shell
 * reads the persisted key's own fields.
 */
export type ListRemoteModelsRequest = {
  keyId?: string;
  protocol?: ModelProtocol;
  apiKey?: string;
  baseUrl?: string;
  customHeaders?: Record<string, string>;
  verifySsl?: boolean;
};

/**
 * A model discovered from the remote /v1/models endpoint.
 */
export type RemoteModel = {
  id: string;
  capability: ModelCapability;
  alias: string;
};

/* ── CLI-form provider model discovery（09-12 agy provider W4）── */

/** Legacy Antigravity catalog request; delegates to the same provider discovery as model:discover-cli. */
export type ListCliModelsRequest = {
  cliExecutable?: string;
};

/**
 * Typed failure codes for CLI model discovery (模式 A — each carries renderer
 * guidance, not a raw throw): `not-logged-in` (agy cached credentials missing
 * → run `agy` in a terminal first), `executable-not-found` (path/PATH miss),
 * `discovery-failed` (everything else, `detail` carries the stderr excerpt).
 */
export type CliModelDiscoveryErrorCode =
  | 'not-logged-in'
  | 'executable-not-found'
  | 'discovery-failed';

/** Legacy envelope. The detected executable is readonly metadata; empty settings retain auto selection. */
export type CliModelDiscoveryResult = (
  | { ok: true; resolvedExecutable: string; models: RemoteModel[] }
  | { ok: false; error: CliModelDiscoveryErrorCode; detail?: string }
) & {
  /** Full provider metadata; catalog success is not authentication or dispatch authority. */
  discovery?: import('./contracts/cliBridge').CliDiscoveryResult;
};

/* ── CLI-form provider credential probe（09-19 dogfood R4）── */

/** Legacy probe values remain wire-compatible; the retired endpoint only returns error. */
export type CliProbeStatus = 'ok' | 'auth-dead' | 'error';

/** Compatibility error response; no generation, authentication check or stored probe is performed. */
export type CliProbeSnapshot = {
  keyId: string;
  status: CliProbeStatus;
  /** ISO timestamp of the compatibility response. */
  probedAt: string;
  /** Raw failure excerpt (error verdicts only) — tooltip face, not a log face. */
  detail?: string;
};

/* ── agy MCP 工具桥（09-12-agy-mcp-tool-bridge 子4 W4）── */

/** 同意值：allowed = 已同意（假宿副本可写预授权）；declined = 已拒绝（记住，降级纯文本）。 */
export type AgyBridgeConsentValue = 'allowed' | 'declined';

/** 运行前状态机四态（design §4.2/§5.1：declined > conflict > missing-consent > ok）。 */
export type AgyBridgeConsentState = 'ok' | 'missing-consent' | 'conflict' | 'declined';

/**
 * 桥状态读面（agy-bridge:status / consent 写后回显）：状态机四态 + 冲突规则原文（用户
 * deny/ask 压制——UI 列原文指引自行调整，不代删）+ 当前同意值 + 假宿根/同意文件路径
 * （设置页展示用）。
 */
export type AgyBridgeStatusView = {
  state: AgyBridgeConsentState;
  conflicts: string[];
  consent: AgyBridgeConsentValue | undefined;
  homeRoot: string;
  consentFilePath: string;
};

/**
 * agy-bridge:consent 模式 A 结果：写失败 'operation-failed'（warn 记日志不上抛）；
 * 成功附写后状态视图（consent=allowed 而用户 deny/ask 压制时 UI 即时见 conflict 态）。
 */
export type AgyBridgeConsentResult =
  | { ok: true; view: AgyBridgeStatusView }
  | { ok: false; error: 'operation-failed' };

/**
 * agy-bridge:revoke 结果（关闭回收 = 状态翻转回未配置；用户真实全局零写入——无条目
 * 移除面）。活动桥会话存在 → 'active-sessions'（附会话 id——UI 如实说明释放条件：桥会话
 * 闲置超时后自动回收，与对话是否结束无关）；
 * 存储错误 → 'operation-failed'（warn 记原文不上抛——与 consent 通道同语义，不伪装
 * 成活动会话占用）。
 */
export type AgyBridgeRevokeResult =
  | { ok: true }
  | { ok: false; error: 'active-sessions'; activeSessions: string[] }
  | { ok: false; error: 'operation-failed' };

/* ── Closure 文本 Agent（09-19-cli-builtin-tool-whitelist W3；09-25 工作区通道切换瘦身）── */

/**
 * 文本 Agent 状态读面（agy-text-agent:status / enable / disable 写后回显）：
 * - enabled = 开关维（无 declined 记录 = 默认开启）；cliKeyPresent = 启用前提第二半
 *   （存在任一 antigravity-cli provider key）——两者齐备才实际挂 agent。
 * - 09-25 通道切换（工作区注入，每 spawn 现写进程临时 cwd）：注入构造上恒 current，
 *   无文件态/遮蔽/agent 路径面——原 `fileState`/`shadowedBy`/`agentFilePath` 三字段随
 *   全局通道守门机械退役删除。
 */
export type AgyTextAgentStatusView = {
  enabled: boolean;
  cliKeyPresent: boolean;
  /** 同意状态文件路径（仅记显式 declined；披露与排障用）。 */
  consentFilePath: string;
};

/**
 * agy-text-agent:enable 结果（09-25 通道切换后 = 纯同意翻转）：清 declined 记录，无
 * 文件副作用（工作区注入由 resolver 在每次 spawn 前现写，开关即刻对新 spawn 生效）；
 * operation-failed = 同意存储写失败（warn 记日志不上抛）。成功附写后状态视图。
 */
export type AgyTextAgentEnableResult =
  | { ok: true; view: AgyTextAgentStatusView }
  | { ok: false; error: 'operation-failed' };

/**
 * agy-text-agent:disable 结果（09-25 通道切换后 = 纯同意翻转）：记 declined（后续
 * spawn 恒走无 agent 车道），无文件副作用。
 */
export type AgyTextAgentDisableResult =
  | { ok: true; view: AgyTextAgentStatusView }
  | { ok: false; error: 'operation-failed' };

/* ── Generation IPC payloads ── */

import type { ModelRef } from './ipc/agentSessionTypes';

export type {
  AgentBehaviorMode,
  AgentSessionSummaryDto,
  CreateAgentSessionInput,
  GenerateTextPayload,
  ModelRef,
} from './ipc/agentSessionTypes';

export type GenerateImagePayload = {
  ref: ModelRef;
  request: ImageGenerationRequest;
};

export type GenerateEmbeddingPayload = {
  ref: ModelRef;
  request: EmbeddingRequest;
};

/**
 * Story-sync IPC payload.
 */
export type RunStorySyncPayload = {
  ref: ModelRef;
  runId: string;
  chapterId: string;
  candidate: Record<string, unknown>;
  context: Record<string, unknown>;
  fieldVersions: Partial<Record<string, number>>;
};

export type RunStorySyncResult = {
  patches: NovelStorySyncPayload['patches'];
  summary: string;
  fallbackToRules: boolean;
};

// ── Story 4.0 写章战术链段：dogfood IPC `closure:run-chapter-chain`（design §4.8 / implement.md 6.2）──
//
// 无工作台 leader session 时（4.0 工作台 UX defer E3/4.1），dogfood + 测试经此 IPC 触发链段：
// handler loadProject → assembleChapterChainArtifacts → runtime.runChapterChain(stubParentSession, artifacts)。
// 结构镜像 leader `write_chapter` tool（agent）——两入口共用 assembleChapterChainArtifacts 纯函数。

/**
 * `closure:run-chapter-chain` 请求体。
 *
 * - projectPath：项目根绝对路径（loadProject 读 `<projectPath>/project.yaml`）。
 * - episodeId：本章目标 episode（refs episode_outlines[].id）。
 * - chapterBrief：leader 填的 LLM 段（#1-5,10）；缺 → 空 brief（brief-compiler 仅填 #6 from scene_graph）。
 * - sceneIds：可选场过滤（4.0 未用——brief-compiler 按 episodeId 匹配场；预留 4.1 细化）。
 * - chapterId：可选，用户工作台选章直传（4.1 Step 4；绕过 episode.index→sort_order 映射推断，优先）。
 */
export type RunChapterChainInput = {
  actionId: string;
  projectPath: string;
  episodeId: string;
  chapterBrief?: ChapterBrief;
  sceneIds?: string[];
  chapterId?: string;
  readContext?: import('./contracts/read-context').ReadContextSelection;
  launchMode?: 'manual_author' | 'ai_draft';
  enforceReadinessValve?: boolean;
  skipReadinessValve?: boolean;
};

/**
 * Story 4.3 Step 3：`closure:resume-chapter-chain` 请求体（design §3.5 / controller resume 设计）。
 *
 * resume/redo/abort 走结构化 IPC（mirror 4.6 PatchReview accept/reject 模式，非 leader LLM 解释）。
 * 镜像 `resumeChapterChainInputSchema`（chapter-chain-artifacts.ts，Zod 单源）。
 *
 * - projectPath：项目根绝对路径（assertSafePath 守卫 + 持久化目录）。
 * - sessionId：chainSnapshot 所在 parent 会话（leader session / dogfood stub parent）——runChapterChain
 *   读 runState.getChainSnapshot(sessionId) 续跑。
 * - chapterId：optional，UI 透传（持久化映射用，同 RunChapterChainInput.chapterId 语义）。
 * - action：continue（续跑）/ redo（重跑 draft-writer，带 feedback）/ abort（清 chainSnapshot 弃链段）。
 * - feedback：redo 时的改稿指令（进 draft-writer user prompt 的 {{revisionFeedback}}；其他 action 忽略）。
 * - revisionIntent：Story 7.1 Route 1——B trigger 选区指挥精修时，用户确认后的 RevisionIntent（进
 *   initialArtifacts['revision_intent']，draft-writer 段落级 directive + splice 消费；其他 action 忽略）。
 *   与 feedback 互斥语义：feedback 是 C trigger 整章自由文本（redo_feedback artifact），revisionIntent 是
 *   B trigger 结构化意图（revision_intent artifact）。两者可共存（feedback 作补充说明）但不强制。
 * - guardOverride：Story 7.2 art-mode——soft-violation pause 后作者「强行放行」（revision_guard_override
 *   artifact → revision-guard force-accept splice）。**仅 action=redo 时透传**（soft-violation pause 时 guard 已
 *   在 completedNodes，continue 会跳过 → splice 不发生；IPC redoOpts 据 guardOverride 切 redo.nodeId）。
 * - editedDraft：链流程重排 W2（R3 终稿手改通道）——人手改正文**全文**（终稿卡编辑面产出），仅
 *   action=accept（终稿 checkpoint 专属动作）合法。shell resume 入口先 F1a 立即落正文再续跑 E 段
 *   （editedDraft 覆写 draft.initial.text + wordCount 机械重算 + 申报类 stale 清理，applyEditedDraft 单源）。
 */
export type ResumeChapterChainInput = {
  projectPath: string;
  sessionId: string;
  expectedRunId?: string;
  chapterId?: string;
  action: 'continue' | 'accept' | 'redo' | 'abort';
  feedback?: string;
  /** Story 7.1 Route 1：B trigger 选区精修的 RevisionIntent（revision_intent artifact 注入）。 */
  revisionIntent?: RevisionIntent;
  /** Story 7.2 art-mode：soft-violation 强行放行（revision_guard_override artifact 注入）。 */
  guardOverride?: 'force-accept';
  /** 链流程重排 W2：终稿手改全文（action=accept 可选载荷；F1a 立即落正文 + E 段对改后正文提取）。 */
  editedDraft?: string;
};

/**
 * Story 7.1 Route 1：`closure:compile-revision-intent` IPC 请求体（B trigger 选区指挥精修）。
 *
 * UI 在 draft checkpoint pause 后，用户在 TipTap 选段 + 写粗指令 → 调本 IPC 派 revision-optimizer 子 agent
 * 编译 RevisionIntent。selectedPassage + userInstruction 是核心入参；chapterContext（本章 brief）+ auditFindings
 * 是 optional 辅助（帮 optimizer 判锁定项背景）。
 *
 * 🔑 Story 7.1 BMad CR F2（范式订正）：scope.anchor 由 **IPC 层纯代码构造**（非 LLM 产）——
 * `selectionFrom/selectionTo`（TipTap ProseMirror 位置）+ `draftText`（整章正文）经 IPC 传入，
 * IPC 用确定性字符串切片构 SelectionAnchor（quote=selectedPassage / prefix=slice(from-N,from) /
 * suffix=slice(to,to+N) / rangeHint={from,to}）。anchor 是非语义机械活归纯代码（ADR-3 /
 * feedback-semantic-llm-nonsemantic-purecode）；LLM 只编译意图（change/locks/rationale），不产 anchor。
 */
export type CompileRevisionIntentInput = {
  projectPath: string;
  sessionId: string;
  /** 作者选中的正文段（改稿范围，渲染 revision-optimizer yaml {{selectedPassage}}，也作 anchor.quote）。 */
  selectedPassage: string;
  /** 作者粗指令原文（硬权威来源，渲染 {{userInstruction}}，也作 provenance.rawUserInstruction 的 ground truth）。 */
  userInstruction: string;
  /** 本章创作意图（brief LLM 段 JSON 串，渲染 {{chapterContext}}，帮 optimizer 判锁定项背景）。optional。 */
  chapterContext?: string;
  /** Reader-Audit 审核发现 JSON 串（渲染 {{auditFindings}}；B trigger 通常空，A trigger 归 7.4）。optional。 */
  auditFindings?: string;
  /** 🔑 F2：选区起始 ProseMirror 位置（IPC 构 anchor.rangeHint.from + 切 prefix）。required（B trigger 必带选区）。 */
  selectionFrom: number;
  /** 🔑 F2：选区结束 ProseMirror 位置（IPC 构 anchor.rangeHint.to + 切 suffix）。required。 */
  selectionTo: number;
  /** 🔑 F2：整章 draft 正文（IPC 构 anchor.prefix/suffix 切片源；splice 目标文本）。required。 */
  draftText: string;
  /** 选区锚点上下文窗口（prefix/suffix 切多少字符，default 50）。optional。 */
  anchorContextChars?: number;
};

/**
 * Story 7.1 Route 1：`closure:compile-revision-intent` IPC 响应。
 *
 * - `intent`：编译出的 RevisionIntent（用户确认关用）；null = 编译失败 graceful（optimizer 不可用 / parse 失败）。
 * - `error?`：失败原因（UI 据此告知「意图编译失败，请重述或手改」）。
 */
export type CompileRevisionIntentResult = {
  intent: RevisionIntent | null;
  error?: string;
};

/**
 * `closure:run-chapter-chain` 响应 = RunSnapshot 摘要（context isolation，design §4.3 / ADR-17）。
 *
 * 镜像 agent `RunSnapshotSummary`（contracts/run.ts）shape——链段只回摘要给调用方，不灌内部 trace /
 * 全量 artifacts。agent RunSnapshotSummary 结构上满足本类型（TS 结构兼容）。
 *
 * CR-15a 落地公理：`draftText`（初稿/修订稿正文）是 deliverable 非 internal trace——读者/dogfood 须能
 * 检视产出正文（[[project-prose-landing-axiom]]），prose 豁免 context isolation。
 *
 * CR-15b（4.1 Step 4）：`chapter_accept` = accept 持久化载荷（chapterId + candidate + storyDecisions），
 * 亦为 deliverable 非 internal trace——入口层（IPC 直接写盘 / leader 转 field_patch 走 patch review）
 * 据此持久化 chapters/*.md + project.yaml + story_decisions。同 draftText 豁免 context isolation。
 */
export type RunChapterChainSummary = {
  incompleteOutput?: import('./contracts/chapter-review-presentation').IncompleteChapterOutput;
  manualAuthor?: import('./contracts/manual-chapter').PiNativeManualChapterAuthorRef;
  storySyncDraft?: import('./contracts/workbench').WorkbenchDraftRef;
  runId?: string;
  modelSelections?: import('./contracts/piDialoguePorts').ChainModelSelected[];
  modelFallbacks?: import('./contracts/piDialoguePorts').ChainModelFallback[];
  status: string;
  routeDecision?: {
    decision: string;
    reason: string;
    /**
     * dogfood R2 #107 / R1.1c：route 判正文偏离计划（deviation=true）时投影——#107 no-chapter
     * 自动建章的入口层补产 storyDecisions 数据源（buildAcceptStoryDecisions 单源消费）。
     * 只在 true 时出现（false/缺省省略——route 非 accept 终态本就无此语义）。additive optional
     * （零 migration）。镜像 agent RunSnapshotSummary.routeDecision.deviation（两处平行 type 同步）。
     */
    deviation?: true;
  };
  reviewVerdict?: string;
  draftTitle?: string;
  draftWordCount?: number;
  /** 初稿/修订稿正文（CR-15a：prose 是 deliverable，豁免 context isolation）。 */
  draftText?: string;
  /**
   * accept 持久化载荷（CR-15b：route=accept_as_truth 时，链段 onAccept 产；deliverable，豁免 context isolation）。
   * 入口层据此持久化：IPC 调 acceptChapterCandidate 写盘 / leader 转 field_patch metadata 走 patch review。
   * route 非 accept / chapterId 映射失败 → 缺省（持久化阻断，调用方报明确错误）。
   */
  chapter_accept?: ChapterAcceptArtifact;
  /**
   * route=escalate_user 时附带：Reader-Audit 灰区 findings grounding（quote/location/severity），
   * 供裁决器子 agent 初审 + 用户裁决（Story 4.6）。非 escalate 缺省。
   */
  escalateFindings?: EscalateFinding[];
  /**
   * Story 9.6（复审 B1 选型 b）：「需查证」清单（severity=info ∧ flag='needs-verification' 的
   * authenticity finding 机械投影）。全路径抽取（非 escalate 专属——需查证是研究 TODO 非裁决项），
   * 呈现走 write_chapter 输出「本章 N 处建议查证」清单段。无命中缺省。additive optional（零
   * migration）。镜像 agent RunSnapshotSummary.needsVerification（两处平行 type 同步，B01 纪律）。
   */
  needsVerification?: NeedsVerificationItem[];
  /**
   * Story 9.6（09-25 CR 批 CR-7）：「需查证」**真总数**——needsVerification 列表 cap 10 控量，
   * 本字段携带全量扫描的真命中数（> 列表长 = 被控量截断）。渲染层头行「本章 N 处建议查证」用
   * 真总数（cap 后列表长度会静默缩水真值）。needsVerification 缺省时缺省。镜像 agent
   * RunSnapshotSummary.needsVerificationTotal（两处平行 type 同步，B01 纪律）。
   */
  needsVerificationTotal?: number;
  /**
   * Story 4.3：status='paused' 时链段暂停的 checkpoint 阶段（brief/draft/verdict）。供 leader / UI 决定 review
   * 形态（draft→prose-review 面板 / brief→对话软门 / verdict→PatchReview）。非 paused 缺省。
   * additive optional（零 migration）。镜像 agent RunSnapshotSummary.pausedStage。
   *
   * Story 7.2：加 'revision-guard'（段落级改稿保义门 soft-violation pause → art-mode 卡）。UI 据 pausedStage
   * = 'revision-guard' 展 guard 确认卡（findings + before/after + 强行放行/改/取消）。
   *
   * 链流程重排 W2：加 'final'（终稿人审——route accept 后、E 段前；正文可编辑 + accept 可携
   * editedDraft）。旧 'draft'/'verdict' 已退出 deriveCheckpointPolicy 停点集（枚举值保留兼容旧载荷）。
   */
  pausedStage?: 'brief' | 'draft' | 'final' | 'verdict' | 'revision-guard';
  /**
   * 链流程重排 W2（plan-review M5）：终稿 checkpoint（pausedStage='final'）的审读摘要——终稿卡呈现
   * 「AI 自审收敛了几轮、结论如何」。镜像 agent RunSnapshotSummary.reviewSummary（两处平行 type
   * 同步，B01 纪律）。非 final pause 缺省。
   */
  reviewSummary?: { verdict: string; reasons: string[]; loopCount: number; capExhausted: boolean };
  /**
   * 链流程重排 W2（R2 去味门禁）：终稿 checkpoint 的 lint 终态报告 digest（命中计数 + 高优命中摘录）。
   * 镜像 agent RunSnapshotSummary.lintReport。非 final pause 缺省。
   */
  lintReport?: string;
  /**
   * 链流程重排（W2 引入 / W3 接真判决）：去味门禁信号——终轮 review.latest 含 L2 确认的 lint 来源
   * 条目（finding.source==='lint' 且 severity=block/warn——判真伪归 multi-review L2，判源不判义）。
   * hardEscalate='auto' 的 cap 超限两支（终弃 vs 采信）消费。缺省 = 门禁过 / 无 lint 确认（保守采信）。
   * 镜像 agent RunSnapshotSummary.lintUnresolved。
   */
  lintUnresolved?: true;
  /**
   * 链流程重排 W2（R4c 落盘拆两步 / AC2c）：E 段提取失败章标——route accept 已过（终稿已定）但
   * E 段节点 error 中断。入口层据此走 post-hoc 落正文 + 章标 stale + 指引 re-extract 修复通道
   * （W4 落地）。镜像 agent RunSnapshotSummary.derivationStale。
   */
  derivationStale?: true;
  /**
   * Story 4.3：draft checkpoint pause 时的正文（review payload，豁免 context isolation 同 CR-15a prose 是 deliverable）。
   * 源 `artifacts['draft.initial'].text`。非 paused 缺省。镜像 agent RunSnapshotSummary.draftContent。
   */
  draftContent?: string;
  /**
   * Story 4.3：brief checkpoint pause 时的 chapter_brief artifact（review payload，豁免 context isolation）。
   * 非 paused 缺省。镜像 agent RunSnapshotSummary.briefContent。
   */
  briefContent?: unknown;
  /**
   * Story 7.2：pausedStage='revision-guard' 时的保义门载荷（soft-violation findings + 改前/改后 + L1 幅度）。
   * 供 UI art-mode 确认卡展示（作者据此决定强行放行/改/取消）。deliverable 非 internal trace（同
   * draftContent/escalateFindings 豁免 context isolation）。非 revision-guard pause 缺省。
   * 镜像 agent RunSnapshotSummary.revisionGuard。
   */
  revisionGuard?: RevisionGuardArtifact;
  /**
   * Story 2.2 WP-E（CR-08-16-201）：resume 终态透传 story-sync 提取载荷（mirror agent
   * RunSnapshotSummary.storySync 的 deliverable 豁免——suggest 档链段必在 draft checkpoint
   * pause，终态提取只能经 resume IPC 回到 UI/落盘点，write_chapter 的 applier 走不到）。
   * 由 resume IPC handler 消费（转 story_sync_apply），非 paused/completed 直跑路径缺省。
   */
  storySync?: NovelStorySyncPayload;
  /**
   * Story 2.2 WP-E（CR-08-16-201）：resume 终态反哺的**人审档**产出——shell 消费 storySync 后
   * 把投影 envelope 组（FULL data + fieldVersion=diskVersion+1，mirror write_chapter suggest 档
   * metadata.storySyncPatches 形态）挂在这里返给 UI；chapterReviewSlice.runResume 路由进
   * PatchReview（setPendingPatch merge）。auto 档直落时不设（走 storySyncLanded）。
   */
  storySyncReview?: { note: string; patches: FieldPatchEntry[] };
  /**
   * Story 2.2 WP-E（CR-08-16-201）：resume 终态反哺的 **auto 直落档**产出（已落盘字段清单 +
   * 章节出处）——UI toast 告知（非静默）。suggest 档不设（走 storySyncReview）。
   */
  storySyncLanded?: { note: string; fields: string[] };
  /**
   * dogfood R2 #93（P0-2）：resume 终态 chapter_accept 的落盘去向标记。true = shell 侧已直落
   * chapters/（auto 档 dogfood stub 会话语义 / auto-trust 采信 accept）；缺省 = 未落盘——envelope
   * 仍在 `chapter_accept` 字段，待 UI 路由进 pendingPatch 人审（suggest/readonly leader 会话，
   * mirror write_chapter metadata field_patch 路径——resume 车道跑在 leader 工具调用生命周期外，
   * envelope 只能经 resume summary 返 UI）。UI（chapterReviewSlice.runResume）据此分流：未落盘 →
   * stage 审核卡；已落盘 → toast 告知（非静默）。
   */
  chapterPersisted?: true;
  /**
   * Story 8.2：本章写时声明的弧节拍（arc-emergence-node 产经 arcRegistry 透传；无则空数组）。
   * 供入口层关口判定（卷弧 close beat → arc-audit-agent 大审）+ 停滞检测。镜像 agent
   * RunSnapshotSummary.arcEmergenceBeats（两处平行 type 同步，B01 纪律——arc-registry.ts
   * ArcBeat 单源）。
   */
  arcEmergenceBeats?: ArcBeat[];
  /**
   * Story 8.4 Step 3（A7 档案议题通道）：出发核查（资料员）verdict 的 archive_issues 透传（设定卡
   * 疑似过时/与正文矛盾）。deliverable 非 internal trace（同 escalateFindings 豁免）——leader/用户
   * 须看见处理（资料员只报告不改档案）。空/缺不抽（零痕迹）。additive optional（零 migration）。
   * 镜像 agent RunSnapshotSummary.archiveIssues（两处平行 type 同步，B01 纪律——research-brief.ts
   * archiveIssueSchema 单源）。
   */
  archiveIssues?: ArchiveIssue[];
  /**
   * Story 8.4 C2（design §3.3）：提取器 storyTime 漂移 warning 透传（本章提取的世界状态事件时间落在
   * 本章场景 storyTime 窗外——提取误差 / scene_graph 过时 / 跨章误归属，机械层不区分）。零阻断零噪音
   * （warning 不停链；对齐/无数据章缺省不抽）。additive optional（零 migration）。镜像 agent
   * RunSnapshotSummary.driftWarnings（两处平行 type 同步，B01 纪律——storytime-drift.ts 单源）。
   */
  driftWarnings?: StoryTimeDriftWarning[];
  /**
   * Story 8.4 Step 4（A8）：draft pause 因出发核查挂起（矛盾/超限）时的挂起载荷（用户决断所需证据，
   * deliverable 豁免 context isolation——mirror escalateFindings）。全档位暂停（含 auto），恢复 = redo
   * 重跑该章。非挂起 pause / 非 paused 缺省。镜像 agent RunSnapshotSummary.researchSuspension
   * （两处平行 type 同步，B01 纪律——research-brief.ts researchSuspensionSchema 单源）。
   */
  researchSuspension?: ResearchSuspension;
  /**
   * Story 8.4 B1（design §2.1）：热层编译报告透出（源 artifacts['compile_report']，brief-compiler-node
   * 汇总点产；mirror 章摘要 tokenEstimate 先例）。segments 各段 token 估算 + total（两编译点之和）+
   * degraded（降级动作记录，缺失 = 未降级 L0）+ overloaded（L3 复杂场景标记——建议拆章人审）。artifact
   * 缺（旧链 / bypass 路径）缺省。additive optional（零 migration）。镜像 agent RunSnapshotSummary
   * .compileReport（两处平行 type 同步，B01 纪律——research-brief.ts compileReportSchema 单源守形）。
   */
  compileReport?: CompileReport;
  /**
   * 写章链中途因 error / aborted 停止但已有已完成节点或半截正文快照时为 true——
   * 指示 durable checkpoint 未封存墓碑，可直接经 resume-chapter-chain action='continue' 从断点续跑。
   */
  resumable?: boolean;
  /** 中途报错或停止时所处/失败的节点 id（供 UI 展示「从第 X 步续跑」及诊断）。 */
  failedNodeId?: string;
  /** 快照内已完成节点数（completedNodes.length）。 */
  completedNodeCount?: number;
  /** 快照内已完成节点 id 列表（供前端精确判定续跑进度）。 */
  completedNodes?: string[];
  /** 写手节点长流中断时是否已暂存半截正文（≥300 字保护通道）。 */
  partialDraftSaved?: boolean;
  /** Wave 7 M7：当 status='blocked' 且由正式动笔前总阀门拦截时附带完整阀门诊断与 A/B 双轨补齐清单。 */
  readinessValve?: PreWriteReadinessIpcResult;
  errors: string[];
};

export * from './contracts/user-preferences';
import type { UserPreferencesConfig, WindowMaterialState } from './contracts/user-preferences';

/** A font file the user imported into the app's font folder. */
export type ImportedFont = {
  /** CSS font-family name (derived from the file stem). */
  family: string;
  /** `data:` URL of the font file, ready to feed an @font-face src. */
  dataUrl: string;
};

/* ── Update check IPC ── */

/** @deprecated Legacy custom-manifest shape — kept for type back-compat, no longer fetched. */
export type UpdateManifest = {
  /** Latest available version (semver-like, e.g. "0.2.0"). */
  latestVersion: string;
  /** External URL the user follows to download the new build. */
  downloadUrl: string;
  /** Optional human-readable changelog. */
  releaseNotes?: string;
};

export type UpdateCheckResult =
  | { status: 'up-to-date'; currentVersion: string; latestVersion: string }
  | {
      status: 'available';
      currentVersion: string;
      latestVersion: string;
      /** True when the major version increased (current -> latest). Drives the prominent guided banner. */
      isMajor: boolean;
      releaseNotes?: string;
      /** Fallback download page, used by portable builds that cannot self-update. */
      downloadUrl?: string;
      /** True for portable/dir builds: no in-app download; user opens downloadUrl manually. */
      manual?: boolean;
    }
  | { status: 'not-configured' }
  /** Running unpackaged (dev) — electron-updater is unavailable. */
  | { status: 'dev'; currentVersion: string }
  | { status: 'error'; message: string };

/** Progressive update lifecycle events pushed from main -> renderer over `update:event`. */
export type UpdateEvent =
  | { type: 'checking' }
  | {
      type: 'available';
      currentVersion: string;
      latestVersion: string;
      isMajor: boolean;
      releaseNotes?: string;
      manual?: boolean;
      downloadUrl?: string;
    }
  | { type: 'not-available'; currentVersion: string }
  | { type: 'download-progress'; percent: number }
  | { type: 'downloaded'; latestVersion: string }
  | { type: 'error'; message: string };

/* ── Git IPC types ── */

export type GitCommitEntry = {
  oid: string;
  parents: string[];
  message: string;
  author: string;
  timestamp: number;
  tag?: string;
};

export type GitFileDiff = {
  filepath: string;
  status: 'added' | 'modified' | 'deleted';
};

/** A single regex search hit within a project file. */
export type ProjectSearchResult = {
  /** Path relative to the project directory. */
  path: string;
  /** 1-based line number. */
  line: number;
  /** Trimmed matching line text. */
  text: string;
};

/**
 * Canonical type for the preload API surface exposed via contextBridge.
 */
export type ProjectMutationResult = { ok: true } | { ok: false; error: string };

/**
 * Story 3.1: leader runLoop behavior mode — orthogonal to SessionPermissionMode
 * (which gates tool permission). normal = execute directly; discuss = converse
 * without writing; plan = restate a plan first, then execute on confirmation.
 * See design.md WP1.
 */
// AgentBehaviorMode single source lives in ./ipc/agentSessionTypes (re-exported above).

/**
 * Story 3.5: 参与档位别名（zod 单源在 contracts/batch-runs.ts participationGearSchema；
 * 此处 alias 保 ipc.ts 既有命名惯例——mirror AgentBehaviorMode 但不重复定义枚举值，
 * interface-contracts「No different-name-same-semantics」以 re-export 满足）。
 */
export type { ParticipationGear, BalancedAskCategory } from './contracts/batch-runs';

/* ── C1.2 lint（llmlint 静态扫描）IPC payload types ── */

/** scan-full 附带的章定位面（issue 跳转 / fix 确认文案用；报告本体 LintFullReport 只含 chapterId）。 */
export type LintChapterFile = {
  chapterId: string;
  title: string;
  /** 章正文绝对路径（project.yaml novel.chapters[].sections[0].content_file 解析产物）。 */
  filePath: string;
};

/**
 * scan-full 跳章/未覆盖条目（CR-011，additive optional——handler 恒填，旧构造者可缺省）。
 * reason 稳定码：'no-content-file'（无 id/无 sections[0].content_file）/ 'escapes-project-dir'
 * （路径穿越防御）/ 'not-landed'（正文文件不存在）/ 'unreadable'（读失败/编码不可解）/
 * 'scan-failed'（引擎对该章抛错）/ 'multi-section'（多 section 章只扫 sections[0]——跟随
 * batch 先例，多余 section 的正文未扫，note 计数）。UI（C1.3/batch B）按 reason 呈现。
 */
export type LintSkippedChapter = {
  chapterId: string;
  reason: string;
  note?: string;
};

/** `lint:scan-full` 结果（模式 A：失败带稳定 error code，不抛）。 */
export type LintScanFullResult =
  | {
      ok: true;
      report: LintFullReport;
      chapterFiles: LintChapterFile[];
      /** 引擎 dry-run 投影的机械修复补丁（fixability:auto；作者确认后经 lint:apply-fix 应用）。 */
      fixPatches: LintFixPatch[];
      /** 未入扫描的章及原因（CR-011：跳章不再静默；handler 恒填，消费侧 ?? [] 防御旧载荷）。 */
      skipped?: LintSkippedChapter[];
    }
  | {
      ok: false;
      error: 'no-project' | 'project-not-found' | 'engine-unavailable' | 'operation-failed';
      message?: string;
    };

/** apply-fix 单章应用结果（引擎按当前正文重放确定性修复——changes=0 表示已无可修项未写盘）。 */
export type LintApplyFixChapterResult = {
  chapterId: string;
  filePath: string;
  changes: number;
  written: boolean;
  note?: string;
};

/** `lint:apply-fix` 结果（模式 A）。 */
export type LintApplyFixResult =
  | { ok: true; results: LintApplyFixChapterResult[] }
  | {
      ok: false;
      error:
        | 'no-project'
        | 'project-not-found'
        | 'engine-unavailable'
        | 'invalid-patches'
        | 'operation-failed';
      message?: string;
    };

/**
 * `lint:model-probe` 结果（CR-014，additive）：review-judge 档解析 + resolveModel
 * 是否成功（shell 单源——与 lint:classify 同一解析链；纯配置解析，不发网络请求）。
 * renderer 端不再自启发式探测（旧「任一启用模型」与 shell 端 default 哨兵语义会漂移）。
 */
export type LintModelProbeResult = { available: boolean };

export type WorkbenchDesktopApi = Required<
  Pick<
    NativeDialoguePorts,
    | 'readNativeWorkbench'
    | 'requestNativeWorkbenchExecution'
    | 'answerNativeWorkbenchExecution'
    | 'revokeNativeWorkbenchExecution'
    | 'writeNativeWorkbenchDraft'
    | 'readNativeWorkbenchDraft'
    | 'discoverNativeWorkbenchDrafts'
    | 'sendNativeWorkbenchMessage'
    | 'readNativeWorkbenchMessage'
    | 'browseNativeWorkbenchDrafts'
    | 'listNativeWorkbenchMessages'
    | 'controlNativeWorkbenchTask'
    | 'readNativeWorkbenchTarget'
    | 'readNativeWorkbenchDiscussion'
    | 'readNativeWorkbenchTaskView'
    | 'readNativeWorkbenchChildRoundTarget'
    | 'readNativeWorkbenchChildRoundAction'
    | 'readNativeWorkbenchCheckpointHistory'
  >
>;

export type SourceUpdateNativeDesktopApi = Required<
  Pick<
    NativeDialoguePorts,
    | 'prepareNativeSourceUpdate'
    | 'readNativeSourceUpdate'
    | 'findNativeSourceUpdates'
    | 'startNativeSourceUpdate'
    | 'cancelNativeSourceUpdate'
    | 'reconcileNativeSourceUpdate'
  >
>;
export type SourceUpdateDesktopApi = Omit<
  SourceUpdateNativeDesktopApi,
  'readNativeSourceUpdate'
> & {
  readNativeSourceUpdate(
    input: import('./contracts/source-update-ui').SourceUpdateReadInput,
  ): Promise<import('./contracts/source-update-ui').SourceUpdateReadView>;
  inspectSourceUpdates(
    input: import('./contracts/source-update-catalog').SourceUpdateCatalogInput,
  ): Promise<import('./contracts/source-update-catalog').SourceUpdateCatalogResult>;
};

export type {
  ClosureDesktopApi,
  ElectronCreditNoticeItem,
  ElectronCreditNoticeResponse,
  ExternalMcpConfigSource,
  ExternalOpenPayload,
  ImportFileBufferEntry,
  LocalRuntimeKind,
  LocalRuntimeProbeItem,
  PickedImportFile,
  PowerMonitorEventType,
  RunAuditRescueBridgeFn,
  RunAuditRescueOutcome,
  RunAuditRescueSinglePayload,
  RunAuditRescueTwoArgPayload,
  RunEpisodeBatchReviewOutcome,
  SaveWritingRulesOutcome,
  SystemFontEntry,
  VisualStudioDesktopApi,
  ReadFileChunkInput,
  ReadFileChunkResult,
} from './ipc/desktopApi';

/**
 * `agent:stream-message` invoke 返回值（dogfood T1 Stage 3 D4 + CR-T1-013 契约同步）。
 *
 * - completed/aborted/error：run 已走完的终态（message 为 error/aborted 附言）。
 * - rejected：**run 未启动**的结构化拒绝——两种 code：
 *   - `project_run_active`：D4 同项目单 run 闸（shell projectActiveRuns）占用，heldBySessionId
 *     为占用者（会话 id 或链租约 id `chain-run:closure:*`——后者不可跳转，UI 换文案不提供跳转钮）。
 *   - `session_run_active`：该会话自身 runState 已有活跃 run（重叠 invoke）——UI 按「已占用」
 *     处理，不 purge 流占位、不显错误横幅。
 *
 * 拒绝族机器串词表（09-21-subagent-bg-decouple W3 扩）：`bg_capacity|heldBy=<childSessionId>`
 * ——bg 车道（后台子会话，shell acquireBgRun）超帽 MAX_BG_PER_PROJECT 的结构化拒绝，与
 * leader 车道两 code 分道（bg 会话不占 leader 互斥）。**当前通道未发射，词表预留**（CR-18）：
 * stream-message 车道不产 bg_capacity——生产拒绝面现状 = agent 包工具层 BgCapacityError
 * （spawn_agent_bg 超帽响亮拒绝），shell 泵路径满帽仅 logger.warn 不上行；保留机器串词表供
 * 未来 bg 车道 IPC 直驱面与 UI 文案映射对齐，消费方不得对未发射前缀做 === 分支依赖。
 */
export type StreamAgentMessageResult =
  | { status: 'completed' | 'aborted' | 'error'; message?: string }
  | {
      status: 'rejected';
      code?: string;
      heldBySessionId?: string;
      projectPath?: string;
      admission?: 'not-started';
      reason?: string;
    };

/**
 * `agent:delete-session` invoke 返回值（U-501 / task 09-25 W2，design §3——typed result 模式 A）。
 *
 * - `ok:true`：删除完成——`deleted` 为实际删除的会话 id 全集（自身在前；cascade 开启时含
 *   全部 child 后代。自身内存/磁盘均无时如实不含自身）。
 * - `ok:false`：结构化拒绝——reason 词表单源本类型：
 *   - `chain-run-active`：目标（或 cascade 级联将波及的后代）是在途写作链的 stub 会话——
 *     先停止链再删。UI 人话文案消费此 reason，不做文本匹配。
 *
 * ⚠ `cascade` 需 `projectPath`（后代枚举读磁盘）；`projectPath` 缺席时强制 cascade **降级单删**
 * （runtime 级联分支以 projectPath 为门——内存态删除无项目面，shell 侧 warn 记档后照常执行）。
 */
export interface SessionDeletePreviewResult {
  ok: boolean;
  draftCount: number;
  draftTitles: string[];
}

export type DeleteAgentSessionResult =
  | { ok: true; deleted: string[] }
  | { ok: false; reason: 'chain-run-active' };

export type SessionTitleSource = 'fallback' | 'auto' | 'manual';

export type RenameAgentSessionResult =
  | { ok: true; sessionId: string; title: string; titleSource: 'manual' }
  | { ok: false; reason: 'invalid-title' | 'not-found' };

/**
 * `agent:resolve-question` 提交载荷（9.3 强制选择互动 / task 09-22-e9-3 W3，design §2.2）。
 *
 * 作者对方法论提问的提交，两态（aborted 不走本通道——中止由 run abort 链解挂）：
 * - `candidate`：作者选了第 index 个候选（0-based）。只传 index 不传文本——候选 headline
 *   单源在 runtime 的 pending 提问状态里，shell handler 据 sessionId+questionId 查回文本
 *   后组装完整答案（防 UI 侧文本漂移）。index 越界 / 提问已不在 → handler 响亮抛错。
 * - `write`：作者自写答案（与选候选平级的一等入口；选候选后改写提交也按 write 计）。
 *
 * 9.3 CR 批 A（2026-09-23）单源化：Zod schema 为正式表示（discriminated union），类型由
 * schema 推导不再手写——防两表示漂移；shell handler 样验消费的落点（handler 接线归后续批）。
 */
export const resolveQuestionAnswerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('candidate'),
    /** 作者选中的候选位次（0-based，对齐 pending 提问的 candidates 数组下标；越界 handler 响亮拒）。 */
    index: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('write'),
    /** 作者自写答案（与选候选平级的一等入口）。非空——空过被必选语义拦，不产空载荷。 */
    text: z.string().trim().min(1),
  }),
]);

export type ResolveQuestionAnswer = z.infer<typeof resolveQuestionAnswerSchema>;

/**
 * `agent:list-skills` 载荷单元素（9.1 W1 CR-12 收紧：shared-contracts 单源，runtime
 * interface / preload / UI api 三面同型——此前 UI 侧手写镜像 + `as any` 双 cast 兜两形态）。
 * 列表本体 = `AgentSkillInfo[]`（runtime `listSkills` 返回数组，无信封）。
 */
export type AgentSkillInfo = {
  name: string;
  description?: string;
  location: string;
  format: string;
  source?: 'project' | 'external' | 'bundled';
  /** 能力标签（skill frontmatter capabilities；runtime 恒发——UI 面当前不消费，wire 透传保留）。 */
  capabilities: string[];
  /** 方法论分类标记（E9.2）；非方法论 skill 缺省。 */
  kind?: 'methodology';
  /** 适用场景自由描述（9.5 动态选方法论元数据；禁作机械过滤键——spec methodology-skills 红线）。 */
  appliesTo?: string;
  /** 目标 creative-element 声明（落地路由键）。 */
  produces?: string;
  /** Wave 18D: 显式标记由 `/learn` 结晶落盘的项目技能（frontmatter `learned: true`）。 */
  learned?: boolean;
};

/**
 * `agent:get-methodology-recommendation` 载荷（E9.5 LLM 动态选方法论 W3 / design §4）。
 *
 * per-project 最新**成功**判定推荐（agent 包 methodologyRecommendation 的 per-project map
 * 单源投影）。`null`（在方法签名上，非本类型内）= 未判定过 / 判定降级 / 无 leader 会话
 * 判定——D6：UI 推荐位只暴露成功态，降级兜底在 leader 对话面。
 */
export type MethodologyRecommendationItem = {
  /** 候选集内的方法论 skill 名（判定输出已经过 ∈ 候选集校验）。 */
  name: string;
  /** 推荐理由（判定 LLM 产出，≤200 字符）。 */
  reason: string;
};

export type MethodologyRecommendationPayload = {
  /**
   * 判定输入指纹（sha256——灵感/类型/事实/候选集任一变更自然换推荐）。UI 当前不消费，
   * wire 透传保留（调试与未来消费面）。
   */
  fingerprint: string;
  /** 排序即优先次序（判定 LLM 排的，1-3 条）。 */
  items: MethodologyRecommendationItem[];
  /** 判定成功时间戳（ms epoch）。 */
  generatedAt: number;
};

/* ── 风格卡片 MVP（08-28 C 路）：request_style_input 事件链契约 ── */

/**
 * `style_input_requested` tool:event 载荷（风格卡片 MVP）。
 *
 * 链路：leader `request_style_input` 工具 → shell handler（toolExecution）→ notifyUI
 * （tool:event 既有推送通道，零新 IPC/preload 面）→ renderer useToolEvents（过
 * current-project 匹配守卫）→ 风格片段对话框（StyleInputDialog）弹出。
 *
 * - projectPath：工具执行的 projectDir（消费侧项目匹配守卫用）。
 * - prompt：leader 可选传的一句提示语，显示在对话框顶部（告诉作者贴什么样的片段）。
 */
export type StyleInputRequestedEvent = {
  type: 'style_input_requested';
  projectPath: string;
  prompt?: string;
};

/**
 * 风格片段结构化 user message 的标记行约定（风格卡片 MVP，D4 原文直传 / D6 对话框收集）。
 *
 * `agent:stream-message` 的 content 只收纯文本——fragment/notes 分离字段以**标记行**结构化。
 * 对话框提交侧用 buildStyleInputMessage 构造；按 sourceMessageId 机械提取原文的一侧
 * （dispatch_style_analyzer）**直接 import parseStyleInputMessage 解析，勿自行复制格式**
 * （单源防两处漂移）。形态：
 *
 * ```
 * [style-input-fragment]
 * <fragment 逐字原文（内部换行原样保留）>
 * [style-input-notes]
 * <notes（可省略整段；有 marker 行时可为空串）>
 * ```
 *
 * - fragment 两标记行之间**逐字节**保存（构造端已 trim，解析端不再 trim——保 verbatim）。
 * - 无备注时 notes 标记行整段省略。
 * - 标记行判定**独占一行**（行首 + 行尾即 `\n`/串尾；带余文或尾随空白不算标记行）——
 *   防手打文本里的伪标记被误认成结构边界（CR-011）。
 * - fragment/notes 含与标记行 trim 相等的独立行 → 构造**抛错**（响亮拒绝，不静默坏解析）。
 */
export {
  STYLE_INPUT_FRAGMENT_MARKER,
  STYLE_INPUT_NOTES_MARKER,
  buildStyleInputMessage,
  parseStyleInputMessage,
  type StyleInputMessage,
} from './contracts/material-style-constants';

export type FileTreeEntry = {
  name: string;
  path: string;
  isDir: boolean;
  children?: FileTreeEntry[];
};

export type SaveBase64ImageInput = {
  b64Json: string;
  mimeType: string;
  /**
   * `inbox/images` = Agent 对话图片附件落位（task 09-01 B 波 R2.3——用户可见、持久、
   * 可删；与 temp 生成图 / assets 资产图正交，不互转）。shell handler 已支持（B3 落
   * ALLOWED_IMAGE_DIRS + notify 参数），此处仅补齐契约字面量。
   */
  directory: 'temp/images/generation' | 'assets/images' | 'inbox/images';
  fileName?: string;
  /**
   * 09-01 B4：落盘后显式广播 `file:changed`（chat 进件路径传 true——文件树即时可见，
   * 不赌平台 watcher 差异）。默认不开：既有消费者（AssetsPanel 拖入 / ImageGenEditor）
   * 自带重载，无差别事件会白触发资产页全量重载（design §2.1 / 复查 M4）。
   */
  notify?: boolean;
};

export type SavedImageFile = {
  relativePath: string;
  fullPath: string;
  fileName: string;
};

/** Binary file payload returned by `project:read-file-binary`. */
export type BinaryFilePayload = {
  base64: string;
  mimeType: string;
};

/* ── A 波 09-01（task 09-01-agent-chat-attachments）：inbox 附件上传 IPC 载荷契约 ──
 *
 * canonical 类型源在此（OrisonDesktopApi 的三方法 + importFiles 白名单扩参）；shell
 * handler 侧形态单源在 `main/ipc/toolHandlers/parseDocumentHandlers.ts`（三通道）与
 * `main/ipc/projectFileIpc.ts`（import-files）——手动 keep-in-sync（mirror contracts/
 * attachment.ts 契约惯例），preload/index.ts 经本模块类型暴露（本地镜像段已并回）。 */

/**
 * `project:import-files` 传入非空 `allowedExtensions` 白名单时的返回形态（A1 additive）。
 * 不传 / 空数组 = 旧行为，返回 `string[]`（既有文件树拖入消费方零漂移）。
 */
export type ImportFilesResult = {
  /** 拷入成功的文件（项目相对路径，带前导 `/`——与旧 string[] 形态一致）。 */
  imported: string[];
  /** 拒收条目（未拷入、不触发 file:changed）。两种形态（CR-018）：扩展名白名单拒收 =
   *  裸文件名；大小超限 / 批量溢出 = `文件名 (原因)` 带原因后缀（附件路径下 AC2 明确
   *  提示，UI 文案按原因细分）。敏感路径等其余闸维持静默跳过，不混入 rejected。 */
  rejected: string[];
};

/**
 * 解析通道标签（mirror shell `parseDocumentHandlers.ts` 的 `ParseDocVia`，手动
 * keep-in-sync——shell 侧后续迁 shared-contracts 单源时的落点即此处）。
 */
export type ParseDocVia =
  | 'endpoint-mineru'
  | 'endpoint-docling'
  | 'endpoint-custom'
  | 'builtin-pdfjs'
  | 'builtin-mammoth'
  | 'direct-read';

export interface ParseInboxDocInput {
  projectPath: string;
  /** inbox 内项目相对路径（docx/pdf 预解析派生 .md；txt/md preview-only）。 */
  filePath: string;
}

export type ParseInboxDocResult =
  | { ok: true; markdownPath: string; preview: string; via: ParseDocVia; notes: string[] }
  | { ok: false; error: string; kind?: 'scanned' };

export interface ResolveInboxAttachmentInput {
  projectPath: string;
  filePath: string;
}

export type ResolveInboxAttachmentResult =
  | {
      ok: true;
      /** `sha256:<hex>`——内容身份（派生 .md 优先，txt/md 原件；R1.2c）。 */
      contentHash: string;
      /** 原件 mtime（epoch ms）——附件携带 fileMtime 供 staleness 判定。 */
      mtime: number;
      preview: string;
      /** 命中缓存的描述（exact/similar 命中时在）；fresh 未生成时缺省。 */
      description?: string;
      /** 描述生成时间（epoch ms）＝sidecar 条目 generatedAt。 */
      describedAt?: number;
      /** 附件指针指向的材料路径（docx/pdf = 派生 .md；txt/md = 原件）。 */
      derivedPath: string;
      /** 命中形态：exact 精确哈希（零 LLM）/ similar shingle ≥80%（零 LLM）/ false fresh。 */
      reused: 'exact' | 'similar' | false;
      /** 解析备注透传（CR-010）：非 UTF-8 转换提示 / 端点降级备注等——preview 被编码
       *  检测抑制为空时 UI 靠它说明原因（转换引导可达）。无备注时省略。 */
      notes?: string[];
    }
  | { ok: false; error: string; kind?: 'scanned' };

export interface StoreAttachmentDescriptionInput {
  projectPath: string;
  filePath: string;
  /** LLM 生成的一句话定性（UI 侧生成完毕后回写 sidecar 落缓存）。 */
  description: string;
  /** 描述生成时所见文件 mtime（= resolve 返回的 mtime，CR-013 TOCTOU 守卫）：shell
   *  比对现盘 mtime 更新则拒绝回写——防过期描述挂到新内容哈希、staleness 判定恒假。
   *  缺省 = 守卫不启用（additive，旧调用方零影响）。 */
  capturedMtime?: number;
}

export type StoreAttachmentDescriptionResult =
  | { ok: true; contentHash: string }
  | { ok: false; error: string };

/* ── Story 10.1 Wave D（E10.1 摄取基座）：材料库管理面 IPC 载荷契约 ──
 *
 * 六 invoke 通道（shell handler 单源 `main/ipc/materialIpc.ts`）+ material:changed 推送
 * 事件（通道名单源 contracts/channels.ts MATERIAL_CHANGED_CHANNEL，不进 desktopIpcSchema
 * enum——push 同 world:changed 先例）。错误一律模式 A（判别联合 + 稳定 error code，
 * 不向 renderer 抛）。
 *
 * expected_downstream_consumers:
 * - ui 材料 页 + materialsSlice（list/import/delete/reingest/provenance 表单消费面）。
 * - 10.2/10.3 管线后续接入时经 materials:list/get 取材料清单与章界（本面为管理面，
 *   检索消费走 query_craft/query_story 天然含材料 chunk，design §7 消费缝）。 */

/**
 * `materials:list` 入参。scope='project' 时 projectId 必填（registry 5 位 id，mirror
 * worldIpc 直查形态——读参数全绑定无路径安全面）；scope='global' 全局车道（~/.orison/
 * materials/，机器级）。
 */
export interface MaterialsListInput {
  scope: 'project' | 'global';
  projectId?: string;
}

/**
 * 材料行摘要（materials:list 返回行——Material 裁剪投影：剥 chapters/chunkSpans 大数组，
 * 保留列表/徽章/表单所需字段。UI 全行详情走 materials:get）。
 */
export type MaterialSummary = {
  materialId: string;
  scope: 'project' | 'global';
  projectId: string | null;
  kind: string;
  name: string;
  format: MaterialFormat;
  /**
   * provenance.medium（来源类别徽章；开放词表——未知值**原样呈现不推测**，不归「其他」，
   * mirror MaterialRow.mediumLabel 实现：i18n 键回落时显示原文）。
   */
  medium: string;
  /** provenance.tier（三级来源，10.4 预留）。 */
  tier: 'original' | 'community' | 'criticism' | 'unspecified';
  author: string | null;
  lang: string | null;
  originDate: string | null;
  /** 原件路径（相对各自车道根，schema 约定）。 */
  sourcePath: string;
  status: MaterialStatus;
  charCount: number;
  /** 章界计数 + 分章结论（章状态徽章与置信呈现）。 */
  chapterCount: number;
  chapterMethod: MaterialChapterMethod;
  chapterConfidence: MaterialChapterConfidence;
  /** 质量徽章信号（AC8 诚实标注：扫描版 / 非 UTF-8 乱码嫌疑）。 */
  scanned: boolean;
  nonUtf8: boolean;
  /** 解析备注（端点降级 / LLM 兜底挂起原因等，tooltip 呈现）。 */
  parseNotes: string[];
  /** 摄取完成时刻（ISO；列表时间列）。 */
  ingestedAt: string;
};

/** `materials:get` 返回：全行 Material + 派生/原件绝对路径（打开派生 .md / reveal 用）。 */
export type MaterialDetail = {
  material: Material;
  /** 派生 .md 绝对路径（车道根 + .derived/ 镜像布局）；路径不可解析时 null。 */
  derivedAbsPath: string | null;
  /** 原件绝对路径；路径不可解析时 null。 */
  sourceAbsPath: string | null;
};

/** `materials:delete` 结果（D8 四清：原件 + 派生 .md + 登记行 + 双车道 chunk 行）。 */
export type MaterialDeleteResult =
  | { ok: true; removedSourceFile: boolean; removedDerivedFile: boolean }
  | { ok: false; error: 'not-found' | 'invalid-input' | 'operation-failed'; message?: string };

/** `materials:reingest` 结果（registerMaterial 入 per-scope 串行队列执行完毕回执）。 */
export type MaterialReingestResult =
  | { ok: true; outcome: 'registered' | 'reused' | 'orphaned'; materialId: string }
  | {
      ok: false;
      error: 'not-found' | 'unregistered' | 'invalid-input' | 'operation-failed';
      message?: string;
    };

/**
 * `materials:import` 入参。批量拖入的外部文件绝对路径（≤250/批 + 50MB/件 shell 侧强制，
 * AC7 独立上限〔F-06〕）；scope='project' 时 projectId 必填（车道根解析）。
 */
export interface MaterialsImportInput {
  scope: 'project' | 'global';
  projectId?: string;
  absolutePaths: string[];
}

/**
 * 批量导入拒收分类（machine-readable 档位——UI 按档分文案，zh/en materials.yaml
 * `import.rejectedKind.*` 键集与之对拍）。前三档 = 容量/格式闸（mirror materialIngest
 * `MATERIAL_REJECTION_KINDS`）；CR-001/CR-011 细化三档（真实原因可见，不塞进
 * unsupported-format）：
 * - `stem-conflict`：同车道/同批内同 stem 异扩展（`foo.txt` + `foo.md`——派生 .md 镜像
 *   `.derived/<stem>.md` 同路径互覆写，后到者拒收）。
 * - `sensitive`：源在敏感目录（realpath 解析 symlink/junction 后命中）。
 * - `missing`：源 stat 失败/已消失（拖拽列表与拷入之间的 TOCTOU）。
 */
export type MaterialImportRejectionKind =
  | 'unsupported-format'
  | 'too-large'
  | 'batch-overflow'
  | 'stem-conflict'
  | 'sensitive'
  | 'missing';

export type MaterialImportRejectedItem = {
  /** 原文件名（拒收回报对位）。 */
  name: string;
  kind: MaterialImportRejectionKind;
};

/** 拷入成功且登记完成的条目（outcome 语义同 RegisterMaterialResult）。 */
export type MaterialImportedItem = {
  name: string;
  /** materials 根内相对路径（posix）。 */
  relPath: string;
  materialId: string | null;
  outcome: 'registered' | 'reused' | 'orphaned';
};

/**
 * `materials:import` 结果（部分成功语义）。`failed` = 拷入成功但摄取失败（解析/坏档/
 * 扫描件——文件已在 materials/，watcher/backfill 会自愈重试，非拒收档）。
 */
export type MaterialsImportResult =
  | {
      ok: true;
      imported: MaterialImportedItem[];
      rejected: MaterialImportRejectedItem[];
      failed: Array<{ name: string; relPath: string; reason: string }>;
    }
  | { ok: false; error: 'invalid-input' | 'unregistered' | 'operation-failed'; message?: string };

/**
 * `materials:update-provenance` 入参（F-05 UI 后补面）。六字段表单（E10.2a += 简介
 * `description`，多行）——**字段缺省 = 不动**（partial patch 语义）；author/lang/originDate/
 * description 显式 null = 清空（可撤销后补；description 空串在 handler 归一为 null，同型）。
 * medium 开放受控词表（非空字符串）；tier 三级来源枚举。
 */
export interface MaterialProvenancePatchInput {
  materialId: string;
  patch: {
    medium?: string;
    tier?: 'original' | 'community' | 'criticism' | 'unspecified';
    author?: string | null;
    lang?: string | null;
    originDate?: string | null;
    /** 简介（E10.2a，design §3.2）：空串 → null 归一（同 author 三字段语义）。 */
    description?: string | null;
  };
}

export type MaterialProvenancePatchResult =
  | { ok: true; material: Material }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'invalid-patch' | 'operation-failed';
      message?: string;
    };

/**
 * `materials:update-name` 入参（E10.2a，design §3.1）。材料显示名（视频标题等）编辑——name
 * 是 display 列，materialId 路径身份不受影响（重命名不影响幂等/锚定）。校验语义：trim + 非空
 * + 长度 ≤ MATERIAL_NAME_MAX_CHARS（handler 侧强制，越界/空白 → `invalid-input`，模式 A）。
 */
export interface MaterialUpdateNameInput {
  materialId: string;
  name: string;
}

export {
  MATERIAL_NAME_MAX_CHARS,
  MATERIAL_ONLINE_IMPORT_MAX_BATCH,
  ONLINE_IMPORT_MAX_TEXT_CHARS,
  MATERIAL_ONLINE_CATEGORIES,
  MATERIAL_ONLINE_IMPORT_FAILURE_KINDS,
  type MaterialOnlineCategory,
  type MaterialOnlineImportFailureKind,
} from './contracts/material-style-constants';
import type {
  MaterialOnlineCategory,
  MaterialOnlineImportFailureKind,
} from './contracts/material-style-constants';

/** `materials:update-name` 结果（模式 A；成功回完整 Material——列表名/表单基线刷新用）。 */
export type MaterialUpdateNameResult =
  | { ok: true; material: Material }
  | { ok: false; error: 'not-found' | 'invalid-input' | 'operation-failed'; message?: string };

/**
 * `material:changed` 推送事件载荷（shell materialNotify 全窗广播，best-effort——事件可丢，
 * 读侧兜底 = 材料页打开边沿 force 重拉）。reason：imported（批量导入逐份）/ reused
 * （E10.4 在线导入幂等 skip——additive，refresh-only 消费面零分支）/ reingested /
 * deleted / provenance-updated / name-updated（E10.2a 显示名编辑——列表名刷新）/ reindexed
 * （watcher .derived 变更路由，预埋）。
 */
export type MaterialChangedEvent = {
  scope: 'project' | 'global';
  /** project 车道 registry projectId（事件过滤用；global 车道 null）。 */
  projectId?: string | null;
  materialId?: string;
  reason:
    | 'imported'
    | 'reused'
    | 'reingested'
    | 'deleted'
    | 'provenance-updated'
    | 'name-updated'
    | 'reindexed';
};

/* ── E10.4（task 09-20）W1：在线解析生态 IPC 载荷契约（在线拉取 + 关键词发现）──
 *
 * 两 invoke 通道（`materials:import-online` / `materials:search-online`；shell handler 单源
 * `main/ipc/materialIpc.ts`——W1 契约占位、W2 落实现，design §1）。错误模式分通道：
 * **import-online = 模式 A**（判别联合 + 稳定 error code，不向 renderer 抛——mirror 材料管理面
 * 拒收分类形态）；**search = 读面 plain 返回 + 空 query 模式 B throw**（mirror materials:list
 * 坏参形态）。设计底账：research session 拉取零新网络面 / 抽取文本即原件
 * （materials/online/<stem>-<sha8(url)>.md）/ registerMaterial 管线复用（provenance 预填
 * medium/tier/url/via='web-fetch'）。
 *
 * expected_downstream_consumers:
 * - ui 材料页「在线导入」弹窗（W4：URL 直贴 / 关键词搜索两 tab——勾选批量 = 逐 URL 各调
 *   import-online，批量 ≤ MATERIAL_ONLINE_IMPORT_MAX_BATCH）。
 * - 同1.1 社区源摄取执行面（canon 共识整合归同1.1 按 demonstrated consumer 设计——design §4）。 */

/**
 * `materials:import-online` 入参。单 URL 逐条（UI 勾选批量 = 逐 URL 各调一次，design §1.2）；
 * scope UI 预填默认 global（批评/访谈是全局手艺语料——同1.1 社区源可切项目车道）；
 * scope='project' 时 projectId 必填（mirror materials:import 车道根解析）。
 */
export interface MaterialsImportOnlineInput {
  url: string;
  scope: 'project' | 'global';
  category: MaterialOnlineCategory;
  projectId?: string;
}

/**
 * `materials:import-online` 结果（模式 A）。成功行 outcome 语义同 registerMaterial 回执：
 * `reused` = 同 URL 内容未变幂等 skip（AC4）；`registered` 含首次导入与同 URL 内容变更的
 * reingest 语义。`truncated` = 超 cap 如实截断——**持久面 = 文件尾注 + 本 flag**（quality
 * parseNotes 的截断注记是 best-effort 面，后续重解析按解析面重建会冲掉；CR-23 措辞对齐）。
 */
export type MaterialsImportOnlineResult =
  | {
      ok: true;
      materialId: string;
      outcome: 'registered' | 'reused' | 'orphaned';
      /** 材料显示名（页面标题派生，W2）。 */
      name: string;
      /** 车道根内相对路径（materials/online/<stem>-<sha8(url)>.md——CR-22 stem 实名）。 */
      sourcePath: string;
      truncated: boolean;
    }
  | {
      ok: false;
      error: MaterialOnlineImportFailureKind | 'invalid-input' | 'unregistered';
      message?: string;
    };

/**
 * `materials:search-online` 入参（关键词发现——web_search + wiki_search 既有核心并发合并
 * 去重，零 LLM，design §1.2）。limit 省略 = 引擎默认（W2 定值）。
 */
export interface MaterialsSearchOnlineInput {
  query: string;
  limit?: number;
}

/**
 * 搜索结果行（`materials:search-online` 返回行）。`source`：`'web'`（web_search 引擎链）|
 * `` `wiki:<siteId>` ``（wiki_search 白名单站——siteId 见 wikiSites 注册表）。
 * `categoryHint` = host 命中 wiki 注册表时的类别预填提示（community-wiki；无提示缺省）。
 */
export interface OnlineSourceHit {
  title: string;
  url: string;
  snippet: string;
  source: 'web' | `wiki:${string}`;
  categoryHint?: MaterialOnlineCategory;
}

/* ── E10.2b Wave 1（task 09-05）：经验文档蒸馏管线 IPC 载荷契约（手艺卡/词表/台账管理面）──
 *
 * 11 invoke 通道（载荷契约本块单源；shell handler + preload + OrisonDesktopApi 接口方法
 * 归 W3-W5 waves 三层同步落地）。错误一律模式 A（判别联合 + 稳定 error code，不向
 * renderer 抛——mirror 材料管理面）；读面 plain 返回（mirror materials:list/get）：
 * - craft:card-list → CraftCardSummary[]；craft:card-get → CraftCard | null。
 * - craft:merge-review-list → CraftMergeReview[]；craft:term-list → CraftTerm[]。
 * - craft:distill-status → CraftDistillLedger[]。
 * 领域 schema 单源在 contracts/closure-craft-card.ts + contracts/closure-craft-distill.ts。
 *
 * expected_downstream_consumers:
 * - W5 手艺页（队列/卡编辑/并排对比/废弃区）+ 材料页联动（蒸馏按钮/台账徽章/N 卡跳转）。
 * - W3 蒸馏编排（distill-run 入队 / distill-status 台账 / progress 事件发射）。 */

/** `craft:distill-run` 入参（批量队列——按材料触发，材料页/手艺页入口）。 */
export interface CraftDistillRunInput {
  materialIds: string[];
}

/**
 * distill-run 跳过原因（机器可读档位——UI 分文案）：
 * - `not-ready`：pending/failed 材料不可蒸（ready/low-confidence 可蒸——章界挂起与
 *   蒸馏正交，F-09 语义）。
 * - `hash-unchanged`：双 hash 门控命中（已蒸馏且原件未变——材料级幂等，AC7）。
 */
export type CraftDistillSkipReason =
  | 'not-found'
  | 'not-ready'
  | 'already-running'
  | 'hash-unchanged';

/** `craft:distill-run` 结果（模式 A；部分成功语义——跳过项逐份回报原因）。 */
export type CraftDistillRunResult =
  | {
      ok: true;
      queued: string[];
      skipped: Array<{ materialId: string; reason: CraftDistillSkipReason }>;
    }
  | { ok: false; error: 'invalid-input' | 'operation-failed'; message?: string };

/** 队列排序（默认 confidence-asc——低置信排前，R5 人审负担控制）。 */
export type CraftCardSort = 'confidence-asc' | 'updated-desc' | 'created-desc';

/** `craft:card-list` 入参（队列过滤——全字段可选 AND 组合，tags 内 OR；返回摘要行）。 */
export interface CraftCardListInput {
  status?: CraftCardStatus;
  category?: CraftCardCategory;
  termId?: string;
  /** 自由标签过滤（**任一命中即召回** OR 语义——R10 人审侧 chips 点击过滤）。 */
  tags?: string[];
  /** 按来源材料过滤（按文档分批分组键，R5）。 */
  materialId?: string;
  sort?: CraftCardSort;
}

/**
 * 手艺卡摘要行（craft:card-list 返回——CraftCard 裁剪投影：剥 teachings 大数组保
 * 计数/来源，mirror MaterialSummary 投影纪律；四件套全文/讲法/锚点走 card-get）。
 */
export type CraftCardSummary = {
  cardId: string;
  category: CraftCardCategory;
  termId: string;
  /** 词目名（join 词目表；词目行缺失防御性 null——UI 回退显示 termId）。 */
  termName: string | null;
  title: string;
  /** claim.condensed（队列预览——保义浓缩首面）。 */
  condensed: string;
  tags: string[];
  status: CraftCardStatus;
  dispute: boolean;
  confidence: number;
  /** 讲法计数 + stale 复核计数（队列徽章——stale 讲法不降级卡但进队列）。 */
  teachingCount: number;
  staleTeachingCount: number;
  /** 讲法来源材料（按材料分批分组键——去重合并后可多来源）。 */
  materialIds: string[];
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
};

/** claim 四件套 per-field patch（卡编辑轻量表单 blur 落盘的最小粒度）。 */
export interface CraftCardClaimPatch {
  condensed?: string;
  points?: string[];
  scenarios?: string[];
  counterexamples?: string[];
}

/**
 * `craft:card-patch` 入参（**编辑即降级执行点**——内容字段任何实际写库 → status 回
 * pending_review，uniform 人改也回待审，R5）。F-15：**无 category 字段**——大类恒
 * 跟随 term.category 单源（词目归并时自动改）。rejected 卡 patch = `rejected-card`
 * 错误（编辑入口禁用，必须先 recover 救回）。
 */
export interface CraftCardPatchInput {
  cardId: string;
  patch: {
    title?: string;
    /** 词目改挂（category 随新 term 自动改）。 */
    termId?: string;
    claim?: CraftCardClaimPatch;
    /** 自由标签整组替换（chips 增删净结果——R10 人审可改标签）。 */
    tags?: string[];
    /** 分歧标记人审确认/取消（LLM 判 + 人审确认——R4）。 */
    dispute?: boolean;
  };
}

/** `craft:card-patch` 结果（成功回完整卡——表单基线/降级反馈刷新用）。 */
export type CraftCardPatchResult =
  | { ok: true; card: CraftCard }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'rejected-card' | 'operation-failed';
      message?: string;
    };

/** `craft:card-delete` 入参（P1-09：删除指定手艺卡）。 */
export interface CraftCardDeleteInput {
  cardId: string;
}

/** `craft:card-delete` 结果（模式 A）。 */
export type CraftCardDeleteResult =
  | { ok: true; cardId: string; deleted: boolean }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'operation-failed';
      message?: string;
    };

/** 卡状态机动作（转换表权威描述见 contracts/closure-craft-card.ts craftCardSchema JSDoc）。 */
export type CraftCardReviewAction = 'verify' | 'reject' | 'recover';

/**
 * `craft:card-review` 入参（人审状态机动作 + 讲法级 rank 改级；`action` 与
 * `teachingRank` 至少其一——都缺省 = `invalid-input`）：
 * - action 省略 = 仅改讲法 rank 不动卡状态（rank 是讲法级状态，**不触发卡降级**——
 *   与内容编辑〔降级〕和人审状态动作〔不降级〕都正交）。
 * - reject 带理由（废弃区回看）；recover 救回 rejected 卡（编辑入口解锁）。
 * - 非法转换（如 verified 卡 recover）= `invalid-state`。
 */
export interface CraftCardReviewInput {
  cardId: string;
  action?: CraftCardReviewAction;
  /** action='reject' 时的驳回理由。 */
  rejectReason?: string;
  /** 讲法级 rank 改级（approved = 人审显式认可——AI 蒸馏产恒 normal 起板）。 */
  teachingRank?: {
    teachingId: string;
    rank: CraftTeachingRank;
    /** 差异备注/不认可理由（rank='rejected' 时建议带）。 */
    note?: string;
  };
}

/** `craft:card-review` 结果（成功回完整卡——状态徽章/rank 控件刷新用）。 */
export type CraftCardReviewResult =
  | { ok: true; card: CraftCard }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'invalid-state' | 'operation-failed';
      message?: string;
    };

/** `craft:merge-review-list` 入参（并排任务队列——默认只回待审）。 */
export interface CraftMergeReviewListInput {
  /** 含已裁决记录（审计回看）；缺省 = 仅待审（resolution=null）。 */
  includeResolved?: boolean;
}

/**
 * `craft:merge-review-resolve` 入参（三动作裁决——AC3 专属用例；已裁决记录再 resolve =
 * `invalid-state`）。merge/independent 产物卡回 pending_review（编辑即降级同族——
 * 裁决产物必须再过人审 verify 才进检索面）。
 */
export interface CraftMergeReviewResolveInput {
  reviewId: string;
  action: CraftMergeReviewAction;
  note?: string;
}

/** `craft:merge-review-resolve` 结果（产物卡 id 供 UI toast/跳转）。 */
export type CraftMergeReviewResolveResult =
  | {
      ok: true;
      review: CraftMergeReview;
      /** action='merge'：讲法挂入的目标卡 id（= existingCardId）。 */
      mergedIntoCardId?: string;
      /** action='independent'：新建卡 id。 */
      createdCardId?: string;
    }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'invalid-state' | 'operation-failed';
      message?: string;
    };

/** `craft:term-list` 入参（词目清单——UI 补全 chips / 待并词表视图；含 pending）。 */
export interface CraftTermListInput {
  status?: CraftTermStatus;
  category?: CraftCardCategory;
}

/**
 * `craft:term-approve` 结果（pending → active；核准已 active/merged 词目 = `invalid-state`）。
 * W5 补 `'invalid-input'`（坏 termId 形态——W1 基座漏列，其余写通道均含此码，additive 补齐）。
 */
export type CraftTermApproveResult =
  | { ok: true; term: CraftTerm }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'invalid-state' | 'operation-failed';
      message?: string;
    };

/**
 * `craft:term-merge` 入参（归并：source 词目 → merged 留痕；挂它的卡 termId 改指目标 +
 * category 随目标自动改 + entry 检索行重写）。`mergeIntoTermId` 须存在且 ≠ `termId`
 * （否则 `invalid-input`）。
 */
export interface CraftTermMergeInput {
  termId: string;
  mergeIntoTermId: string;
}

/** `craft:term-merge` 结果（movedCardCount = 改挂卡数——UI 反馈「N 张卡已改挂」）。 */
export type CraftTermMergeResult =
  | { ok: true; term: CraftTerm; movedCardCount: number }
  | {
      ok: false;
      error: 'not-found' | 'invalid-input' | 'invalid-state' | 'operation-failed';
      message?: string;
    };

/** `craft:distill-status` 入参（材料台账查询——省略 materialIds = 全部台账行）。 */
export interface CraftDistillStatusInput {
  materialIds?: string[];
}

/**
 * `craft:distill-progress` 推送事件载荷（相位 + 耗时 + materialId——运行阶段可见性
 * 硬要求；shell 相位切换/周期发射，best-effort 可丢，读侧兜底 = distill-status 拉取）。
 * 终态（done/failed）事件驱动队列/台账徽章即时刷新（phase=null）。
 */
export type CraftDistillProgressEvent = {
  materialId: string;
  status: CraftDistillStatus;
  /** 运行相位（status='running' 时非 null；终态 null）。 */
  phase: CraftDistillPhase | null;
  /** 本材料蒸馏累计耗时（ms）。 */
  elapsedMs: number;
  /** status='failed' 时的失败原因。 */
  error?: string;
};

// ── E10.3a（task 09-05）W6：拆解管线控制面载荷（七 invoke + decon:progress 推送）──
//
// 变更面（模式 A——预期内用户失败判别联合不抛 renderer，mirror 材料管理面）；job/pass/canon
// 行类型单源 contracts/closure-decon.ts（本段只定义 IPC 入参/回执形状）。

/** 拆解预算 IPC 入参形态（deconBudgetSchema 的输入面——perPass 可选缺省空表）。 */
export interface DeconBudgetInput {
  /** 总 token 上限（null = 无上限跑完为止）。 */
  totalTokens: number | null;
  /** per-pass 茎追加上限（键 = pass 茎，如 'p1b'）。 */
  perPass?: Record<string, number>;
}

/** `decon:create` 入参（P0 会话建立——材料 × 档位 × 维度子集 + 可选预算）。 */
export interface DeconCreateInput {
  materialId: string;
  tier: DeconTier;
  /**
   * 维度子集（成员枚举权威 = `DECON_DIMENSIONS` 13 项目录〔12 手艺维 + 风格维 style〕，
   * parent design §6.0 矩阵）。档位约束（**拍板②实况**——与 shell `validateDeconDimensions`
   * 单源同义，CR-27 注释同步）：coarse → dims ⊆ {style}（风格维粗拆档也允许勾选，可省）；
   * fine → 手艺维 1-3 个 + style 可选不计入；deep → 全 12 手艺维必含 + style 可选。
   */
  dimensions?: string[];
  budget?: DeconBudgetInput;
  /**
   * 人审闸门开关（E10.3b 拍板①——默认开）：缺省/true → 三 checkpoint 行 status='pending'
   * （到点暂停等确认）；false → status='off'（配置即行零改 A job 表）。additive 字段——
   * 旧调用方不传 = 默认开。
   */
  reviewCheckpoints?: boolean;
}

/** 成本预估回执（启动前呈现面——estimateDeconCost 纯函数计算，P1 已有产物时打折 F-07）。 */
export interface DeconEstimateIpc {
  totalTokens: number;
  /** per-pass 键 = pass 全值（'p1a'/'p1b'/'p4:<dim>'/'p5:book_reading'…）。 */
  byPass: Record<string, number>;
}

/** `decon:create` 结果（模式 A；inflight-exists 带在途 job id 供跳转）。inheritedP1 = P1 三 pass 各自旗标（CR-17——部分继承合法）。 */
export type DeconCreateResult =
  | { ok: true; job: DeconJob; inheritedP1: DeconP1Inheritance; estimate: DeconEstimateIpc }
  | {
      ok: false;
      error:
        | 'invalid-input'
        | 'material-not-found'
        | 'material-not-ready'
        | 'derived-unreadable'
        | 'inflight-exists'
        | 'invalid-dimensions'
        | 'operation-failed';
      inflightJobId?: string;
      message: string;
    };

/** `decon:start` 入参（capped-hold 重入的调预算面：budget 在 start 前生效）。 */
export interface DeconStartInput {
  jobId: string;
  budget?: DeconBudgetInput;
}

/** `decon:start` 结果（noop = 已 running/已 done——在途管线/既有结果是权威，不重跑）。 */
export type DeconStartResult =
  | { ok: true; job: DeconJob; noop: boolean }
  | {
      ok: false;
      error:
        | 'not-found'
        | 'stale-fingerprints'
        | 'invalid-state'
        | 'invalid-input'
        | 'operation-failed';
      job?: DeconJob;
      message: string;
    };

/** `decon:pause` / `decon:cancel` / `decon:delete` / `decon:get` 入参。 */
export interface DeconJobIdInput {
  jobId: string;
}

/** `decon:pause` / `decon:cancel` 结果。 */
export type DeconTransitionResult =
  | { ok: true; job: DeconJob }
  | { ok: false; error: 'not-found' | 'invalid-state' | 'invalid-input'; message: string };

/** `decon:delete` 结果（事实层三表材料级保留——F-07 跨 job 复用键控）。 */
export type DeconDeleteResult =
  | { ok: true }
  | { ok: false; error: 'not-found' | 'invalid-input' | 'operation-failed'; message?: string };

/**
 * `decon:get` 返回（人审取数面：断点行 + canon 六域 + 词典 + 聚合实体——child A prd「IPC 可查
 * 词典/canon 数据」的落点）。`fresh=false`（双指纹失配 → job 已翻 stale **或** job 已取消——
 * 两种态产物面均为空：stale 产物不静默供给下游〔F-02 读侧半边〕；cancelled 终态无消费面）
 * 时产物字段为空集，`freshReason` 标明原因。
 *
 * `entities` 为 mentions 截断投影（CR-9：首 N + 末 N 章 + 总数——千章级 mentions 不整面
 * 灌 renderer；全量走 db 消费面）。
 */
export interface DeconJobDetail {
  job: DeconJob;
  passStates: DeconPassState[];
  /**
   * 章 index → 真实章标短标签（CR-1 拍板 B——章引用标签单制）：壳侧 chapterHeadings 单源
   * 构建（chapterShortLabel：章号可解析 →「第 N 章」/无数字章标 → 章标行原词/无章标 → 语义
   * 回落《title》·简介（卷首）·正文（无章标）——零序号算术）。UI 一切章引用（unit 标签/
   * 报告锚点/续跑落点/进度 N/M）消费本表，键缺失回落 `decon.unit.materialChapter`
   * （材料第 {index} 章）。材料缺/派生读失败 → 空表（stale 态仍回——章序展示面）。
   */
  chapterLabels: Record<number, string>;
  fresh: boolean;
  /** fresh=false 的原因（fresh=true 时缺省）。 */
  freshReason?: 'stale' | 'cancelled';
  canon: DeconCanonEntry[];
  dictionary: DeconDictionary | null;
  entities: DeconEntityIpc[];
  /**
   * 人审闸门行（E10.3b additive——create 时初始化三行）。stale/cancelled 态**仍回**：off
   * 是用户常设配置、UI 区分「等审暂停」与「用户暂停」靠 review 行（pending = 等审）。
   */
  reviews?: DeconReviewRow[];
  /** 报告计数（E10.3b additive——kind → 行数；产出阅读 tab 徽标 / 导出入口可见性判据）。stale/cancelled 时空表。 */
  reportCounts?: Record<string, number>;
}

/** decon:get 实体行（mentions 截断投影——CR-9）。 */
export type DeconEntityIpc = DeconEntity & {
  /** mentions 总章数（截断时 > mentions.length）。 */
  mentionsTotal: number;
  /** mentions 是否被截断（首 N + 末 N）。 */
  mentionsTruncated: boolean;
};

/** `decon:list` 入参（省略 materialId = 全部 job）。 */
export interface DeconListInput {
  materialId?: string;
}

/**
 * `decon:progress` 推送事件载荷（运行阶段可见性硬要求；pass 相位 + 终态）。shell 在 pass
 * 边界/终态发射（P1b 另逐章发 running——CR-8 千章级小时静默防线），best-effort 可丢——读侧
 * 兜底 = decon:get 拉取（事件可丢是设计内行为）。
 */
export type DeconProgressEvent = {
  jobId: string;
  status: DeconJobStatus;
  /** 当前 pass（status='running' 时非 null；终态/中断 null）。 */
  pass: string | null;
  /** 当前 unit（章号/域名/单行哨兵——pass 内细粒度，可缺省）。 */
  unit?: string | null;
  /** 距管线启动的毫秒数（CR-8 运行相位可见——耗时面；管线发的事件恒带）。 */
  elapsedMs?: number;
  /** capped/failed 的诚实挂起原因。 */
  error?: string;
  /**
   * 软提示注记（CR-10——与 `error` 分立的常规预期态通道）：如闸门暂停的「待人工确认」。
   * `error` 只留给真失败（capped/failed 的挂起原因）；预期内的暂停/提示走 `note`，不污染
   * 诊断面。additive 可选字段——旧消费者不读不受影响。
   */
  note?: string;
};

// ── E10.3b（task 09-05）W1：拆解消费面载荷（products/reports/approve-review/export-style）──
//
// 变更面模式 A 同上。**读侧 freshness 门**（同 decon:get 纪律——F-02 读侧半边）：job=stale /
// cancelled 时不供给产物面（漂移锚点的 findings/报告不静默喂下游）。行类型单源
// contracts/closure-decon.ts（本段只定义 IPC 入参/回执形状）。

/** `decon:products` 入参（product 读面——craft 闸门卡 / 产出阅读的取数通道；按 pass 过滤控体量）。 */
export interface DeconProductsInput {
  jobId: string;
  /** pass 全值过滤（'p3a' / 'p4:huoke'…；缺省 = 全部 product 行）。 */
  pass?: string;
  /**
   * pass 前缀过滤（CR-8——壳面前缀语义）：命中条件 = `pass.startsWith(passStem)`。'p4' 匹配
   * 全部 `p4:<dim>`（**含 p4:style——风格维排除逻辑留在 UI 消费面**，通道层不做维内裁剪）；
   * 'p3' 匹配 p3a/p3b。与 `pass` 同传时两过滤叠加（AND——精确 + 前缀）；缺省 = 不过滤。
   */
  passStem?: string;
  /** unit 过滤（'3' / 'arc:1'…；缺省 = 该范围全 unit）。 */
  unit?: string;
}

/** `decon:products` 结果（stale/cancelled → fresh=false 且 products 空集）。 */
export interface DeconProductsResult {
  fresh: boolean;
  freshReason?: 'stale' | 'cancelled';
  products: DeconProductRow[];
}

/**
 * `decon:reports` 入参：省略 unit = **列表**（只回 meta——大书章评数百行不整面灌 renderer）；
 * 带 kind + unit = **单取**（回全文行）。stale freshness 门同上。**坏 kind 串显式拒收**
 * （CR-24——kind 存在但不在枚举内 → `error='invalid-input'`，不静默降级全列表）。
 */
export interface DeconReportsInput {
  jobId: string;
  kind?: DeconReportKind;
  unit?: string;
}

/**
 * `decon:reports` 结果：`report !== null` = 单取形态（列表调用方忽略 list）；否则 list 形态
 * （单取调用方忽略 list——未命中时 report=null）。stale/cancelled → fresh=false + 双空。
 * `error='invalid-input'`（CR-24 additive 可选字段）= kind 串坏被显式拒收（list/report 双空
 * + message 说明——正常路径缺省，旧消费者不读不受影响）。
 */
export interface DeconReportsResult {
  fresh: boolean;
  freshReason?: 'stale' | 'cancelled';
  /** 入参拒收面（kind 串坏——CR-24；正常路径缺省）。 */
  error?: 'invalid-input';
  /** error 面的说明文案（正常路径缺省）。 */
  message?: string;
  list: DeconReportMeta[];
  report: DeconReportRow | null;
}

/** `decon:approve-review` 入参（闸门确认——approved 后 start 续跑，台账 skip 已 done pass 零重付）。 */
export interface DeconApproveReviewInput {
  jobId: string;
  checkpoint: DeconReviewCheckpoint;
}

/** `decon:approve-review` 结果（invalid-state = 闸门行非 pending——已确认/已关）。 */
export type DeconApproveReviewResult =
  | { ok: true; review: DeconReviewRow }
  | { ok: false; error: 'not-found' | 'invalid-input' | 'invalid-state'; message: string };

/**
 * `decon:export-style` 入参（风格维 p4:style 结构化 payload → 合并写目标项目
 * settings/style.md：parseStyleSections 按语义键替换识别节、保留未识别/手写节与卡头、无卡
 * 标准 14 节新建；withProjectLock + atomicWrite 落盘；写前确认与无项目禁用提示归 UI）。
 * projectId = 操作时项目上下文（目标绑定——全局车道材料自身无项目归属）。
 */
export interface DeconExportStyleInput {
  jobId: string;
  projectId: string;
}

/** `decon:export-style` 结果（writtenSections = 实际写入的节语义键列表；style-payload-missing = p4:style 未产出）。 */
export type DeconExportStyleResult =
  | { ok: true; writtenSections: string[] }
  | {
      ok: false;
      error:
        | 'not-found'
        | 'invalid-input'
        | 'style-payload-missing'
        | 'project-not-found'
        | 'operation-failed';
      message: string;
    };

// ── E10.3b（task 09-05）W7 小补③：stale 确认重跑通道（decon:confirm-rerun）──

/** `decon:confirm-rerun` 入参（stale 态专用——非 stale 态 invalid-state）。 */
export interface DeconConfirmRerunInput {
  jobId: string;
}

/**
 * `decon:confirm-rerun` 结果：ok = 确认成功且续跑已派发（job pending→running，后台管线
 * 重入）。invalid-state = 非 stale 态（须先经 decon:get 读侧翻 stale）或续跑被拒（确认已
 * 落）；material-not-found = 材料已删（无重跑基面，只剩 delete 出路）。
 */
export type DeconConfirmRerunResult =
  | { ok: true; job: DeconJob }
  | {
      ok: false;
      error: 'not-found' | 'invalid-state' | 'material-not-found' | 'invalid-input';
      job?: DeconJob;
      message: string;
    };

/* ── Task persistence types ── */

export type TaskRecord = {
  taskId: string;
  projectId: string;
  taskType: string;
  name: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  errorMessage?: string;
  outputPayload?: string;
  createdAt: string;
  updatedAt: string;
};

export type TaskUpsertInput = {
  taskId: string;
  projectId: string;
  taskType: string;
  name: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  errorMessage?: string;
  outputPayload?: string;
};

export type AssetRecord = {
  assetId: string;
  projectId: string;
  assetType: string;
  assetName: string;
  assetGroup: string;
  assetStatus: string;
  relativePath: string;
  sourceTaskId?: string;
  summary?: string;
  version: number;
  updatedAt: string;
};

export type AssetUpsertInput = {
  assetId: string;
  projectId: string;
  assetType: string;
  assetName: string;
  assetGroup?: string;
  assetStatus?: string;
  relativePath: string;
  sourceTaskId?: string;
  summary?: string;
};

/* ── Wave 7 Batch 2 IPC DTO Contracts (M4 Card Schema / M6 Custom Tables / M7 PreWrite Valve / M8 SafeDelete / M9 Git Timeline) ── */

export type GetCardSchemaIpcInput =
  | string
  | {
      projectPath: string;
      cardType?: AssetCard['type'];
      customCategory?: string;
    };

export interface GetCardSchemaIpcResult {
  ok: true;
  schema: CardSchemaSpec;
  adultUnlocked: boolean;
  availablePresets: readonly BuiltinCardPresetPack[];
  applicableFields?: CustomFieldDef[];
}

export interface SaveCardSchemaIpcInput {
  projectPath: string;
  schema: unknown;
}

export interface SaveCardSchemaIpcResult {
  ok: true;
  schema: CardSchemaSpec;
}

export interface ApplyCardPresetIpcInput {
  projectPath: string;
  presetId: string;
}

export type ApplyCardPresetIpcResult =
  | { ok: true; schema: CardSchemaSpec; preset?: BuiltinCardPresetPack }
  | {
      ok: false;
      code:
        | 'CARD_PRESET_NOT_FOUND'
        | 'CARD_SCHEMA_ADULT_UNLOCK_REQUIRED'
        | 'CARD_SCHEMA_INVALID_ACTION'
        | string;
      message: string;
    };

export interface CheckPreWriteReadinessInput {
  projectPath: string;
  episodeId: string;
  chapterId?: string;
  chapterBrief?: ChapterBrief;
  targetChapterNumber?: number;
  protagonistCardId?: string;
  povCharacterIds?: string[];
  explicitSkippedChapters?: number[];
  previousChapterProseLanded?: boolean;
  previousChapterSkipped?: boolean;
  usesSystemPanel?: boolean;
}

export interface PreWriteReadinessIpcResult extends PreWriteValveResult {
  items: PreWriteCheckResult[];
  remediation: {
    autoRemediable: PreWriteFailedCheck[];
    requiresAuthorInput: PreWriteFailedCheck[];
  };
}

export interface StoredCustomTableDelta {
  id: string;
  projectId: string;
  tableId: string;
  rowId: string;
  storyTime: number;
  chapterId?: string;
  episodeId?: string;
  source: string;
  createdAt: string;
  deltaRecord: CustomTableDeltaRecord;
}

export interface CustomWorldTableSummary {
  tableId: string;
  def: CustomWorldTableDef;
  rowCount: number;
  deltaCount: number;
  updatedAt: string;
  latestStoryTime: number | null;
}

export interface CustomWorldTableDetail {
  projectId: string;
  tableId: string;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  recentDeltas: StoredCustomTableDelta[];
  updatedAt: string;
}

export interface CustomWorldTableAsOfSnapshot {
  projectId: string;
  tableId: string;
  atStoryTime: number;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  deltaCountApplied: number;
  latestAppliedStoryTime: number | null;
  latestAppliedDeltaId: string | null;
  futureDeltaCount: number;
}

export interface MutateCustomWorldTablePreview {
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  previousRows: CustomTableRow[];
  changes: CustomTableCellChange[];
  violations: TableMutationViolation[];
  applied: boolean;
  dryRun: boolean;
}

export interface MutateCustomWorldTableResult {
  ok: boolean;
  committed: boolean;
  dryRun: boolean;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  previousRows: CustomTableRow[];
  changes: CustomTableCellChange[];
  violations: TableMutationViolation[];
  error?: string;
  preview: MutateCustomWorldTablePreview;
  deltaRecord?: CustomTableDeltaRecord;
  storedDelta?: StoredCustomTableDelta;
  renderedFull: string;
  renderedCompact: string;
  renderRecommendation: 'full' | 'compact';
}

export interface CustomWorldTableQuestAlert {
  rowKey: string;
  label: string;
  status: string;
}

export interface CustomWorldTableBottleneck {
  rowKey: string;
  column: string;
  label: string;
  value: number;
  threshold?: number;
  reason: string;
}

export interface CustomWorldTableRadarEntry {
  tableId: string;
  name: string;
  category: CustomTableCategory;
  mode: CustomTableMode;
  promptTier: CustomWorldTableDef['promptTier'];
  ownerSubjectId?: string;
  rowCount: number;
  activeQuests: CustomWorldTableQuestAlert[];
  alerts: string[];
  resourceBottlenecks: CustomWorldTableBottleneck[];
  renderRecommendation: 'full' | 'compact';
  compactPreview: string;
  updatedAt: string;
}

export interface CustomWorldTablesRadarSummary {
  projectId: string;
  tableCount: number;
  tables: CustomWorldTableRadarEntry[];
  activeQuests: Array<CustomWorldTableQuestAlert & { tableId: string; tableName: string }>;
  alerts: Array<{ tableId: string; tableName: string; message: string }>;
  resourceBottlenecks: Array<CustomWorldTableBottleneck & { tableId: string; tableName: string }>;
  overallRenderRecommendation: 'full' | 'compact';
  promptText: string;
}

export interface WorldCustomTablesListRequest {
  projectId: string;
}

export interface WorldCustomTablesListResponse {
  tables: CustomWorldTableSummary[];
  radar: CustomWorldTablesRadarSummary;
}

export interface WorldCustomTableDetailRequest {
  projectId: string;
  tableId: string;
  atStoryTime?: number;
}

export type WorldCustomTableDetailResponse =
  | (CustomWorldTableDetail & { asOf?: CustomWorldTableAsOfSnapshot })
  | null;

export interface WorldCustomTableUpsertRequest {
  projectId: string;
  schema: CustomWorldTableDef;
  rows?: CustomTableRow[];
}

export type WorldCustomTableUpsertResponse = CustomWorldTableDetail;

export interface WorldCustomTableMutateRequest {
  projectId: string;
  tableId: string;
  op: CustomTableOp | CustomTableOp[];
  storyTime?: number;
  chapterId?: string;
  episodeId?: string;
  dryRun?: boolean;
  allowDebt?: boolean;
  allowHistoricalEdit?: boolean;
  source?: string;
  trigger?: CustomTableInlineTrigger;
}

export type WorldCustomTableMutateResponse = MutateCustomWorldTableResult;

export interface WorldCustomTableDeleteRequest {
  projectId: string;
  tableId: string;
}

export interface WorldCustomTableDeleteResponse {
  deleted: boolean;
  projectId: string;
  tableId: string;
}

export interface GitFileDiffAtCommitInput {
  projectPath: string;
  oid: string;
  filepath: string;
  contextLines?: number;
  maxChars?: number;
}

export interface GitFileAtCommitDetail {
  filepath: string;
  oid: string;
  parentOid: string | null;
  status: 'added' | 'modified' | 'deleted' | 'unchanged';
  content: string | null;
  parentContent: string | null;
  unifiedDiff: string;
  truncated: boolean;
}

export interface GitBranchInfo {
  name: string;
  headOid: string;
  isCurrent: boolean;
  isIfBranch: boolean;
  displayLabel: string;
  latestMessage?: string;
  latestTimestamp?: number;
}

export interface GitBranchListResult {
  currentBranch: string;
  branches: GitBranchInfo[];
}

export interface GitBranchSwitchInput {
  projectPath: string;
  branchName: string;
  actionId?: string;
  createIfMissing?: boolean;
  ensureIfPrefix?: boolean;
  fromOid?: string;
}

export interface GitBranchSwitchResult {
  ok: boolean;
  projectPath: string;
  previousBranch: string;
  currentBranch: string;
  createdBranch: boolean;
  autoSavedPreOid?: string;
  headOid?: string;
  reconciled: boolean;
  error?: { code: string; detail: string };
}

export type ExtendedChapterDeletePolicy =
  | ChapterRollbackPolicy
  | 'renumber_shift'
  | 'preserve_gap_freeze';

export interface PreviewDeleteImpactInput {
  projectPath: string;
  target: DeleteTarget;
  confirmUnlockLocked?: boolean;
  allowNonLatestChapterRemove?: boolean;
}

export interface ExecuteSafeDeleteInput {
  projectPath: string;
  target: DeleteTarget;
  operationId?: string;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  confirmUnlockLocked?: boolean;
  forceHardConflicts?: boolean;
  dryRun?: boolean;
  reassignments?: {
    fallbackPhaseId?: string;
    fallbackLocationId?: string;
    fallbackLineId?: string;
    fallbackChapterId?: string;
  };
}

export interface ExecuteSafeDeleteResult {
  ok: boolean;
  applied: boolean;
  dryRun: boolean;
  opId: string;
  report: DeleteImpactReport;
  removedRefs: string[];
  updatedRefs: string[];
  externalCleanupHints: ExternalCleanupHint[];
  trashManifestPath?: string;
  preDeleteGitCommitOid?: string;
  sqliteCleanedRows: number;
  error?: string;
}

export interface ExecuteChapterRollbackInput {
  projectPath: string;
  chapterId?: string;
  policy?: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
  operationId?: string;
  dryRun?: boolean;
}

export interface ExecuteChapterRollbackResult {
  ok: boolean;
  rolledBack: boolean;
  dryRun: boolean;
  opId: string;
  chapterId: string;
  episodeIds: string[];
  policy: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
  trashManifestPath?: string;
  preRollbackGitCommitOid?: string;
  removedRefs: string[];
  updatedRefs: string[];
  sqliteSummary: {
    removedChunkAndSummaryEntries: number;
    removedChapterSummaries: number;
    removedWorldPatches: number;
    removedWorldSlices: number;
    removedWorldGenerations: number;
    rolledBackCustomDeltas: number;
    removedMentions: number;
    removedFeedbackRows: number;
  };
  error?: string;
}

export interface ListTrashEntriesInput {
  projectPath: string;
  limit?: number;
}

export interface RestoreTrashEntryInput {
  projectPath: string;
  opId: string;
}

export interface RestoreTrashEntryResult {
  ok: boolean;
  restored: boolean;
  opId: string;
  restoredFiles: string[];
  restoredSqliteRows: number;
  error?: string;
}

export interface TrashBackedUpFile {
  relativePath: string;
  backupFile: string;
  existed: boolean;
  sha256?: string;
}

export interface TrashBackedUpSqliteTableRows {
  table: string;
  rows: Array<Record<string, unknown>>;
}

export interface TrashManifest {
  version: 1;
  opId: string;
  createdAt: string;
  restoredAt?: string;
  operationKind: 'safe_delete' | 'chapter_rollback';
  projectId: string;
  workId?: string;
  target: DeleteTarget;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  summaryZh: string;
  preDeleteGitCommitOid?: string;
  backedUpFiles: TrashBackedUpFile[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
  studioTrashAssetIds?: string[];
  studioDetachedUses?: StudioMediaUse[];
  removedRefs: string[];
  updatedRefs: string[];
}

export interface DeleteDeepInquiryRunResult {
  ok: boolean;
  deleted: boolean;
  runId: string;
  removedDbRows: number;
  removedArtifactPaths: string[];
}

export interface DeleteDeepReadingSessionResult {
  ok: boolean;
  deleted: boolean;
  sessionId: string;
  removedDbRows: number;
  removedArtifactPaths: string[];
}

// ── Wave 18D: Deep Inquiry Panorama, Reading DAG, Expert Profiles & /learn Skill Crystallization DTOs ──

export interface DeepInquiryGetLivingGapTreeInput {
  projectPath: string;
  runId: string;
  includeCoverageAudit?: boolean;
}

export interface DeepInquiryGetLivingGapTreeResult {
  ok: boolean;
  error?: string;
  livingGapTree?: LivingGapTreeSnapshot;
  coverageAudit?: CoverageMapAuditReport;
}

export interface DeepInquiryUpdateLimitsInput {
  projectPath: string;
  runId: string;
  limitsPatch: RuntimeLimitsPatch;
  userInstructions?: string[];
}

export type DeepInquiryUpdateLimitsResult = DeepInquiryControlResult;

export type DeepInquiryPlanChangeOp =
  | PlanChangeOp
  | {
      op: 'consult';
      cardId: string;
      question: string;
      promote?: boolean;
    }
  | {
      op: 'promote';
      consultationId: string;
    };

export interface DeepInquiryPlanChangeInput {
  projectPath: string;
  runId: string;
  op: DeepInquiryPlanChangeOp;
}

export interface DeepInquiryPlanChangeResult {
  ok: boolean;
  error?: string;
  affectedCardId?: string;
  affectedNodeId?: string;
  prunedNodeIds?: string[];
  consultation?: InquiryConsultationView;
  detail?: DeepInquiryDetailResult;
  livingGapTree?: LivingGapTreeSnapshot;
}

export type DeepInquiryBranchRulingAction =
  | 'approve'
  | 'reject'
  | 'override'
  | 'reframe'
  | 'defer'
  | 'reopen'
  | 'intentionally_blank';

export interface DeepInquiryBranchRulingInput {
  projectPath: string;
  runId: string;
  nodeId?: string;
  pathKey?: string;
  action: DeepInquiryBranchRulingAction;
  reason?: string;
  authorConstraint?: string;
  authorConstraints?: string[];
  overrideNote?: string;
  proposedQuestion?: string;
  rebuttalToReason?: string;
  selectedOptionIds?: string[];
  contradictionRulings?: DeepInquiryDecisionInput['contradictionRulings'];
}

export interface DeepInquiryBranchRulingResult extends DeepInquiryDecisionResult {
  cascadedNodeIds?: string[];
}

export type DeepInquiryReadingDagActionInput =
  | ({ action: 'fork' } & ReadingDagForkInput)
  | ({ action: 'compare' } & ReadingDagCompareInput)
  | ({ action: 'reread' } & ReadingDagRereadInput)
  | ({ action: 'presuppose' } & ReadingDagPresupposeInput)
  | {
      action: 'graph';
      projectPath: string;
      sessionId: string;
    };

export interface DeepInquiryReadingDagActionResult {
  ok: boolean;
  error?: string;
  session?: DeepReadingSessionSummary;
  createdTurn?: ReadingDagTurn;
  createdTurns?: ReadingDagTurn[];
  graph?: ReadingDagGraphSnapshot;
}

export type ExpertProfileSecurityVerdict = 'clean' | 'warn' | 'blocked';

export interface ExpertProfileSecurityFindingDto {
  ruleId: string;
  category: string;
  severity: 'warn' | 'blocked';
  message: string;
  excerpt?: string;
}

export interface ExpertProfileCatalogItem extends ExpertProfileLayer1 {
  securityVerdict: ExpertProfileSecurityVerdict;
  securityFindings: ExpertProfileSecurityFindingDto[];
  blockedReasons: string[];
  warnings: string[];
  selectable: boolean;
}

export interface DeepInquiryListExpertProfilesInput {
  projectPath?: string;
  preset?: Exclude<InquiryGenrePreset, 'auto'>;
  includeBlocked?: boolean;
}

export interface DeepInquiryListExpertProfilesResult {
  ok: boolean;
  error?: string;
  profiles: ExpertProfileCatalogItem[];
}

export interface CraftCrystallizeLearnedSkillInput {
  projectPath: string;
  name: string;
  description: string;
  body: string;
  kind?: 'methodology';
  appliesTo?: string;
  produces?: string;
  allowedTools?: string[];
  permission?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
  sourceSummary?: string;
  overwrite?: boolean;
}

export interface CraftCrystallizeLearnedSkillResult {
  ok: boolean;
  slug: string;
  skillDir?: string;
  skillFilePath?: string;
  markdown?: string;
  descriptionTruncated: boolean;
  security: {
    verdict: ExpertProfileSecurityVerdict;
    findings: ExpertProfileSecurityFindingDto[];
    blockedReasons: string[];
    warnings: string[];
    trustedBypass?: boolean;
  };
  error?: string;
  reason?:
    | 'invalid-slug'
    | 'empty-body'
    | 'security-blocked'
    | 'already-exists'
    | 'sandbox-readonly'
    | 'path-escape'
    | 'rating-track-blocked'
    | 'invalid-input';
}
