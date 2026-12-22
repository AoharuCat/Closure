import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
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
import {
  Button,
  Dialog,
  DialogTitle,
  Input,
  DialogSurface,
  FluentIcon,
  Spinner,
  type DialogProps,
} from './fluent';
import { NavIndicator } from './NavIndicator';
import { FadeRise } from './motion';
import { useDialogMotion } from './settings/useDialogMotion';
import { useModalStackRegistration, useModalStackStore } from '../store/modalStackStore';
import {
  SettingsLeaveGuardContext,
  useSettingsLeaveController,
} from './settings/settingsLeaveGuard';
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
import {
  AboutSettingsPage,
  AgentSettingsPage,
  AppearanceSettingsPage,
  CloudSyncSettingsPage,
  GeneralSettingsPage,
  KbIndexSettingsPage,
  ModelSettingsPage,
  PersonaSettingsPage,
  PrivacySettingsPage,
  ResearchSettingsPage,
  StudioDictionarySettingsPage,
  StudioPreferencesSettingsPage,
  StudioServiceSettingsPage,
  UsageSettingsPage,
  WritingSettingsPage,
} from './settings/settingsLazyPages';
export type { SettingsPageId, SettingsSectionTarget };
type Props = { onClose: () => void; open?: boolean };

const SETTINGS_STORE_KEYS = [
  'resolvedLocale',
  'theme',
  'setTheme',
  'locale',
  'setLocale',
  'modelConfig',
  'setModelConfig',
  'loadModelConfig',
  'readingFontFamily',
  'setReadingFontFamily',
  'readingFontWeight',
  'setReadingFontWeight',
  'readingFontScale',
  'setReadingFontScale',
  'resetReadingPreferences',
  'autoCheckUpdates',
  'setAutoCheckUpdates',
  'closeBehavior',
  'setCloseBehavior',
  'showTrayIcon',
  'setShowTrayIcon',
  'appVersion',
  'checkForUpdate',
  'editorLineHeight',
  'setEditorLineHeight',
  'paragraphIndent',
  'setParagraphIndent',
  'showWordCount',
  'setShowWordCount',
  'autoSaveEnabled',
  'setAutoSaveEnabled',
  'persistPreferences',
  'autoSaveInterval',
  'setAutoSaveInterval',
  'spellCheck',
  'setSpellCheck',
  'wordCountGoal',
  'setWordCountGoal',
  'contextRedlinePercent',
  'setContextRedlinePercent',
  'wallpaperUrl',
  'setWallpaperUrl',
  'wallpaperOpacity',
  'setWallpaperOpacity',
  'previewWallpaperOpacity',
  'wallpaperFrostBlur',
  'setWallpaperFrostBlur',
  'previewWallpaperFrostBlur',
  'interfaceScale',
  'setInterfaceScale',
] as const;

type AppState = ReturnType<typeof useAppStore.getState>;
type SettingsStoreSlice = Pick<AppState, (typeof SETTINGS_STORE_KEYS)[number]>;

function selectSettingsSlice(state: AppState): SettingsStoreSlice {
  const out = {} as Record<string, unknown>;
  for (const key of SETTINGS_STORE_KEYS) out[key] = state[key];
  return out as SettingsStoreSlice;
}

