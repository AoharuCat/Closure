import { create } from 'zustand';
import { createObservabilitySlice, type ObservabilitySlice } from './observabilitySlice';
import { createProjectSlice, type ProjectSlice } from './projectSlice';
import { createSettingsSlice, type SettingsSlice } from './settingsSlice';
import { createPanelsSlice, type PanelsSlice } from './panelsSlice';
import { createTasksSlice, type TasksSlice } from './tasksSlice';
import { createCreativeFieldsSlice, type CreativeFieldsSlice } from './creativeFieldsSlice';
import { createStructureSlice, type StructureSlice } from './structureSlice';
import { createFileTabsSlice, type FileTabsSlice } from './fileTabsSlice';
import { createNovelChapterSlice, type NovelChapterSlice } from './novelChapterSlice';
import { createOutputSlice, type OutputSlice } from './outputSlice';
import { createRecentProjectsSlice, type RecentProjectsSlice } from './recentProjectsSlice';
import { createBackgroundTasksSlice, type BackgroundTasksSlice } from './backgroundTasksSlice';
import { createUpdateSlice, type UpdateSlice } from './updateSlice';
import { createCommandPaletteSlice, type CommandPaletteSlice } from './commandPaletteSlice';
import { createAgentSessionSlice, type AgentSessionSlice } from './agentSessionSlice';
import { createAgentSkillSlice, type AgentSkillSlice } from './agentSkillSlice';
import { createAgentDiffSlice, type AgentDiffSlice } from './agentDiffSlice';
import { createChapterReviewSlice, type ChapterReviewSlice } from './chapterReviewSlice';
import { createNotificationSlice, type NotificationSlice } from './notificationSlice';
import { createAgentSettingsSlice, type AgentSettingsSlice } from './agentSettingsSlice';
import { createAutoSaveSlice, type AutoSaveSlice } from './autoSaveSlice';
import { createEditorCommandSlice, type EditorCommandSlice } from './editorCommandSlice';
import { createLocalEmbeddingSlice, type LocalEmbeddingSlice } from './localEmbeddingSlice';
import { createRerankerResourceSlice, type RerankerResourceSlice } from './rerankerResourceSlice';
import { createKbIndexSlice, type KbIndexSlice } from './kbIndexSlice';
import {
  createInsightInteractionSlice,
  type InsightInteractionSlice,
} from './insightInteractionSlice';
import { createSettingMdPatchSlice, type SettingMdPatchSlice } from './settingMdPatchSlice';
import {
  createAuthorProfilePatchSlice,
  type AuthorProfilePatchSlice,
} from './authorProfilePatchSlice';
import { createLintSlice, type LintSlice } from './lintSlice';
import { createStyleInputSlice, type StyleInputSlice } from './styleInputSlice';
import { createWorldStateSlice, type WorldStateSlice } from './worldStateSlice';
import { createSettingSlice, type SettingSlice } from './settingSlice';
import { createOutlineViewSlice, type OutlineViewSlice } from './outlineViewSlice';
import { createMaterialsSlice, type MaterialsSlice } from './materialsSlice';
import { createHomeNavSlice, type HomeNavSlice } from './homeNavSlice';
import { createCraftSlice, type CraftSlice } from './craftSlice';
import { createDeconSlice, type DeconSlice } from './deconSlice';
import { createWritingPageSlice, type WritingPageSlice } from './writingPageSlice';
import {
  createChapterDerivationSlice,
  type ChapterDerivationSlice,
} from './chapterDerivationSlice';
import {
  createDeepInquirySlice,
  ensureDeepInquiryEventSubscription,
  type DeepInquirySlice,
} from './deepInquirySlice';
import { createSourceUpdatesSlice, type SourceUpdatesSlice } from './sourceUpdatesSlice';
import { createAtlasEcosystemSlice, type AtlasEcosystemSlice } from './atlasEcosystemSlice';
import {
  createVisualStudioSlice,
  ensureVisualStudioEventSubscription,
  type VisualStudioSlice,
} from './visualStudioSlice';
import { installProjectSubscription } from './projectSubscription';
import { initAgentEvents } from './agentEvents';

