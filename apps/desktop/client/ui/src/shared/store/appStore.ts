import { create } from 'zustand';
import { createObservabilitySlice, type ObservabilitySlice } from './observabilitySlice';
import { createProjectSlice, type ProjectSlice } from './projectSlice';
import { createSettingsSlice, type SettingsSlice } from './settingsSlice';
import { createPanelsSlice, type PanelsSlice } from './panelsSlice';
import { createCreativeFieldsSlice, type CreativeFieldsSlice } from './creativeFieldsSlice';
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
import { createNotificationSlice, type NotificationSlice } from './notificationSlice';
import { createAgentSettingsSlice, type AgentSettingsSlice } from './agentSettingsSlice';
import { createAutoSaveSlice, type AutoSaveSlice } from './autoSaveSlice';
import { createEditorCommandSlice, type EditorCommandSlice } from './editorCommandSlice';
import {
  createInsightInteractionSlice,
  type InsightInteractionSlice,
} from './insightInteractionSlice';
import { createSettingMdPatchSlice, type SettingMdPatchSlice } from './settingMdPatchSlice';
import {
  createAuthorProfilePatchSlice,
  type AuthorProfilePatchSlice,
} from './authorProfilePatchSlice';
import { createStyleInputSlice, type StyleInputSlice } from './styleInputSlice';
import { createHomeNavSlice, type HomeNavSlice } from './homeNavSlice';
import { createWritingPageSlice, type WritingPageSlice } from './writingPageSlice';
import {
  createChapterDerivationSlice,
  type ChapterDerivationSlice,
} from './chapterDerivationSlice';
import { installProjectSubscription } from './projectSubscription';
import { initAgentEvents } from './agentEvents';
import { ensureLazyDeepInquiryEventBridge } from './lazyEventBridges';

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
  CreativeFieldsSlice &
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
  AgentSettingsSlice &
  AutoSaveSlice &
  EditorCommandSlice &
  NotificationSlice &
  InsightInteractionSlice &
  SettingMdPatchSlice &
  AuthorProfilePatchSlice &
  StyleInputSlice &
  HomeNavSlice &
  WritingPageSlice &
  ChapterDerivationSlice;

export const useAppStore = create<AppState>()((...a) => ({
  ...createObservabilitySlice(...a),
  ...createProjectSlice(...a),
  ...createSettingsSlice(...a),
  ...createPanelsSlice(...a),
  ...createCreativeFieldsSlice(...a),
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
  ...createAgentSettingsSlice(...a),
  ...createAutoSaveSlice(...a),
  ...createEditorCommandSlice(...a),
  ...createNotificationSlice(...a),
  ...createInsightInteractionSlice(...a),
  ...createSettingMdPatchSlice(...a),
  ...createAuthorProfilePatchSlice(...a),
  ...createStyleInputSlice(...a),
  ...createHomeNavSlice(...a),
  ...createWritingPageSlice(...a),
  ...createChapterDerivationSlice(...a),
}));

installProjectSubscription(useAppStore);

initAgentEvents(useAppStore);
ensureLazyDeepInquiryEventBridge();