export function SettingsDialog({ onClose, open }: Props) {
  const [internalOpen, setInternalOpen] = useState(true);
  const dialogOpen = open ?? internalOpen;
  const [contentMounted, setContentMounted] = useState(dialogOpen);
  if (dialogOpen && !contentMounted) setContentMounted(true);
  const titleId = useId();
  const motion = useDialogMotion(dialogOpen);
  const dialogOpenRef = useRef(dialogOpen);
  dialogOpenRef.current = dialogOpen;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitDoneRef = useRef(false);
  const skipMotion =
    motion.dialog.surfaceMotion === null ||
    (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent));
  const clearTimer = useCallback(() => {
    if (exitTimerRef.current !== null) clearTimeout(exitTimerRef.current);
    exitTimerRef.current = null;
  }, []);
  const commitExit = useCallback(() => {
    clearTimer();
    if (dialogOpenRef.current || exitDoneRef.current) return;
    exitDoneRef.current = true;
    setContentMounted(false);
    if (open === undefined) onCloseRef.current();
  }, [clearTimer, open]);
  useEffect(() => {
    if (dialogOpen) {
      exitDoneRef.current = false;
      return clearTimer();
    }
    if (!contentMounted) return;
    if (skipMotion) return commitExit();
    exitTimerRef.current = setTimeout(commitExit, 360);
    return clearTimer;
  }, [clearTimer, commitExit, contentMounted, dialogOpen, skipMotion]);
  const surfaceMotion = useMemo<DialogProps['surfaceMotion']>(() => {
    if (skipMotion) return null;
    return { onMotionFinish: (_, d) => d.direction === 'exit' && commitExit() };
  }, [commitExit, skipMotion]);
  // W9（design §14.4）：分页登记的离开守卫——切分页 / 关闭前询问（如模型详情有未保存的更改）。
  const leave = useSettingsLeaveController();
  const closeDialog = useCallback(
    () =>
      leave.whenLeaveAllowed(() => {
        leave.clearLeaveGuard();
        if (open === undefined) setInternalOpen(false);
        else onCloseRef.current();
      }),
    [leave.clearLeaveGuard, leave.whenLeaveAllowed, open],
  );
  const closeDialogRef = useRef(closeDialog);
  closeDialogRef.current = closeDialog;
  useModalStackRegistration('settings-dialog', dialogOpen, 'dialog', () =>
    closeDialogRef.current(),
  );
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
  return (
    <Dialog
      open={dialogOpen}
      modalType="modal"
      inertTrapFocus={true}
      onOpenChange={(_, d) => !d.open && closeDialog()}
      surfaceMotion={surfaceMotion}
    >
      <DialogSurface
        ref={leave.surfaceRef}
        className="settings-dialog closure-settings-dialog"
        aria-labelledby={titleId}
        {...motion.surface}
        backdrop={leave.mergeSurfaceBackdrop(motion.surface)}
      >
        {contentMounted && (
          <SettingsDialogContent
            dialogOpen={dialogOpen}
            titleId={titleId}
            closeDialog={closeDialog}
            whenLeaveAllowed={leave.whenLeaveAllowed}
            registerLeaveGuard={leave.registerLeaveGuard}
          />
        )}
      </DialogSurface>
    </Dialog>
  );
}

