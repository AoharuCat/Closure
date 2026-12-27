// ── dogfood R2 #99：推送通道名单源叶子模块（zod-free）──
//
// 背景：preload（sandbox:true）只能 require('electron')——任何值导入把 zod
// （其 bundle 顶层 require("node:crypto")）经 contracts barrel 拖进 preload
// bundle 都会让 preload 整体崩溃、window.orisonDesktop 消失、全 app IPC 静默
// 哑掉（08-30 #92 commit 实录，08-28 前的常驻老窗口不重跑 preload 故未炸）。
// 因此 IPC 推送通道名常量放在本**零依赖叶子模块**：preload 深导入
// `@orison/shared-contracts/contracts/channels` 只内联本文件，不触 zod。
// 守卫：shell 测试 preload-sandbox-imports 对 preload 值导入闭包静态断言。
//
// ⚠️ 本文件禁 import 任何东西（含 type-only 以外的相对模块）——加了就会
// 重新打开 sandbox 崩溃面。shell 侧消费面仍走 barrel（world-panel re-export）。
export const WORLD_CHANGED_CHANNEL = 'world:changed';
export const OBSERVABILITY_CHANNELS = {
  read: 'observability:read',
  command: 'observability:command',
  changed: 'observability:changed',
} as const;
export const ENHANCED_GENERATION_RUNTIME_CHANNELS = {
  resolveGoals: 'enhanced-generation:resolve-goals',
  listGoals: 'enhanced-generation:list-goals',
  readGoal: 'enhanced-generation:read-goal',
  readContentRatings: 'enhanced-generation:read-content-ratings',
  continueGoal: 'enhanced-generation:continue-goal',
  cancelGoal: 'enhanced-generation:cancel-goal',
} as const;

// Story 10.1 Wave D（F-23）：材料变更推送通道。file:changed 是 project 作用域（负载带
// projectPath）——全局材料车道（~/.orison/materials/）无 projectPath 可挂，材料变更广播
// 单列本通道（invoke 通道不进 enum 同 world:changed 先例；preload 经本叶子深导入取值）。
export const MATERIAL_CHANGED_CHANNEL = 'material:changed';

// E10.2b（task 09-05 Wave 1）：蒸馏进度推送通道（相位 + 耗时 + materialId——运行阶段
// 可见性硬要求）。invoke 通道不进 desktopIpcSchema enum 同 material:changed 先例；
// preload 经本叶子深导入取值（zod-free 纪律同上）。
export const CRAFT_DISTILL_PROGRESS_CHANNEL = 'craft:distill-progress';

// E10.3a（task 09-05）W6：拆解管线进度推送通道（jobId + pass 相位——运行阶段可见性
// 硬要求，mirror craft:distill-progress）。best-effort 可丢，读侧兜底 = decon:get 拉取；
// invoke 通道不进 enum 同先例，preload 经本叶子深导入取值。
export const DECON_PROGRESS_CHANNEL = 'decon:progress';

/** Zod-free transport constants shared by sandboxed preload and main. */
export const WORKBENCH_CHANNELS = {
  read: 'workbench:read',
  readTarget: 'workbench:read-target',
  readTaskView: 'workbench:read-task-view',
  readChildRoundTarget: 'workbench:read-child-round-target',
  readChildRoundAction: 'workbench:read-child-round-action',
  readDiscussion: 'workbench:read-discussion',
  readCheckpointHistory: 'workbench:read-checkpoint-history',
  requestExecution: 'workbench:request-execution',
  answerExecution: 'workbench:answer-execution',
  revokeExecution: 'workbench:revoke-execution',
  setMode: 'workbench:set-mode',
  writeDraft: 'workbench:write-draft',
  readDraft: 'workbench:read-draft',
  discoverDrafts: 'workbench:discover-drafts',
  browseDrafts: 'workbench:browse-drafts',
  message: 'workbench:message',
  readMessage: 'workbench:read-message',
  listMessages: 'workbench:list-messages',
  cancelMessage: 'workbench:cancel-message',
  control: 'workbench:control',
} as const;
export const MANUSCRIPT_EXPORT_CHANNELS = Object.freeze({
  capture: 'project:manuscript-export-snapshot',
  assertCurrent: 'project:manuscript-export-assert-current',
  pdf: 'manuscript-export:pdf',
});