export type {
  WorkspaceModule,
  WorkspacePanel,
  ActivePage,
  SidebarPanel,
  BottomPanelTab,
  ThemeSetting,
  LocaleSetting,
  ProjectMeta,
  TaskAdapter,
  AgentMode,
} from './types';
export type { MainView } from './panelsSlice';
export type { HomeSection, GlobalHubPage } from './homeNavSlice';

type AppState = ObservabilitySlice &
  ProjectSlice &
  SettingsSlice &
  PanelsSlice &
  TasksSlice &
  CreativeFieldsSlice &
  StructureSlice &
  FileTabsSlice &
  NovelChapterSlice &
  OutputSlice &
  RecentProjectsSlice &
  BackgroundTasksSlice &
  UpdateSlice &
  CommandPaletteSlice &
  AgentSessionSlice &
  AgentSkillSlice &
  AgentDiffSlice &
  ChapterReviewSlice &
  AgentSettingsSlice &
  AutoSaveSlice &
  EditorCommandSlice &
  NotificationSlice &
  KbIndexSlice &
  LocalEmbeddingSlice &
  RerankerResourceSlice &
  InsightInteractionSlice &
  SettingMdPatchSlice &
  AuthorProfilePatchSlice &
  LintSlice &
  StyleInputSlice &
  WorldStateSlice &
  SettingSlice &
  OutlineViewSlice &
  MaterialsSlice &
  HomeNavSlice &
  CraftSlice &
  DeconSlice &
  WritingPageSlice &
  ChapterDerivationSlice &
  DeepInquirySlice &
  SourceUpdatesSlice &
  AtlasEcosystemSlice &
  VisualStudioSlice;

export const useAppStore = create<AppState>()((...a) => ({
  ...createObservabilitySlice(...a),
  ...createProjectSlice(...a),
  ...createSettingsSlice(...a),
  ...createPanelsSlice(...a),
  ...createTasksSlice(...a),
  ...createCreativeFieldsSlice(...a),
  ...createStructureSlice(...a),
  ...createFileTabsSlice(...a),
  ...createNovelChapterSlice(...a),
  ...createOutputSlice(...a),
  ...createRecentProjectsSlice(...a),
  ...createBackgroundTasksSlice(...a),
  ...createUpdateSlice(...a),
  ...createCommandPaletteSlice(...a),
  ...createAgentSessionSlice(...a),
  ...createAgentSkillSlice(...a),
  ...createAgentDiffSlice(...a),
  ...createChapterReviewSlice(...a),
  ...createAgentSettingsSlice(...a),
  ...createAutoSaveSlice(...a),
  ...createEditorCommandSlice(...a),
  ...createNotificationSlice(...a),
  ...createKbIndexSlice(...a),
  ...createLocalEmbeddingSlice(...a),
  ...createRerankerResourceSlice(...a),
  ...createInsightInteractionSlice(...a),
  ...createSettingMdPatchSlice(...a),
  ...createAuthorProfilePatchSlice(...a),
  ...createLintSlice(...a),
  ...createStyleInputSlice(...a),
  ...createWorldStateSlice(...a),
  ...createSettingSlice(...a),
  ...createOutlineViewSlice(...a),
  ...createMaterialsSlice(...a),
  ...createHomeNavSlice(...a),
  ...createCraftSlice(...a),
  ...createDeconSlice(...a),
  ...createWritingPageSlice(...a),
  ...createChapterDerivationSlice(...a),
  ...createDeepInquirySlice(...a),
  ...createSourceUpdatesSlice(...a),
  ...createAtlasEcosystemSlice(...a),
  ...createVisualStudioSlice(...a),
}));

installProjectSubscription(useAppStore);

// dogfood T1 Stage 3（r7）：store 级全局流事件监听——一次注册永不清退（WeakSet 按 store
// 实例幂等，StrictMode 双挂载 / HMR 重执行免疫），按 sessionId+projectPath 分发活跃视图 /
// 后台态。必须在 store 组装完成后挂（分发器经 getState 读全量 state）。
initAgentEvents(useAppStore);
ensureDeepInquiryEventSubscription(useAppStore);
ensureVisualStudioEventSubscription(useAppStore);
