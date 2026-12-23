import type { FluentIconName } from '../fluent';
import type { SettingsSection } from '../../store/panelsSlice';

export type SettingsPageId = SettingsSection;

export const SETTINGS_PAGES: Array<{
  id: SettingsPageId;
  icon: FluentIconName;
  labelKey: string;
  searchKeys: string[];
}> = [
  {
    id: 'general',
    icon: 'settings',
    labelKey: 'settings.general',
    searchKeys: [
      'settings.language',
      'settings.defaultWorkbenchMode',
      'settings.windowAndTray',
      'settings.showTrayIcon',
      'settings.closeBehavior',
      'settings.windowAndTraySearchKeywords',
      'settings.updates',
      'settings.contextRedline',
    ],
  },
  {
    id: 'appearance',
    icon: 'eye',
    labelKey: 'settings.appearance',
    searchKeys: [
      'settings.theme',
      'settings.visualEffects',
      'settings.themePalette',
      'settings.windowMaterial',
      'settings.streamTextEffect',
      'settings.readingFont',
      'settings.background',
      'settings.backgroundDesc',
      'settings.backgroundOpacity',
      'settings.backgroundFrost',
      'settings.backgroundSearchKeywords',
      'settings.interfaceScale',
    ],
  },
  {
    id: 'writing',
    icon: 'edit',
    labelKey: 'settings.editorPreferences',
    searchKeys: ['settings.autoSave', 'settings.spellCheck', 'settings.wordCountGoal'],
  },
  {
    id: 'model',
    icon: 'cloud',
    labelKey: 'settings.modelConfig',
    searchKeys: [
      'settings.profileName',
      'settings.apiKey',
      'settings.modelProtocol',
      'settings.modelList',
      'settings.modelCloudGroupTitle',
      'settings.modelCliGroupTitle',
      'settings.modelLocalGroupTitle',
      'agyBridge.quotaSaverTitle',
      'agyBridge.conservativeConcurrencyTitle',
      'agyBridge.quotaSearchKeywords',
      'embeddingSettings.title',
      'rerankerResource.title',
      'localDecision.title',
      'modelRoles.modelDecisionSearchKeywords',
      'openrouter.title',
    ],
  },
  {
    id: 'agent',
    icon: 'bot',
    labelKey: 'settings.agent',
    searchKeys: [
      'modelRoles.presetTitle',
      'modelRoles.writingTitle',
      'modelRoles.retrievalTitle',
      'modelRoles.poolsTitle',
      'modelRoles.enhancedTitle',
      'modelRoles.decisionRoutingTitle',
      'modelRoles.enhancedSearchKeywords',
      'tavernCompat.searchKeywords',
      'settings.embeddingModel',
      'settings.rerankModel',
      'researchSettings.visionTitle',
    ],
  },
  {
    id: 'persona',
    icon: 'people',
    labelKey: 'settings.persona',
    searchKeys: ['overviewSetup.personaGroupTitle', 'overviewSetup.personaSearchKeywords'],
  },
  {
    id: 'kb-index',
    icon: 'library',
    labelKey: 'settings.kbIndex',
    searchKeys: [
      'kbIndex.craftTitle',
      'kbIndex.storyTitle',
      'kbIndex.maintenanceTitle',
      'embeddingSettings.globalBudget.title',
    ],
  },
  {
    id: 'research',
    icon: 'search',
    labelKey: 'settings.research',
    searchKeys: [
      'researchSettings.searchTitle',
      'researchSettings.readingGroupTitle',
      'researchSettings.docTitle',
      'researchSettings.toolsGroupTitle',
      'researchSettings.proxyTitle',
      'researchSettings.wikiTitle',
    ],
  },
  {
    id: 'usage',
    icon: 'dataUsage',
    labelKey: 'settings.usage',
    searchKeys: ['usagePanel.tokens', 'usagePanel.budget', 'usagePanel.retention'],
  },
  {
    id: 'studio-service',
    icon: 'image',
    labelKey: 'settings.studioService',
    searchKeys: [
      'settings.studioNovelAiGroup',
      'settings.studioNetworkGroup',
      'settings.studioUsageGroup',
    ],
  },
  {
    id: 'studio-preferences',
    icon: 'sparkle',
    labelKey: 'settings.studioPreferences',
    searchKeys: [
      'settings.studioDefaultParamsGroup',
      'settings.studioAgentGuardrailsGroup',
      'settings.studioAiRoutingGroup',
    ],
  },
  {
    id: 'studio-dictionary',
    icon: 'book',
    labelKey: 'settings.studioDictionary',
    searchKeys: [
      'settings.studioDictGroup',
      'settings.studioBlurGroup',
      'settings.studioTypographyTrashGroup',
    ],
  },
  {
    id: 'privacy',
    icon: 'shield',
    labelKey: 'settings.privacy',
    searchKeys: [
      'observability.settings.basicTitle',
      'observability.settings.diagnosticsTitle',
      'observability.settings.queueGroup',
      'observability.settings.deleteAllTitle',
    ],
  },
  {
    id: 'cloud-sync',
    icon: 'cloud',
    labelKey: 'settings.cloudSync',
    searchKeys: [
      'settings.cloudSyncSearchKeywords',
      'cloudSync.s3.endpoint',
      'cloudSync.s3.bucket',
      'cloudSync.global.title',
      'cloudSync.remoteProjects.title',
    ],
  },
  {
    id: 'about',
    icon: 'info',
    labelKey: 'settings.about',
    searchKeys: [
      'settings.currentVersion',
      'settings.aboutHomepage',
      'settings.creditsTitle',
      'settings.aboutFontLicenses',
    ],
  },
];

export const SETTINGS_GROUPS: Array<{ labelKey: string; pages: SettingsPageId[] }> = [
  { labelKey: 'settings.groupPreferences', pages: ['general', 'appearance', 'writing'] },
  {
    labelKey: 'settings.groupAiData',
    pages: ['model', 'agent', 'persona', 'kb-index', 'research', 'usage'],
  },
  {
    labelKey: 'settings.groupImageStudio',
    pages: ['studio-service', 'studio-preferences', 'studio-dictionary'],
  },
  { labelKey: 'settings.groupSystem', pages: ['privacy', 'cloud-sync', 'about'] },
];

export const SETTINGS_PAGE_BY_ID = new Map(SETTINGS_PAGES.map((page) => [page.id, page]));