export const PROJECT_HYDRATION_CHANNELS = Object.freeze({
  openShell: 'project:open-shell',
  reconcileChaptersMeta: 'project:reconcile-chapters-meta',
  progress: 'project:hydration-progress',
});

export const PROJECT_HYDRATION_PROGRESS_CHANNEL = 'project:hydration-progress' as const;

export const SOURCE_LIFECYCLE_UI_CHANNELS = Object.freeze({
  details: 'source-lifecycle:read-details',
  recovery: 'source-lifecycle:read-recovery',
});

export const SOURCE_UPDATE_UI_CHANNELS = Object.freeze({
  inspect: 'source-update:inspect',
  prepare: 'source-update:prepare',
  read: 'source-update:read',
  find: 'source-update:find',
  start: 'source-update:start',
  cancel: 'source-update:cancel',
  reconcile: 'source-update:reconcile',
});

export const AGENT_RESUMABILITY_CHANNELS = Object.freeze({
  resumeBgTask: 'agent:resume-bg-task',
  listInterruptedWork: 'agent:list-interrupted-work',
  recoverInterruptedWork: 'agent:recover-interrupted-work',
});

export const DEEP_INQUIRY_CHANNELS = {
  createRun: 'deep-inquiry:create-run',
  listRuns: 'deep-inquiry:list-runs',
  getRunDetail: 'deep-inquiry:get-run-detail',
  controlRun: 'deep-inquiry:control-run',
  sendSteerMessage: 'deep-inquiry:send-steer',
  markSeen: 'deep-inquiry:mark-seen',
  submitDecision: 'deep-inquiry:submit-decision',
  consultCard: 'deep-inquiry:consult-card',
  promoteConsultation: 'deep-inquiry:promote-consultation',
  stageApplyPlan: 'deep-inquiry:stage-apply-plan',
  startReading: 'deep-inquiry:start-reading',
  runReadingAction: 'deep-inquiry:run-reading-action',
  listReadingSessions: 'deep-inquiry:list-reading-sessions',
  getReadingDetail: 'deep-inquiry:get-reading-detail',
  promoteNoteToInquiry: 'deep-inquiry:promote-note',
  dispatchCardBoard: 'deep-inquiry:dispatch-card-board',
} as const;

// Push event channel (NOT in desktopIpcSchema invoke enum, per material:changed / decon:progress convention; exported from contracts/channels.ts!)
export const DEEP_INQUIRY_EVENT_CHANNEL = 'deep-inquiry:event' as const;

/**
 * Wave 18D Deep Inquiry & Reading DAG & Expert Profile invoke channels
 * (strictly Zod-free leaf constants; kept separate from legacy 16-entry `DEEP_INQUIRY_CHANNELS`).
 */
export const DEEP_INQUIRY_WAVE18_CHANNELS = Object.freeze({
  getLivingGapTree: 'deepInquiry:getLivingGapTree',
  updateLimits: 'deepInquiry:updateLimits',
  planChange: 'deepInquiry:planChange',
  branchRuling: 'deepInquiry:branchRuling',
  readingDagAction: 'deepInquiry:readingDagAction',
  listExpertProfiles: 'deepInquiry:listExpertProfiles',
} as const);

export const DEEP_READING_CHANNELS = Object.freeze({
  listReadingDocs: 'deep-inquiry:list-reading-docs',
  syncReadingTurnToChat: 'deep-inquiry:sync-reading-turn-to-chat',
} as const);

/**
 * Wave 18D `/learn` skill crystallization invoke channel (Hermes security guard + 00000 sandbox).
 */
export const CRAFT_LEARNED_SKILL_CHANNELS = Object.freeze({
  crystallizeLearnedSkill: 'craft:crystallizeLearnedSkill',
} as const);

export const OPENROUTER_CHANNELS = {
  GET_SNAPSHOT: 'openrouter:get-snapshot',
  SIGN_IN: 'openrouter:sign-in',
  CANCEL_SIGN_IN: 'openrouter:cancel-sign-in',
  SIGN_OUT: 'openrouter:sign-out',
  LIST_DECISION_MODELS: 'openrouter:list-decision-models',
  SYNC_CONNECTION: 'openrouter:sync-connection',
} as const;

