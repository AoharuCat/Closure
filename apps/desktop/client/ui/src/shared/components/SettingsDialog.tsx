import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import '../styles/layout/settings.css';
import '../../features/usage/usage.css';
import '../../features/model-settings/agy-bridge.css';
import '../../features/model-settings/agy-text-agent.css';
import '../../features/model-settings/model-providers.css';
import '../../features/model-settings/model-roles.css';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import { useShallow } from 'zustand/react/shallow';
import { Button, Dialog, DialogTitle, Input, DialogSurface, FluentIcon, Spinner } from './fluent';
import { NavIndicator } from './NavIndicator';
import { FadeRise } from './motion';
import { useDialogMotion } from './settings/useDialogMotion';
import { useModalStackRegistration, useModalStackStore } from '../store/modalStackStore';
import { SettingsLeaveGuardContext, type SettingsLeaveGuard } from './settings/settingsLeaveGuard';
import { SettingsScrollResetContext } from './settings/settingsScroll';
import {
  consumePendingEnhancedGenerationFocus,
  consumePendingSettingsModelTabJump,
  subscribeSettingsModelTabJump,
} from '../../features/model-settings/rolesModel';
import type { SettingsSectionTarget } from '../store/panelsSlice';
import {
  SETTINGS_GROUPS,
  SETTINGS_PAGES,
  SETTINGS_PAGE_BY_ID,
  type SettingsPageId,
} from './settings/settingsNavConfig';

const GeneralSettingsPage = lazy(() =>
  import('./settings/GeneralSettingsPage').then((m) => ({ default: m.GeneralSettingsPage })),
);
const AppearanceSettingsPage = lazy(() =>
  import('./settings/AppearanceSettingsPage').then((m) => ({ default: m.AppearanceSettingsPage })),
);
const WritingSettingsPage = lazy(() =>
  import('./settings/WritingSettingsPage').then((m) => ({ default: m.WritingSettingsPage })),
);
const AgentSettingsPage = lazy(() =>
  import('./settings/AgentSettingsPage').then((m) => ({ default: m.AgentSettingsPage })),
);
const PersonaSettingsPage = lazy(() =>
  import('./settings/PersonaSettingsPage').then((m) => ({ default: m.PersonaSettingsPage })),
);
const AboutSettingsPage = lazy(() =>
  import('./settings/AboutSettingsPage').then((m) => ({ default: m.AboutSettingsPage })),
);
const StudioServiceSettingsPage = lazy(() =>
  import('./settings/StudioServiceSettingsPage').then((m) => ({
    default: m.StudioServiceSettingsPage,
  })),
);
const StudioPreferencesSettingsPage = lazy(() =>
  import('./settings/StudioPreferencesSettingsPage').then((m) => ({
    default: m.StudioPreferencesSettingsPage,
  })),
);
const StudioDictionarySettingsPage = lazy(() =>
  import('./settings/StudioDictionarySettingsPage').then((m) => ({
    default: m.StudioDictionarySettingsPage,
  })),
);
const ModelSettingsPage = lazy(() =>
  import('../../features/model-settings/ModelSettingsPage').then((m) => ({
    default: m.ModelSettingsPage,
  })),
);
const KbIndexSettingsPage = lazy(() =>
  import('../../features/kb-index/KbIndexSettingsPage').then((m) => ({
    default: m.KbIndexSettingsPage,
  })),
);
const ResearchSettingsPage = lazy(() =>
  import('../../features/research-settings/ResearchSettingsPage').then((m) => ({
    default: m.ResearchSettingsPage,
  })),
);
const UsageSettingsPage = lazy(() =>
  import('../../features/usage/UsageSettingsPage').then((m) => ({ default: m.UsageSettingsPage })),
);
const PrivacySettingsPage = lazy(() =>
  import('../../features/observability/PrivacySettingsPage').then((m) => ({
    default: m.PrivacySettingsPage,
  })),
);

function SettingsPageSkeleton() {
  return (
    <div className="closure-center-pad" data-testid="settings-page-skeleton">
      <Spinner size="small" />
    </div>
  );
}

export type { SettingsPageId, SettingsSectionTarget };
type Props = { onClose: () => void; open?: boolean };

export function SettingsDialog({ onClose, open }: Props) {
  if (open === false) return null;
  return <SettingsDialogContent onClose={onClose} open={open} />;
}

