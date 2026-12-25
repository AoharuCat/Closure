/**
 * Single source of truth for Closure's 16-domain i18n split:
 *   - 4 eager Core domains compiled into `<locale>-core-*.js`
 *   - 12 lazy Feature domains compiled into `<locale>-<domain>-*.js`
 *   - Exact shell chrome leaf keys hoisted from Feature domains into `core`
 *     (copied at compile time without mutating any YAML source file).
 */

export const I18N_CORE_DOMAINS = ['workspace', 'agent', 'workbench', 'writing'] as const;
export type I18nCoreDomain = (typeof I18N_CORE_DOMAINS)[number];

export const I18N_FEATURE_DOMAINS = [
  'outline',
  'settings',
  'models',
  'visualStudio',
  'setting',
  'craft',
  'atlas',
  'world',
  'research',
  'guide',
  'cocreation',
  'decon',
] as const;
export type I18nFeatureDomain = (typeof I18N_FEATURE_DOMAINS)[number];

export type I18nDomain = I18nCoreDomain | I18nFeatureDomain;

export const I18N_CORE_DOMAIN_SET: ReadonlySet<string> = new Set(I18N_CORE_DOMAINS);
export const I18N_FEATURE_DOMAIN_SET: ReadonlySet<string> = new Set(I18N_FEATURE_DOMAINS);

/**
 * Leaf keys that live in a Feature YAML domain yet are read synchronously by
 * eager cold-start shell chrome (TopBar, SideNav, CommandPalette, CloseBehaviorDialog,
 * StatusBar, useCloseGuard, useToolEvents, useModelReadiness).
 * Copied verbatim into `<locale>-core-*.js` at compile time for zero key flash.
 */
export const CORE_HOISTED_KEY_PATHS = [
  // welcome / atlas / world / decon nav titles
  'welcome.brand',
  'atlas.title',
  'characterGraph.title',
  'decon.title',
  // guide menu entries (TopBar + commandRegistry)
  'guide.reopen',
  'guide.v2.openShowcaseTour',
  'guide.v2.reopenWizard',
  'guide.v3.openWhatsNew',
  'guide.v3.helpMenuOnboarding',
  'guide.v3.helpMenuWhatsNew',
  'guide.v3.helpMenuShowcase',
  // settings chrome (App, CloseBehaviorDialog, wallpaper toast, modelReadiness, vault notices)
  'settings.protocolAntigravityCli',
  'settings.closeDialogTitle',
  'settings.closeDialogDescActiveWork',
  'settings.closeDialogDescIdle',
  'settings.closeDialogRemember',
  'settings.closeDialogMinimizeToTray',
  'settings.closeDialogQuit',
  'settings.backgroundErrorTooLarge',
  'settings.backgroundErrorInvalidFile',
  'settings.backgroundErrorImportFailed',
  'settings.modelReadiness.missingTextModelTitle',
  'settings.modelReadiness.configureModelAction',
  'settings.modelReadiness.missingEmbeddingTitle',
  'settings.modelReadiness.configureEmbeddingAction',
  'settings.modelReadiness.missingRerankerTitle',
  'settings.modelReadiness.configureRerankerAction',
  'settings.modelReadiness.missingLocalLlamaTitle',
  'settings.modelReadiness.configureLocalLlamaAction',
  'settings.secretVaultUnavailableTitle',
  'settings.secretVaultUnavailableDesc',
  'settings.secretVaultLinuxHeadlessDesc',
  'settings.secretVaultWeakLinuxBackendDesc',
  // fileEditor chrome (close guard, save toast, tabs)
  'fileEditor.close',
  'fileEditor.reopenClosed',
  'fileEditor.splitNeedsSecondFile',
  'fileEditor.docxConvertFailed',
  'fileEditor.deconRunningOnClose',
  'fileEditor.saveFailedOnClose',
  'fileEditor.projectUnsavedOnClose',
  'fileEditor.saveFailedToast',
  // timeline chrome (StatusBar)
  'timeline.nodeCreateFailed',
  'timeline.nodeMessage',
  'timeline.save',
  'timeline.cancel',
  // kbIndex toast (useToolEvents)
  'kbIndex.indexedError',
  'kbIndex.indexedSuccess',
  // modelRoles commands (CommandPalette)
  'modelRoles.cmdOpenEnhancedSettings',
  'modelRoles.cmdOpenDecisionModels',
] as const;

export const CORE_HOISTED_TOP_KEYS: ReadonlySet<string> = new Set(
  CORE_HOISTED_KEY_PATHS.map((kp) => kp.split('.')[0]),
);