function SettingsDialogContent({
  dialogOpen,
  titleId,
  closeDialog,
  whenLeaveAllowed,
  registerLeaveGuard,
}: {
  dialogOpen: boolean;
  titleId: string;
  closeDialog: () => void;
  whenLeaveAllowed: (action: () => void) => void;
  registerLeaveGuard: ReturnType<typeof useSettingsLeaveController>['registerLeaveGuard'];
}) {
  const s = useAppStore(useShallow(selectSettingsSlice));
  const { t } = useI18n(s.resolvedLocale);
  const targetSection = useAppStore((st) => st.settingsSectionTarget);
  const [activePage, setActivePage] = useState<SettingsPageId>(
    () => targetSection?.section ?? 'general',
  );
  const [modelInitialTab, setModelInitialTab] = useState<'api' | 'local'>('api');
  const [enhancedFocusRequest, setEnhancedFocusRequest] = useState(0);
  const [query, setQuery] = useState('');
  const wasOpen = useRef(false);
  const pageScrollRef = useRef<HTMLElement | null>(null);
  const lastAnchoredRequestRef = useRef<number | undefined>(undefined);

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
    if (targetSection.anchor !== 'kb-index-sdk-nwm-section') return;
    const raf = requestAnimationFrame(() =>
      document.getElementById('kb-index-sdk-nwm-section')?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'start',
      }),
    );
    return () => cancelAnimationFrame(raf);
  }, [targetSection]);

  useEffect(() => {
    if (!dialogOpen || activePage !== 'agent' || !consumePendingEnhancedGenerationFocus()) return;
    setEnhancedFocusRequest((n) => n + 1);
    const raf = requestAnimationFrame(() =>
      document.getElementById('roles-enhanced-generation-section')?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'start',
      }),
    );
    return () => cancelAnimationFrame(raf);
  }, [dialogOpen, activePage, targetSection]);

  const goPage = useCallback(
    (id: SettingsPageId, initialTab: 'api' | 'local' = 'api') => {
      if (id === activePage) {
        if (id === 'model') setModelInitialTab(initialTab);
        return setQuery('');
      }
      whenLeaveAllowed(() => {
        if (id === 'model') setModelInitialTab(initialTab);
        setActivePage(id);
        setQuery('');
      });
    },
    [activePage],
  );

  useEffect(() => subscribeSettingsModelTabJump((tab) => goPage('model', tab)), [goPage]);

  const q = query.trim().toLocaleLowerCase(s.resolvedLocale);
  const visibleGroups = SETTINGS_GROUPS.map((g) => ({
    ...g,
    pages: g.pages.filter((id) => {
      const p = SETTINGS_PAGE_BY_ID.get(id);
      if (!p) return false;
      return (
        !q ||
        [p.labelKey, g.labelKey, ...p.searchKeys].some((k) => {
          const text = t(k);
          return text !== k && text.toLocaleLowerCase(s.resolvedLocale).includes(q);
        })
      );
    }),
  })).filter((g) => g.pages.length > 0);

  const renderPage = () => {
    switch (activePage) {
      case 'general':
        return (
          <GeneralSettingsPage
            t={t}
            locale={s.locale}
            setLocale={s.setLocale}
            autoCheckUpdates={s.autoCheckUpdates}
            setAutoCheckUpdates={s.setAutoCheckUpdates}
            appVersion={s.appVersion}
            onCheckForUpdate={() => void s.checkForUpdate()}
            contextRedlinePercent={s.contextRedlinePercent}
            setContextRedlinePercent={s.setContextRedlinePercent}
            showTrayIcon={s.showTrayIcon}
            setShowTrayIcon={s.setShowTrayIcon}
            closeBehavior={s.closeBehavior}
            setCloseBehavior={s.setCloseBehavior}
          />
        );
      case 'appearance':
        return (
          <AppearanceSettingsPage
            t={t}
            theme={s.theme}
            setTheme={s.setTheme}
            editorLineHeight={s.editorLineHeight}
            setEditorLineHeight={s.setEditorLineHeight}
            readingFontFamily={s.readingFontFamily}
            setReadingFontFamily={s.setReadingFontFamily}
            readingFontWeight={s.readingFontWeight}
            setReadingFontWeight={s.setReadingFontWeight}
            readingFontScale={s.readingFontScale}
            setReadingFontScale={s.setReadingFontScale}
            resetReadingPreferences={s.resetReadingPreferences}
            wallpaperUrl={s.wallpaperUrl}
            setWallpaperUrl={s.setWallpaperUrl}
            wallpaperOpacity={s.wallpaperOpacity}
            setWallpaperOpacity={s.setWallpaperOpacity}
            previewWallpaperOpacity={s.previewWallpaperOpacity}
            wallpaperFrostBlur={s.wallpaperFrostBlur}
            setWallpaperFrostBlur={s.setWallpaperFrostBlur}
            previewWallpaperFrostBlur={s.previewWallpaperFrostBlur}
            interfaceScale={s.interfaceScale}
            setInterfaceScale={s.setInterfaceScale}
          />
        );
      case 'writing':
        return (
          <WritingSettingsPage
            t={t}
            paragraphIndent={s.paragraphIndent}
            setParagraphIndent={s.setParagraphIndent}
            showWordCount={s.showWordCount}
            setShowWordCount={s.setShowWordCount}
            autoSaveEnabled={s.autoSaveEnabled}
            setAutoSaveEnabled={s.setAutoSaveEnabled}
            persistPreferences={s.persistPreferences}
            autoSaveInterval={s.autoSaveInterval}
            setAutoSaveInterval={s.setAutoSaveInterval}
            spellCheck={s.spellCheck}
            setSpellCheck={s.setSpellCheck}
            wordCountGoal={s.wordCountGoal}
            setWordCountGoal={s.setWordCountGoal}
          />
        );
      case 'model':
        return (
          <ModelSettingsPage
            t={t}
            modelConfig={s.modelConfig}
            setModelConfig={s.setModelConfig}
            onOpenIndex={() => goPage('kb-index')}
            onOpenAssignments={() => goPage('agent')}
            initialTab={modelInitialTab}
          />
        );
      case 'agent':
        return (
          <AgentSettingsPage
            t={t}
            modelConfig={s.modelConfig}
            setModelConfig={s.setModelConfig}
            reloadConfig={s.loadModelConfig}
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
      case 'cloud-sync':
        return <CloudSyncSettingsPage t={t} />;
      case 'about':
        return (
          <AboutSettingsPage
            t={t}
            appVersion={s.appVersion}
            onCheckForUpdate={() => void s.checkForUpdate()}
          />
        );
    }
  };

  // 指示条随选中页与导航几何（搜索过滤会增减条目）一起变；选中页被过滤掉时自动隐藏。
  const visiblePageIds = visibleGroups.flatMap((group) => group.pages);
  const indicatorKey = `${activePage}|${visiblePageIds.join(',')}`;

  return (
    <>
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
              <span className="settings-dialog-search-empty">{t('settings.noSearchResults')}</span>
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
                  <Suspense
                    fallback={
                      <div className="closure-center-pad" data-testid="settings-page-skeleton">
                        <Spinner size="small" />
                      </div>
                    }
                  >
                    {renderPage()}
                  </Suspense>
                </div>
              </FadeRise>
            </SettingsLeaveGuardContext.Provider>
          </SettingsScrollResetContext.Provider>
        </section>
      </div>
    </>
  );
}