function SettingsDialogContent({ onClose, open }: Props) {
  const {
    resolvedLocale,
    theme,
    setTheme,
    locale,
    setLocale,
    modelConfig,
    setModelConfig,
    loadModelConfig,
    readingFontFamily,
    setReadingFontFamily,
    readingFontWeight,
    setReadingFontWeight,
    readingFontScale,
    setReadingFontScale,
    resetReadingPreferences,
    autoCheckUpdates,
    setAutoCheckUpdates,
    closeBehavior,
    setCloseBehavior,
    showTrayIcon,
    setShowTrayIcon,
    appVersion,
    checkForUpdate,
    editorLineHeight,
    setEditorLineHeight,
    paragraphIndent,
    setParagraphIndent,
    showWordCount,
    setShowWordCount,
    autoSaveEnabled,
    setAutoSaveEnabled,
    persistPreferences,
    autoSaveInterval,
    setAutoSaveInterval,
    spellCheck,
    setSpellCheck,
    wordCountGoal,
    setWordCountGoal,
    contextRedlinePercent,
    setContextRedlinePercent,
    wallpaperUrl,
    setWallpaperUrl,
    wallpaperOpacity,
    setWallpaperOpacity,
    previewWallpaperOpacity,
    wallpaperFrostBlur,
    setWallpaperFrostBlur,
    previewWallpaperFrostBlur,
    interfaceScale,
    setInterfaceScale,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      theme: s.theme,
      setTheme: s.setTheme,
      locale: s.locale,
      setLocale: s.setLocale,
      modelConfig: s.modelConfig,
      setModelConfig: s.setModelConfig,
      loadModelConfig: s.loadModelConfig,
      readingFontFamily: s.readingFontFamily,
      setReadingFontFamily: s.setReadingFontFamily,
      readingFontWeight: s.readingFontWeight,
      setReadingFontWeight: s.setReadingFontWeight,
      readingFontScale: s.readingFontScale,
      setReadingFontScale: s.setReadingFontScale,
      resetReadingPreferences: s.resetReadingPreferences,
      autoCheckUpdates: s.autoCheckUpdates,
      setAutoCheckUpdates: s.setAutoCheckUpdates,
      closeBehavior: s.closeBehavior,
      setCloseBehavior: s.setCloseBehavior,
      showTrayIcon: s.showTrayIcon,
      setShowTrayIcon: s.setShowTrayIcon,
      appVersion: s.appVersion,
      checkForUpdate: s.checkForUpdate,
      editorLineHeight: s.editorLineHeight,
      setEditorLineHeight: s.setEditorLineHeight,
      paragraphIndent: s.paragraphIndent,
      setParagraphIndent: s.setParagraphIndent,
      showWordCount: s.showWordCount,
      setShowWordCount: s.setShowWordCount,
      autoSaveEnabled: s.autoSaveEnabled,
      setAutoSaveEnabled: s.setAutoSaveEnabled,
      persistPreferences: s.persistPreferences,
      autoSaveInterval: s.autoSaveInterval,
      setAutoSaveInterval: s.setAutoSaveInterval,
      spellCheck: s.spellCheck,
      setSpellCheck: s.setSpellCheck,
      wordCountGoal: s.wordCountGoal,
      setWordCountGoal: s.setWordCountGoal,
      contextRedlinePercent: s.contextRedlinePercent,
      setContextRedlinePercent: s.setContextRedlinePercent,
      wallpaperUrl: s.wallpaperUrl,
      setWallpaperUrl: s.setWallpaperUrl,
      wallpaperOpacity: s.wallpaperOpacity,
      setWallpaperOpacity: s.setWallpaperOpacity,
      previewWallpaperOpacity: s.previewWallpaperOpacity,
      wallpaperFrostBlur: s.wallpaperFrostBlur,
      setWallpaperFrostBlur: s.setWallpaperFrostBlur,
      previewWallpaperFrostBlur: s.previewWallpaperFrostBlur,
      interfaceScale: s.interfaceScale,
      setInterfaceScale: s.setInterfaceScale,
    })),
  );

  const { t } = useI18n(resolvedLocale);
  const targetSection = useAppStore((s) => s.settingsSectionTarget);
  const [internalOpen, setInternalOpen] = useState(true);
  const dialogOpen = open ?? internalOpen;
  const [activePage, setActivePage] = useState<SettingsPageId>(
    () => targetSection?.section ?? 'general',
  );
  const [modelInitialTab, setModelInitialTab] = useState<'api' | 'local'>('api');
  const [enhancedFocusRequest, setEnhancedFocusRequest] = useState(0);
  const [query, setQuery] = useState('');
  const titleId = useId();
  const wasOpen = useRef(false);
  const pageScrollRef = useRef<HTMLElement | null>(null);
  const lastAnchoredRequestRef = useRef<number | undefined>(undefined);
  const motion = useDialogMotion(dialogOpen);
  const closeDialogRef = useRef<() => void>(onClose);
  useModalStackRegistration('settings-dialog', dialogOpen, 'dialog', () =>
    closeDialogRef.current(),
  );

  const resetPageScroll = useCallback(() => {
    if (pageScrollRef.current) {
      pageScrollRef.current.scrollTop = 0;
    }
  }, []);

  useLayoutEffect(() => {
    if (!dialogOpen) return;
    const isFreshDocParserAnchor =
      activePage === 'research' &&
      targetSection?.section === 'research' &&
      targetSection.anchor === 'doc-parser' &&
      lastAnchoredRequestRef.current !== targetSection.requestId;
    if (isFreshDocParserAnchor) {
      lastAnchoredRequestRef.current = targetSection.requestId;
      return;
    }
    resetPageScroll();
  }, [activePage, dialogOpen, resetPageScroll, targetSection]);

  useEffect(() => {
    if (dialogOpen && !wasOpen.current) {
      setActivePage(targetSection?.section ?? 'general');
      setQuery('');
    }
    wasOpen.current = dialogOpen;
  }, [dialogOpen, targetSection]);

  // A request id lets an existing, still-open dialog revisit the same target.
  // Clearing the search keeps the target page visible in the filtered nav.
  useEffect(() => {
    if (!targetSection) return;
    if (targetSection.section === 'model') {
      setModelInitialTab(consumePendingSettingsModelTabJump() ?? 'api');
    }
    setActivePage(targetSection.section);
    setQuery('');
    if (targetSection.anchor === 'kb-index-sdk-nwm-section') {
      const raf = requestAnimationFrame(() => {
        document
          .getElementById('kb-index-sdk-nwm-section')
          ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [targetSection]);

  useEffect(() => {
    if (!dialogOpen || activePage !== 'agent') return;
    if (!consumePendingEnhancedGenerationFocus()) return;
    setEnhancedFocusRequest((n) => n + 1);
    const raf = requestAnimationFrame(() => {
      document
        .getElementById('roles-enhanced-generation-section')
        ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    });
    return () => cancelAnimationFrame(raf);
  }, [dialogOpen, activePage, targetSection]);

  // Preserve the original conditionally-mounted API for existing callers. A
  // persistent host may instead control `open` so Fluent can restore focus.
  useEffect(() => {
    if (open !== undefined || internalOpen) return;
    const frame = requestAnimationFrame(onClose);
    return () => cancelAnimationFrame(frame);
  }, [internalOpen, onClose, open]);

  // W9（design §14.4）：分页登记的离开守卫——切分页 / 关闭前询问（如模型详情有未保存的更改）。
  const leaveGuard = useRef<SettingsLeaveGuard | null>(null);
  const registerLeaveGuard = useCallback((guard: SettingsLeaveGuard | null) => {
    leaveGuard.current = guard;
  }, []);
  // 无守卫时同步执行（不引入微任务延迟，焦点与既有测试时序不变）；有守卫时等它答复。
  const whenLeaveAllowed = (proceed: () => void) => {
    const guard = leaveGuard.current;
    if (!guard) {
      proceed();
      return;
    }
    // 守卫自身抛错（如组件已卸载后 setState）按「不允许离开」处理并吞掉 rejection——
    // 否则 void 链产生 unhandled rejection。
    void Promise.resolve(guard())
      .then((ok) => {
        if (ok) proceed();
      })
      .catch(() => {});
  };

  const closeDialog = useCallback(
    () =>
      whenLeaveAllowed(() => {
        leaveGuard.current = null;
        if (open === undefined) setInternalOpen(false);
        else onClose();
      }),
    [onClose, open],
  );
  closeDialogRef.current = closeDialog;

  // BUG-W9B-P2-02：键盘 Escape 可靠关闭设置弹窗（严格校验 modalStackStore 栈顶序并尊重未保存离开守卫与下拉浮层）。
  useEffect(() => {
    if (!dialogOpen || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!useModalStackStore.getState().isTopModal('settings-dialog')) return;
      if (document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeDialog, dialogOpen]);

  const goPage = useCallback(
    (id: SettingsPageId, initialTab: 'api' | 'local' = 'api') => {
      if (id === activePage) {
        if (id === 'model') setModelInitialTab(initialTab);
        setQuery('');
        return;
      }
      whenLeaveAllowed(() => {
        if (id === 'model') setModelInitialTab(initialTab);
        setActivePage(id);
        setQuery('');
      });
    },
    [activePage],
  );

  useEffect(() => {
    return subscribeSettingsModelTabJump((tab) => {
      goPage('model', tab);
    });
  }, [goPage]);

  const normalizedQuery = query.trim().toLocaleLowerCase(resolvedLocale);
  const visibleGroups = SETTINGS_GROUPS.map((group) => ({
    ...group,
    pages: group.pages.filter((id) => {
      const page = SETTINGS_PAGE_BY_ID.get(id);
      if (!page) return false;
      return (
        !normalizedQuery ||
        [page.labelKey, group.labelKey, ...page.searchKeys]
          // t() of a missing key conventionally returns the key itself; matching
          // that fallback would make any "settings." query match every page.
          .some((key) => {
            const text = t(key);
            return text !== key && text.toLocaleLowerCase(resolvedLocale).includes(normalizedQuery);
          })
      );
    }),
  })).filter((group) => group.pages.length > 0);

  const renderPage = () => {
    switch (activePage) {
      case 'general':
        return (
          <GeneralSettingsPage
            t={t}
            locale={locale}
            setLocale={setLocale}
            autoCheckUpdates={autoCheckUpdates}
            setAutoCheckUpdates={setAutoCheckUpdates}
            appVersion={appVersion}
            onCheckForUpdate={() => {
              void checkForUpdate();
            }}
            contextRedlinePercent={contextRedlinePercent}
            setContextRedlinePercent={setContextRedlinePercent}
            showTrayIcon={showTrayIcon}
            setShowTrayIcon={setShowTrayIcon}
            closeBehavior={closeBehavior}
            setCloseBehavior={setCloseBehavior}
          />
        );
      case 'appearance':
        return (
          <AppearanceSettingsPage
            t={t}
            theme={theme}
            setTheme={setTheme}
            editorLineHeight={editorLineHeight}
            setEditorLineHeight={setEditorLineHeight}
            readingFontFamily={readingFontFamily}
            setReadingFontFamily={setReadingFontFamily}
            readingFontWeight={readingFontWeight}
            setReadingFontWeight={setReadingFontWeight}
            readingFontScale={readingFontScale}
            setReadingFontScale={setReadingFontScale}
            resetReadingPreferences={resetReadingPreferences}
            wallpaperUrl={wallpaperUrl}
            setWallpaperUrl={setWallpaperUrl}
            wallpaperOpacity={wallpaperOpacity}
            setWallpaperOpacity={setWallpaperOpacity}
            previewWallpaperOpacity={previewWallpaperOpacity}
            wallpaperFrostBlur={wallpaperFrostBlur}
            setWallpaperFrostBlur={setWallpaperFrostBlur}
            previewWallpaperFrostBlur={previewWallpaperFrostBlur}
            interfaceScale={interfaceScale}
            setInterfaceScale={setInterfaceScale}
          />
        );
      case 'writing':
        return (
          <WritingSettingsPage
            t={t}
            paragraphIndent={paragraphIndent}
            setParagraphIndent={setParagraphIndent}
            showWordCount={showWordCount}
            setShowWordCount={setShowWordCount}
            autoSaveEnabled={autoSaveEnabled}
            setAutoSaveEnabled={setAutoSaveEnabled}
            persistPreferences={persistPreferences}
            autoSaveInterval={autoSaveInterval}
            setAutoSaveInterval={setAutoSaveInterval}
            spellCheck={spellCheck}
            setSpellCheck={setSpellCheck}
            wordCountGoal={wordCountGoal}
            setWordCountGoal={setWordCountGoal}
          />
        );
      case 'model':
        return (
          <ModelSettingsPage
            t={t}
            modelConfig={modelConfig}
            setModelConfig={setModelConfig}
            onOpenIndex={() => goPage('kb-index')}
            onOpenAssignments={() => goPage('agent')}
            initialTab={modelInitialTab}
          />
        );
      case 'agent':
        return (
          <AgentSettingsPage
            t={t}
            modelConfig={modelConfig}
            setModelConfig={setModelConfig}
            reloadConfig={loadModelConfig}
            onOpenPersona={() => goPage('persona')}
            enhancedFocusRequest={enhancedFocusRequest}
          />
        );
      case 'persona':
        return <PersonaSettingsPage t={t} />;
      case 'kb-index':
        return <KbIndexSettingsPage t={t} onOpenModels={() => goPage('model', 'local')} />;
      case 'research':
        return (
          <ResearchSettingsPage
            t={t}
            parserFocusRequest={
              targetSection?.anchor === 'doc-parser' ? targetSection.requestId : undefined
            }
          />
        );
      case 'usage':
        return <UsageSettingsPage t={t} />;
      case 'studio-service':
        return <StudioServiceSettingsPage t={t} />;
      case 'studio-preferences':
        return <StudioPreferencesSettingsPage t={t} />;
      case 'studio-dictionary':
        return <StudioDictionarySettingsPage t={t} />;
      case 'privacy':
        return <PrivacySettingsPage t={t} />;
      case 'about':
        return (
          <AboutSettingsPage
            t={t}
            appVersion={appVersion}
            onCheckForUpdate={() => {
              void checkForUpdate();
            }}
          />
        );
    }
  };

  // 指示条随选中页与导航几何（搜索过滤会增减条目）一起变；选中页被过滤掉时自动隐藏。
  const visiblePageIds = visibleGroups.flatMap((group) => group.pages);
  const indicatorKey = `${activePage}|${visiblePageIds.join(',')}`;

  return (
    <Dialog
      open={dialogOpen}
      modalType="modal"
      inertTrapFocus={true}
      onOpenChange={(_, data) => {
        if (!data.open) closeDialog();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="settings-dialog closure-settings-dialog"
        aria-labelledby={titleId}
        backdrop={{ onMouseDown: (event) => leaveGuard.current && event.preventDefault() }}
        {...motion.surface}
      >
        <div className="settings-dialog-header">
          <DialogTitle id={titleId} className="settings-dialog-title">
            {t('nav.settings')}
          </DialogTitle>
          <Button
            appearance="subtle"
            className="settings-dialog-close"
            icon={<FluentIcon name="close" />}
            onClick={closeDialog}
            aria-label={t('settings.close')}
          />
        </div>
        <div className="settings-dialog-body settings-dialog-body-with-nav">
          <nav className="settings-dialog-nav" aria-label={t('nav.settings')}>
            <div className="settings-dialog-nav-search">
              <Input
                className="settings-dialog-search"
                aria-label={t('settings.searchPages')}
                contentBefore={<FluentIcon name="search" />}
                placeholder={t('settings.searchPages')}
                value={query}
                onChange={(_, data) => setQuery(data.value)}
              />
            </div>
            <div className="settings-dialog-nav-list">
              {visibleGroups.length ? (
                visibleGroups.map((group) => (
                  <div className="settings-dialog-nav-group" key={group.labelKey}>
                    <span className="settings-dialog-nav-group-label">{t(group.labelKey)}</span>
                    {group.pages.map((id) => {
                      const page = SETTINGS_PAGES.find((entry) => entry.id === id)!;
                      return (
                        <Button
                          key={id}
                          appearance="subtle"
                          className={`settings-dialog-nav-item${activePage === id ? ' is-active' : ''}`}
                          aria-current={activePage === id ? 'page' : undefined}
                          onClick={() => goPage(id)}
                        >
                          <FluentIcon
                            name={page.icon}
                            filled={activePage === id}
                            className="settings-dialog-nav-icon"
                          />
                          <span>{t(page.labelKey)}</span>
                        </Button>
                      );
                    })}
                  </div>
                ))
              ) : (
                <span className="settings-dialog-search-empty">
                  {t('settings.noSearchResults')}
                </span>
              )}
              <NavIndicator
                className="settings-dialog-nav-indicator"
                selector='.settings-dialog-nav-item[aria-current="page"]'
                selectionKey={indicatorKey}
              />
            </div>
          </nav>

          <section
            ref={pageScrollRef}
            className="settings-dialog-page"
            aria-label={t(SETTINGS_PAGE_BY_ID.get(activePage)?.labelKey ?? 'settings.general')}
          >
            {/* 页面切换只做入场（与工作区页面切换同款 FadeRise，距离收短到 4px）。 */}
            <SettingsScrollResetContext.Provider value={resetPageScroll}>
              <SettingsLeaveGuardContext.Provider value={registerLeaveGuard}>
                <FadeRise key={`settings:${activePage}`} distance={4}>
                  <div className="settings-dialog-page-inner">
                    <Suspense fallback={<SettingsPageSkeleton />}>{renderPage()}</Suspense>
                  </div>
                </FadeRise>
              </SettingsLeaveGuardContext.Provider>
            </SettingsScrollResetContext.Provider>
          </section>
        </div>
      </DialogSurface>
    </Dialog>
  );
}