export const LOCAL_LLAMA_RESOURCES_CHANNELS = {
  GET_STATUS: 'local-llama-resources:get-status',
  DOWNLOAD: 'local-llama-resources:download',
  DOWNLOAD_RUNTIME: 'local-llama-resources:download-runtime',
  CANCEL_DOWNLOAD: 'local-llama-resources:cancel-download',
  LOAD: 'local-llama-resources:load',
  UNLOAD: 'local-llama-resources:unload',
  BIND_DEFAULT: 'local-llama-resources:bind-default',
  PROGRESS_EVENT: 'local-llama-resources:progress',
} as const;

export const RESEARCH_MANAGED_TOOLS_CHANNELS = {
  GET_STATUS: 'research:managed-tools-status',
  ACTION: 'research:managed-tools-action',
  PROGRESS_EVENT: 'research:managed-tools-progress',
} as const;

export const RESEARCH_MINERU_RESOURCES_CHANNELS = {
  GET_STATUS: 'research:mineru-resources-status',
  ACTION: 'research:mineru-resources-action',
  PROGRESS_EVENT: 'research:mineru-resources-progress',
} as const;

/**
 * Wave 9B Visual Studio / Hybrid Compiler / Dictionary FTS / Personal Codex /
 * Visual Director / Cover Studio / Publish / Export Visual invoke channels.
 * Kept strictly Zod-free in this leaf module so sandboxed preload never pulls Zod.
 */
export const VISUAL_STUDIO_IPC_CHANNELS = Object.freeze({
  // Visual Studio & Asset Registry & Style Explore
  assetsList: 'visual-studio:assets-list',
  assetDetail: 'visual-studio:asset-detail',
  assetImport: 'visual-studio:asset-import',
  assetExtractMetadata: 'visual-studio:asset-extract-metadata',
  assetDelete: 'visual-studio:asset-delete',
  assetFavorite: 'visual-studio:asset-favorite',
  assetSaveSpoiler: 'visual-studio:asset-save-spoiler',
  operationPropose: 'visual-studio:operation-propose',
  operationApproveAndRun: 'visual-studio:operation-approve-and-run',
  operationControl: 'visual-studio:operation-control',
  operationResume: 'visual-studio:operation-resume',
  operationQueue: 'visual-studio:operation-queue',
  stylePackList: 'visual-studio:style-pack-list',
  stylePackSave: 'visual-studio:style-pack-save',
  stylePackImportVpack: 'visual-studio:style-pack-import-vpack',
  stylePackExportVpack: 'visual-studio:style-pack-export-vpack',
  styleExploreRun: 'visual-studio:style-explore-run',
  styleExploreReview: 'visual-studio:style-explore-review',
  styleExploreBranch: 'visual-studio:style-explore-branch',
  // Hybrid Compiler & Autopilot
  compilePrompt: 'visual-compiler:compile',
  autopilotDraft: 'visual-compiler:autopilot-draft',
  reverseExtractDna: 'visual-compiler:reverse-extract-dna',
  criticReview: 'visual-compiler:critic-review',
  // Dictionary FTS
  dictionarySearch: 'visual-dictionary:search',
  dictionaryLookup: 'visual-dictionary:lookup',
  dictionaryGroups: 'visual-dictionary:groups',
  dictionaryStats: 'visual-dictionary:stats',
  // Community Dictionary Packs & Dual-Rail Scope Preferences (Addendum #736)
  listCommunityPacks: 'visualDict:list-community-packs',
  pickCommunityPackArchive: 'visualDict:pick-local-pack',
  installCommunityPack: 'visualDict:install-community-pack',
  removeCommunityPack: 'visualDict:remove-community-pack',
  getScopePrefs: 'visualDict:get-scope-prefs',
  setScopePrefs: 'visualDict:set-scope-prefs',
  // Personal Codex & Credits Attribution (Addendum #736 local multi-file/directory codex channels)
  codexList: 'visual-codex:list',
  codexSearch: 'visual-codex:search',
  codexPickLocalFiles: 'codex:pick-local-files',
  codexImportLocal: 'codex:import-local',
  codexListSources: 'codex:list-sources',
  codexToggleSource: 'codex:toggle-source',
  codexRemoveSource: 'codex:remove-source',
  codexDelete: 'visual-codex:delete',
  creditsList: 'visual-codex:credits-list',
  // Visual Director
  directorAssess: 'visual-director:assess',
  directorGetPlan: 'visual-director:get-plan',
  directorSetPolicy: 'visual-director:set-policy',
  directorSetCadence: 'visual-director:set-cadence',
  directorDismissCandidate: 'visual-director:dismiss-candidate',
  // Cover Studio
  coverProposeSchemes: 'visual-cover:propose-schemes',
  coverRenderComposite: 'visual-cover:render-composite',
  coverSafeAreaPresets: 'visual-cover:safe-area-presets',
  // Publish & Optional Local Tools
  publishRun: 'visual-publish:run',
  publishExportPoster: 'visual-publish:export-poster',
  publishToolsStatus: 'visual-publish:tools-status',
  publishToolDownload: 'visual-publish:tool-download',
  publishToolCancel: 'visual-publish:tool-cancel',
  // Export Visual
  exportVisualPreflight: 'visual-export:preflight',
  exportVisualBundle: 'visual-export:build-bundle',
  // Wave 1B C-Tier Studio Evolution, Director/ImageOp Lightweight, Queue Pause & Prompt Presets
  evolutionGraph: 'visual-studio:evolution-graph',
  evolutionFork: 'visual-studio:evolution-fork',
  evolutionBranchMutate: 'visual-studio:evolution-branch-mutate',
  evolutionDiff: 'visual-studio:evolution-diff',
  directorToolRun: 'visual-studio:director-tool-run',
  imageOpRun: 'visual-studio:image-op-run',
  queueEnqueuePaused: 'visual-studio:queue-enqueue-paused',
  queueBatchControl: 'visual-studio:queue-batch-control',
  promptPresetsList: 'visual-studio:prompt-presets-list',
  promptPresetsMutate: 'visual-studio:prompt-presets-mutate',
  syncLiveDraft: 'visual-studio:sync-live-draft',
} as const);

/** Wave 9B push event channels (NOT in desktopIpcSchema invoke enum, per material:changed / decon:progress convention). */
export const VISUAL_STUDIO_EVENT_CHANNELS = Object.freeze({
  assetsChanged: 'visual-studio:assets-changed',
  jobProgress: 'visual-studio:job-progress',
  directorUpdated: 'visual-director:updated',
  toolDownloadProgress: 'visual-publish:tool-download-progress',
  communityDictInstallProgress: 'visualDict:install-progress',
  draftPatched: 'visual-studio:draft-patched',
} as const);

/**
 * Wave 10 Craft-KB 浏览 / 读取 / 用户覆写与内置 Skills 查询 invoke 通道（纯字符串常量，零 Zod，Preload 沙箱安全）。
 */
export const CRAFT_KB_IPC_CHANNELS = Object.freeze({
  listDocs: 'craft-kb:list-docs',
  readDoc: 'craft-kb:read-doc',
  saveOverlay: 'craft-kb:save-overlay',
  resetOverlay: 'craft-kb:reset-overlay',
  listSkills: 'craft-kb:list-skills',
  readSkill: 'craft-kb:read-skill',
} as const);

/**
 * Wave 10 跨书个人预设包中心与全局参考材料应用内只读预览 invoke 通道（纯字符串常量，零 Zod，Preload 沙箱安全）。
 */
export const PRESET_HUB_IPC_CHANNELS = Object.freeze({
  listPacks: 'preset-hub:list-packs',
  savePack: 'preset-hub:save-pack',
  deletePack: 'preset-hub:delete-pack',
  readGlobalMaterialPreview: 'preset-hub:read-global-material-preview',
} as const);

export const FOCUSED_REPAIR_CHANNELS = Object.freeze({
  preview: 'closure:focused-repair-preview',
  commit: 'closure:focused-repair-commit',
  undo: 'closure:focused-repair-undo',
} as const);

/** Cloud sync & backup invoke channels (Zod-free leaf constants; preload-sandbox safe). */
export const CLOUD_SYNC_CHANNELS = Object.freeze({
  settingsRead: 'cloud-sync:settings:read',
  settingsCommand: 'cloud-sync:settings:command',
  projectRead: 'cloud-sync:project:read',
  projectCommand: 'cloud-sync:project:command',
  projectResolveConflict: 'cloud-sync:project:resolve-conflict',
});

/** Cloud sync push event channel (excluded from invoke enum). */
export const CLOUD_SYNC_EVENT_CHANNEL = 'cloud-sync:event' as const;
