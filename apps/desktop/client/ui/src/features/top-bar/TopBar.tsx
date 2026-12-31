import {
  lazy,
  Suspense,
  useState,
  useCallback,
  useMemo,
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { importDocx, readFile } from '../../shared/api/filesystem';
import {
  GIT_BRANCH_CHANGED_EVENT,
  gitCurrentBranch,
  gitIsRepo,
  isNonDefaultProjectBranch,
  requestTimelineBranchSwitcherOpen,
} from '../../shared/api/git';
import { normalizePath } from '../../shared/utils/paths';
import logoUrl from '../../assets/logo.png';
import { NewProjectDialog } from '../../shared/components/NewProjectDialog';
import { WindowControls, detectIsLinux } from '../../shared/components/WindowControls';
import {
  formatReplaceShortcut,
  formatShortcut,
  isMacPlatform,
} from '../../shared/platform/macosShortcuts';
import { UpdateAvailableDialog } from '../../shared/components/UpdateAvailableDialog';
import { useGlobalShortcuts } from '../../shared/hooks/useGlobalShortcuts';
import { flushAllBeforeSaveOrCommit } from '../../shared/hooks/useCloseGuard';
import { useOpenProject } from '../../shared/hooks/useOpenProject';
import { useFirstOpenMount } from '../../shared/hooks/useDialogExitLifecycle';
import { MenuDropdown, type MenuItem } from './MenuDropdown';
import { NotificationCenter } from '../notifications/NotificationCenter';
import { getTourCopy } from '../tour/tourSteps';
import { useTourStore } from '../tour/tourStore';
import {
  Button,
  FluentIcon,
  Menu,
  MenuTrigger,
  Tooltip,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { useModalStackStore } from '../../shared/store/modalStackStore';
import { ErrorBoundary } from '../../shared/components/ErrorBoundary';
import {
  rememberSettingsDialogOpener,
  restoreSettingsDialogOpener,
} from '../../shared/components/settingsDialogFocus';
import { callDesktopOptional } from '../../shared/api/callDesktop';
const SettingsDialog = lazy(() =>
  import('../../shared/components/SettingsDialog').then((m) => ({ default: m.SettingsDialog })),
);
const ShortcutsDialog = lazy(() =>
  import('../../shared/components/ShortcutsDialog').then((m) => ({ default: m.ShortcutsDialog })),
);
const ExportDialog = lazy(() =>
  import('../../shared/components/ExportDialog').then((m) => ({ default: m.ExportDialog })),
);
const IF_BRANCH_PILL_STYLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 'var(--space-2xs)',
  height: '24px',
  maxWidth: '220px',
  padding: '0 var(--space-sm)',
  borderRadius: 'var(--radius-pill)',
  border: '1px solid color-mix(in srgb, var(--accent-2) 45%, transparent)',
  background: 'color-mix(in srgb, var(--accent-2) 14%, transparent)',
  color: 'var(--on-surface)',
  fontSize: 'var(--text-xs)',
  fontWeight: 600,
  cursor: 'pointer',
  flexShrink: 0,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
};
const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'file',
  'image',
  'range',
  'color',
  'hidden',
]);

function isTextInputElement(el: HTMLElement | null): el is HTMLTextAreaElement | HTMLInputElement {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') {
    const ta = el as HTMLTextAreaElement;
    return !ta.disabled && !ta.readOnly;
  }
  if (el.tagName === 'INPUT') {
    const input = el as HTMLInputElement;
    return (
      !input.disabled &&
      !input.readOnly &&
      !NON_TEXT_INPUT_TYPES.has((input.type || 'text').toLowerCase())
    );
  }
  return false;
}

function isContentEditableElement(el: HTMLElement | null): boolean {
  return Boolean(el && (el.isContentEditable || el.closest('[contenteditable="true"]')));
}

function togglePaletteMode(mode: 'commands' | 'files') {
  const s = useAppStore.getState();
  if (s.paletteOpen && s.paletteMode === mode) s.closePalette();
  else s.openPalette(mode);
}

export function TopBar() {
  const isMac = isMacPlatform();
  const settingsFocusTarget = useRestoreFocusTarget();
  const {
    resolvedLocale,
    closeProject,
    currentProject,
    flushDirty,
    requestCloseFile,
    reopenLastClosedFile,
    cycleActiveFile,
    checkForUpdate,
    appVersion,
    toggleProjectTree,
    toggleBottomPanel,
    toggleAgentPanel,
    toggleAgentExpanded,
    toggleNotificationPanel,
    setTheme,
    closeAllFiles,
    splitDirection,
    setSplit,
    refreshWordCount,
    openFile,
    setSaveStatus,
    setLastSavedAt,
    showSettings,
    setShowSettings,
    openSettingsSection,
    showNewDialog,
    setShowNewDialog,
    showExport,
    setShowExport,
    openDiagnosticReport,
    projectWorktreeRevision,
    setProjectTreeOpen,
    setActiveSidebarPanel,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      closeProject: s.closeProject,
      currentProject: s.currentProject,
      flushDirty: s.flushDirty,
      requestCloseFile: s.requestCloseFile,
      reopenLastClosedFile: s.reopenLastClosedFile,
      cycleActiveFile: s.cycleActiveFile,
      checkForUpdate: s.checkForUpdate,
      appVersion: s.appVersion,
      toggleProjectTree: s.toggleProjectTree,
      toggleBottomPanel: s.toggleBottomPanel,
      toggleAgentPanel: s.toggleAgentPanel,
      toggleAgentExpanded: s.toggleAgentExpanded,
      toggleNotificationPanel: s.toggleNotificationPanel,
      setTheme: s.setTheme,
      closeAllFiles: s.closeAllFiles,
      splitDirection: s.splitDirection,
      setSplit: s.setSplit,
      refreshWordCount: s.refreshWordCount,
      openFile: s.openFile,
      setSaveStatus: s.setSaveStatus,
      setLastSavedAt: s.setLastSavedAt,
      showSettings: s.settingsDialogOpen,
      setShowSettings: s.setSettingsDialogOpen,
      openSettingsSection: s.openSettingsSection,
      showNewDialog: s.newProjectDialogOpen,
      setShowNewDialog: s.setNewProjectDialogOpen,
      showExport: s.exportDialogOpen,
      setShowExport: s.setExportDialogOpen,
      openDiagnosticReport: s.openDiagnosticReport,
      projectWorktreeRevision: s.projectWorktreeRevision,
      setProjectTreeOpen: s.setProjectTreeOpen,
      setActiveSidebarPanel: s.setActiveSidebarPanel,
    })),
  );
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);
  const handleOpen = useOpenProject();
  const openModal = useModalStackStore((s) => s.entries.length > 0);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const newDialogMounted = useFirstOpenMount(showNewDialog);
  const shortcutsMounted = useFirstOpenMount(showShortcuts);
  const exportMounted = useFirstOpenMount(showExport);
  const [settingsMounted, setSettingsMounted] = useState(showSettings);
  useEffect(() => {
    if (showSettings) setSettingsMounted(true);
  }, [showSettings]);
  useEffect(() => {
    if (openModal || showExport || showSettings || showNewDialog || showShortcuts) {
      setOpenMenu(null);
    }
  }, [openModal, showExport, showSettings, showNewDialog, showShortcuts]);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const openMenuRef = useRef<string | null>(null);
  openMenuRef.current = openMenu;
  const [activeGitBranch, setActiveGitBranch] = useState<string | null>(null);
  const menuTriggerPrevActiveRef = useRef<HTMLElement | null>(null);
  const menuCapturedOnMouseDownRef = useRef(false);
  const closingViaItemClickRef = useRef(false);
  const menuOpenSeqRef = useRef(0);

  const captureEditableBeforeMenu = useCallback(() => {
    const el = document.activeElement as HTMLElement | null;
    if (isTextInputElement(el) || isContentEditableElement(el)) {
      menuTriggerPrevActiveRef.current = el;
    } else {
      menuTriggerPrevActiveRef.current = null;
    }
  }, []);

  const scheduleMenuPrevActiveClear = useCallback((seq: number) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (menuOpenSeqRef.current === seq) {
          menuTriggerPrevActiveRef.current = null;
          closingViaItemClickRef.current = false;
        }
      });
    });
  }, []);

  const projectPath = currentProject?.path ?? null;

  const refreshActiveBranch = useCallback(async () => {
    if (!projectPath) {
      setActiveGitBranch(null);
      return;
    }
    try {
      const repo = await gitIsRepo(projectPath);
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      if (!repo) {
        setActiveGitBranch(null);
        return;
      }
      const branch = await gitCurrentBranch(projectPath);
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      setActiveGitBranch(branch);
    } catch {
      if (useAppStore.getState().currentProject?.path === projectPath) {
        setActiveGitBranch(null);
      }
    }
  }, [projectPath]);

  useEffect(() => {
    void refreshActiveBranch();
  }, [refreshActiveBranch, projectWorktreeRevision]);

  useEffect(() => {
    const unsubTool = callDesktopOptional('agent', 'onToolEvent', (data) => {
      if (data.type === 'git:changed') void refreshActiveBranch();
    });
    const onBranchChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ projectPath?: string; branch?: string }>).detail;
      if (
        detail?.projectPath &&
        detail.projectPath === projectPath &&
        typeof detail.branch === 'string'
      ) {
        setActiveGitBranch(detail.branch);
      } else {
        void refreshActiveBranch();
      }
    };
    window.addEventListener(GIT_BRANCH_CHANGED_EVENT, onBranchChanged);
    return () => {
      unsubTool?.();
      window.removeEventListener(GIT_BRANCH_CHANGED_EVENT, onBranchChanged);
    };
  }, [projectPath, refreshActiveBranch]);

  const handleOpenIfBranchSwitcher = useCallback(() => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('timeline');
    requestTimelineBranchSwitcherOpen();
  }, [setProjectTreeOpen, setActiveSidebarPanel]);

  const handleSave = useCallback(async () => {
    const projectPath = currentProject?.path;
    if (!projectPath) return;
    setSaveStatus('saving');
    try {
      const result = await flushAllBeforeSaveOrCommit({ restoreFocus: true });
      if (result.failed.length > 0 || result.participantFailures.length > 0 || result.error) {
        throw new Error(result.error ?? 'save failed');
      }
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      const state = useAppStore.getState();
      const currentProjectPath = state.currentProject?.path;
      if (currentProjectPath && state.novelChapters.length > 0) {
        const base = normalizePath(currentProjectPath);
        const updated = state.novelChapters.map((ch) => ({
          ...ch,
          sections: ch.sections.map((sec) => {
            const fullPath = `${base}/${sec.contentFile}`;
            const file = state.openFiles.find((f) => normalizePath(f.path) === fullPath);
            if (!file || file.unloaded) return sec;
            const wc = file.content.replace(/\s/g, '').length;
            return { ...sec, wordCount: wc };
          }),
        }));
        state.setNovelChapters(updated);
      }
      await refreshWordCount();
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      const settled = await flushDirty();
      if (settled.failed.length > 0 || settled.error)
        throw new Error(settled.error ?? 'save failed');
      setLastSavedAt(Date.now());
      setSaveStatus('saved');
      showToast(t('topbar.saved'));
    } catch (err) {
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      setSaveStatus('error');
      console.warn('[topbar] save failed:', err);
      if (err instanceof Error && err.message === 'new edits pending') return;
      showToast(t('topbar.saveFailed'), 'error');
    }
  }, [
    currentProject?.path,
    flushDirty,
    refreshWordCount,
    setSaveStatus,
    setLastSavedAt,
    showToast,
    t,
  ]);

  const handleCloseProject = useCallback(async () => {
    const closingPath = useAppStore.getState().currentProject?.path;
    const result = await closeProject();
    if (result.closed) return;
    if (!result.error && result.failed.length === 0) return;
    if (useAppStore.getState().currentProject?.path !== closingPath) return;
    setSaveStatus('error');
    console.warn('[topbar] close blocked by failed save:', result.error, result.failed);
    showToast(t('topbar.saveFailed'), 'error');
  }, [closeProject, setSaveStatus, showToast, t]);

  const dispatchEditCommand = useCallback((shift: boolean, fromMenu = false) => {
    const action = shift ? 'redo' : 'undo';
    const liveActive = document.activeElement as HTMLElement | null;
    const prevActive = fromMenu ? menuTriggerPrevActiveRef.current : null;
    if (fromMenu) menuTriggerPrevActiveRef.current = null;
    const store = useAppStore.getState();

    const focusedTarget =
      isTextInputElement(liveActive) || isContentEditableElement(liveActive)
        ? liveActive
        : prevActive &&
            prevActive.isConnected &&
            (isTextInputElement(prevActive) || isContentEditableElement(prevActive))
          ? prevActive
          : null;

    if (focusedTarget) {
      if (store.runEditorHistoryCommand(action, focusedTarget)) {
        return;
      }
      focusedTarget.focus();
      if (typeof document.execCommand === 'function') {
        document.execCommand(action);
      }
      return;
    }

    if (store.runEditorHistoryCommand(action, null)) {
      return;
    }

    const fallbackEl = document.querySelector<HTMLElement>(
      '.code-editor-textarea, .tiptap-content .tiptap',
    );
    if (fallbackEl && (isTextInputElement(fallbackEl) || isContentEditableElement(fallbackEl))) {
      fallbackEl.focus();
      if (typeof document.execCommand === 'function') {
        document.execCommand(action);
      }
      return;
    }

    if (shift) {
      store.redoField();
    } else {
      store.undoField();
    }
  }, []);
  const handleUndo = useCallback(() => dispatchEditCommand(false, false), [dispatchEditCommand]);
  const handleRedo = useCallback(() => dispatchEditCommand(true, false), [dispatchEditCommand]);
  const handleMenuUndo = useCallback(() => dispatchEditCommand(false, true), [dispatchEditCommand]);
  const handleMenuRedo = useCallback(() => dispatchEditCommand(true, true), [dispatchEditCommand]);

  const handleImportDocx = useCallback(async () => {
    const projectPath = currentProject?.path;
    if (!projectPath) return;
    try {
      const rel = await importDocx(projectPath);
      if (!rel) return;
      const fullPath = normalizePath(`${projectPath}${rel}`);
      const content = (await readFile(fullPath)) ?? '';
      const name = rel.split(/[\\/]/).pop() ?? rel;
      openFile(fullPath, name, content, { kind: 'text' });
      await refreshWordCount();
    } catch {
      showToast(t('fileEditor.docxConvertFailed'), 'error');
    }
  }, [currentProject, openFile, refreshWordCount, showToast, t]);

  const shortcuts = useMemo(() => {
    const whenProject = (fn: () => void) => () => {
      if (useAppStore.getState().currentProject) fn();
    };
    return {
      s: handleSave,
      'Shift+s': handleSave,
      'Shift+m': toggleNotificationPanel,
      z: handleUndo,
      'Shift+z': handleRedo,
      y: handleRedo,
      n: () => setShowNewDialog(true),
      o: () => handleOpen(),
      w: () => {
        const active = useAppStore.getState().activeFilePath;
        if (active) requestCloseFile(active);
      },
      'Shift+t': () => {
        void reopenLastClosedFile();
      },
      tab: () => cycleActiveFile(1),
      'Shift+tab': () => cycleActiveFile(-1),
      p: whenProject(() => togglePaletteMode('files')),
      'Shift+p': () => togglePaletteMode('commands'),
      k: () => togglePaletteMode('commands'),
      b: whenProject(toggleProjectTree),
      j: whenProject(toggleBottomPanel),
      'Shift+a': whenProject(toggleAgentExpanded),
    };
  }, [
    handleSave,
    toggleNotificationPanel,
    handleUndo,
    handleRedo,
    setShowNewDialog,
    handleOpen,
    requestCloseFile,
    reopenLastClosedFile,
    cycleActiveFile,
    toggleProjectTree,
    toggleBottomPanel,
    toggleAgentExpanded,
  ]);

  useGlobalShortcuts(shortcuts);

  const openSettingsWithFocus = useCallback(
    (section?: 'privacy' | 'about') => {
      rememberSettingsDialogOpener(
        document.querySelector<HTMLElement>('[data-settings-focus-trigger]'),
      );
      if (section) openSettingsSection(section);
      else setShowSettings(true);
    },
    [openSettingsSection, setShowSettings],
  );
  const closeMenu = useCallback(() => {
    closingViaItemClickRef.current = true;
    menuCapturedOnMouseDownRef.current = false;
    setOpenMenu(null);
    scheduleMenuPrevActiveClear(menuOpenSeqRef.current);
  }, [scheduleMenuPrevActiveClear]);
  const hasSavePath = !!currentProject?.path;

  const activeFilePath = useAppStore((s) => s.activeFilePath);
  const mainView = useAppStore((s) => s.mainView);
  const activePage = useAppStore((s) => s.activePage);
  const writingChapterId = useAppStore((s) => s.writingChapterId);
  const hasActiveWritingChapter = useAppStore(
    (s) =>
      s.writingChapterId !== null && s.novelChapters.some((ch) => ch.id === s.writingChapterId),
  );
  const requestFind = useAppStore((s) => s.requestFind);

  const canFindReplace =
    Boolean(activeFilePath) ||
    (mainView === 'page' &&
      activePage === 'writing' &&
      writingChapterId !== null &&
      hasActiveWritingChapter);

  const triggerFindReplace = useCallback(
    (mode: 'find' | 'replace') => {
      const live = useAppStore.getState();
      if (
        !live.activeFilePath &&
        live.mainView === 'page' &&
        live.activePage === 'writing' &&
        live.writingChapterId !== null &&
        live.writingView !== 'manuscript'
      ) {
        live.setWritingView('manuscript');
      }
      requestFind(mode);
    },
    [requestFind],
  );

  const fileItems: MenuItem[] = [
    {
      type: 'action',
      label: t('topbar.newProject'),
      shortcut: formatShortcut({ mod: true, key: 'N' }),
      handler: () => setShowNewDialog(true),
    },
    {
      type: 'action',
      label: t('topbar.openProject'),
      shortcut: formatShortcut({ mod: true, key: 'O' }),
      handler: handleOpen,
    },
    { type: 'action', label: t('topbar.openFolder'), handler: handleOpen },
    {
      type: 'action',
      label: t('topbar.importDocx'),
      handler: () => {
        void handleImportDocx();
      },
      disabled: !hasSavePath,
    },
    {
      type: 'action',
      label: t('topbar.save'),
      shortcut: formatShortcut({ mod: true, key: 'S' }),
      handler: handleSave,
      disabled: !hasSavePath,
    },
    {
      type: 'action',
      label: t('topbar.saveAll'),
      shortcut: formatShortcut({ mod: true, shift: true, key: 'S' }),
      handler: handleSave,
      disabled: !hasSavePath,
    },
    {
      type: 'action',
      label: t('topbar.export'),
      handler: () => setShowExport(true),
      disabled: !hasSavePath,
    },
    { type: 'separator' },
    {
      type: 'action',
      label: t('topbar.closeFile'),
      shortcut: formatShortcut({ mod: true, key: 'W' }),
      handler: () => {
        if (activeFilePath) requestCloseFile(activeFilePath);
      },
      disabled: !activeFilePath,
    },
    {
      type: 'action',
      label: t('topbar.closeAllFiles'),
      handler: closeAllFiles,
      disabled: !activeFilePath,
    },
    ...(currentProject
      ? [
          { type: 'separator' as const },
          {
            type: 'action' as const,
            label: t('topbar.backToProjects'),
            handler: () => {
              void handleCloseProject();
            },
          },
        ]
      : []),
  ];

  const editItems: MenuItem[] = [
    {
      type: 'action',
      label: t('topbar.undo'),
      shortcut: formatShortcut({ mod: true, key: 'Z' }),
      handler: handleMenuUndo,
    },
    {
      type: 'action',
      label: t('topbar.redo'),
      shortcut: formatShortcut({ mod: true, shift: true, key: 'Z' }),
      handler: handleMenuRedo,
    },
    { type: 'separator' },
    {
      type: 'action',
      label: t('topbar.find'),
      shortcut: formatShortcut({ mod: true, key: 'F' }),
      handler: () => triggerFindReplace('find'),
      disabled: !canFindReplace,
    },
    {
      type: 'action',
      label: t('topbar.replace'),
      shortcut: formatReplaceShortcut(),
      handler: () => triggerFindReplace('replace'),
      disabled: !canFindReplace,
    },
  ];

  const disabledNoProject = !currentProject;
  const viewItems: MenuItem[] = [
    {
      type: 'action',
      label: t('topbar.toggleProjectTree'),
      shortcut: formatShortcut({ mod: true, key: 'B' }),
      handler: toggleProjectTree,
      disabled: disabledNoProject,
    },
    {
      type: 'action',
      label: t('topbar.toggleBottomPanel'),
      shortcut: formatShortcut({ mod: true, key: 'J' }),
      handler: toggleBottomPanel,
      disabled: disabledNoProject,
    },
    {
      type: 'action',
      label: t('topbar.toggleAgentPanel'),
      handler: toggleAgentPanel,
      disabled: disabledNoProject,
    },
    {
      type: 'action',
      label: t('workspace.toggleWorkbench'),
      shortcut: formatShortcut({ mod: true, shift: true, key: 'A' }),
      handler: toggleAgentExpanded,
      disabled: disabledNoProject,
    },
    {
      type: 'action',
      label: t('topbar.toggleNotifications'),
      shortcut: formatShortcut({ mod: true, shift: true, key: 'M' }),
      handler: toggleNotificationPanel,
    },
    { type: 'separator' },
    ...(activeFilePath
      ? [
          {
            type: 'action' as const,
            label: t('topbar.splitOutline'),
            handler: () => setSplit(splitDirection === 'outline' ? 'none' : 'outline'),
          },
          {
            type: 'action' as const,
            label: t('topbar.splitRight'),
            handler: () =>
              setSplit(
                splitDirection !== 'none' && splitDirection !== 'outline' ? 'none' : 'horizontal',
                activeFilePath,
              ),
          },
          {
            type: 'action' as const,
            label: t('topbar.splitDown'),
            handler: () =>
              setSplit(
                splitDirection !== 'none' && splitDirection !== 'outline' ? 'none' : 'vertical',
                activeFilePath,
              ),
          },
          { type: 'separator' as const },
        ]
      : []),
    { type: 'action', label: t('topbar.themeLight'), handler: () => setTheme('light') },
    { type: 'action', label: t('topbar.themeDark'), handler: () => setTheme('dark') },
    { type: 'action', label: t('topbar.themeSystem'), handler: () => setTheme('system') },
    { type: 'separator' },
    { type: 'action', label: t('topbar.settings'), handler: () => openSettingsWithFocus() },
  ];

  const tourCopy = getTourCopy(resolvedLocale);
  const resolveGuideLabel = (key: string, fallback: string): string => {
    const raw = t(key);
    if (!raw || raw === key || raw.includes(key)) return fallback;
    return raw;
  };

  const helpItems: MenuItem[] = [
    {
      type: 'action',
      label: resolveGuideLabel('guide.v3.helpMenuOnboarding', tourCopy.topBarHelpOnboarding),
      handler: () => useAppStore.getState().reopenFullOnboarding(),
    },
    {
      type: 'action',
      label: resolveGuideLabel('guide.v3.helpMenuWhatsNew', tourCopy.topBarHelpWhatsNew),
      handler: () => useAppStore.getState().openWhatsNewGuide(),
    },
    {
      type: 'action',
      label: resolveGuideLabel('guide.v3.helpMenuShowcase', tourCopy.topBarHelpShowcase),
      handler: () => {
        void useTourStore.getState().openShowcaseAndStartTour();
      },
    },
    { type: 'separator' },
    {
      type: 'action',
      label: t('topbar.checkForUpdate'),
      handler: () => {
        void checkForUpdate();
      },
    },
    { type: 'separator' },
    { type: 'action', label: t('topbar.reportIssue'), handler: () => openDiagnosticReport() },
    {
      type: 'action',
      label: t('topbar.privacySettings'),
      handler: () => openSettingsWithFocus('privacy'),
    },
    { type: 'separator' },
    {
      type: 'action',
      label: t('topbar.about'),
      handler: () => openSettingsWithFocus('about'),
    },
    { type: 'action', label: t('topbar.shortcuts'), handler: () => setShowShortcuts(true) },
  ];

  const menus = [
    { key: 'file', label: t('topbar.menuFile'), items: fileItems },
    { key: 'edit', label: t('topbar.menuEdit'), items: editItems },
    { key: 'view', label: t('topbar.menuView'), items: viewItems },
    { key: 'help', label: t('topbar.menuHelp'), items: helpItems },
  ];

  const menuKeys = menus.map((m) => m.key);
  const switchMenu = useCallback(
    (dir: -1 | 1) => {
      setOpenMenu((cur) => {
        if (!cur) return null;
        const idx = menuKeys.indexOf(cur);
        return menuKeys[(idx + dir + menuKeys.length) % menuKeys.length];
      });
    },
    [menuKeys],
  );

  const handleTopBarDoubleClick = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    if (!detectIsLinux()) return;
    if (e.button !== 0) return;
    const rawTarget = e.target;
    const targetEl =
      rawTarget instanceof Element
        ? rawTarget
        : ((rawTarget as Node | null)?.parentElement ?? null);
    if (
      targetEl?.closest(
        'button, a, input, select, [role="button"], [role="menuitem"], .topbar-menu, .topbar-utility-actions, .window-controls',
      )
    ) {
      return;
    }
    callDesktopOptional('system', 'maximize');
  }, []);

  return (
    <>
      <header className="workspace-topbar" onDoubleClick={handleTopBarDoubleClick}>
        {isMac && <div className="topbar-traffic-light-spacer" aria-hidden="true" />}

        <div className="workspace-brand">
          <img src={logoUrl} alt="" className="workspace-brand-logo" />
          {t('welcome.brand')}
          {appVersion && (
            <span className="workspace-brand-version">
              {t('workspace.brandVersion', { version: appVersion })}
            </span>
          )}
        </div>

        <nav className="topbar-menu" aria-label={t('topbar.mainMenu')}>
          {menus.map((menu) => (
            <Menu
              key={menu.key}
              open={openMenu === menu.key}
              onOpenChange={(_, data) => {
                if (data.open) {
                  closingViaItemClickRef.current = false;
                  if (!openMenu) {
                    if (menuCapturedOnMouseDownRef.current) {
                      menuCapturedOnMouseDownRef.current = false;
                    } else {
                      menuOpenSeqRef.current += 1;
                      captureEditableBeforeMenu();
                    }
                  }
                } else {
                  menuCapturedOnMouseDownRef.current = false;
                  if (!closingViaItemClickRef.current) {
                    menuTriggerPrevActiveRef.current = null;
                  }
                }
                setOpenMenu(data.open ? menu.key : null);
              }}
            >
              <MenuTrigger disableButtonEnhancement>
                <Button
                  {...(menu.key === 'view' ? settingsFocusTarget : {})}
                  data-settings-focus-trigger={menu.key === 'view' ? '' : undefined}
                  appearance="subtle"
                  className={`topbar-menu-trigger${openMenu === menu.key ? ' is-open' : ''}`}
                  onMouseDown={() => {
                    if (!openMenu) {
                      const seq = ++menuOpenSeqRef.current;
                      captureEditableBeforeMenu();
                      menuCapturedOnMouseDownRef.current = true;
                      window.addEventListener(
                        'mouseup',
                        () => {
                          setTimeout(() => {
                            if (menuOpenSeqRef.current === seq) {
                              menuCapturedOnMouseDownRef.current = false;
                              if (!openMenuRef.current) menuTriggerPrevActiveRef.current = null;
                            }
                          }, 0);
                        },
                        { once: true },
                      );
                    }
                  }}
                  onMouseEnter={() => {
                    if (openMenu && !openModal) setOpenMenu(menu.key);
                  }}
                >
                  {menu.label}
                </Button>
              </MenuTrigger>
              <MenuDropdown
                items={menu.items}
                onClose={closeMenu}
                onPrevMenu={() => switchMenu(-1)}
                onNextMenu={() => switchMenu(1)}
              />
            </Menu>
          ))}
        </nav>

        {projectPath && isNonDefaultProjectBranch(activeGitBranch) && activeGitBranch && (
          <Tooltip label={t('topbar.ifBranchBadgeHint', { branch: activeGitBranch })}>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              style={IF_BRANCH_PILL_STYLE}
              aria-label={t('topbar.ifBranchBadgeAria', { branch: activeGitBranch })}
              onClick={handleOpenIfBranchSwitcher}
              data-testid="topbar-if-branch-badge"
            >
              <FluentIcon name="branch" />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {t('topbar.ifBranchBadge', { branch: activeGitBranch })}
              </span>
            </Button>
          </Tooltip>
        )}

        <div className="topbar-utility-actions">
          {!currentProject && (
            <Button
              appearance="subtle"
              className="topbar-settings-btn"
              icon={<FluentIcon name="settings" />}
              aria-label={t('nav.settings')}
              title={t('nav.settings')}
              data-testid="topbar-welcome-settings-btn"
              onClick={(e) => {
                rememberSettingsDialogOpener(e.currentTarget);
                setShowSettings(true);
              }}
            />
          )}
          <NotificationCenter />
        </div>
        <WindowControls />
      </header>

      {newDialogMounted && (
        <ErrorBoundary surfaceName="new-project-dialog">
          <Suspense fallback={null}>
            <NewProjectDialog open={showNewDialog} onClose={() => setShowNewDialog(false)} />
          </Suspense>
        </ErrorBoundary>
      )}
      {settingsMounted && (
        <ErrorBoundary surfaceName="settings-dialog">
          <Suspense fallback={null}>
            <SettingsDialog
              open={showSettings}
              onClose={() => {
                const returningToGuide = useAppStore.getState().guideOpen;
                setShowSettings(false);
                if (returningToGuide) rememberSettingsDialogOpener(null);
                else restoreSettingsDialogOpener();
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}
      {shortcutsMounted && (
        <ErrorBoundary surfaceName="shortcuts-dialog">
          <Suspense fallback={null}>
            <ShortcutsDialog open={showShortcuts} onClose={() => setShowShortcuts(false)} />
          </Suspense>
        </ErrorBoundary>
      )}
      {exportMounted && (
        <ErrorBoundary surfaceName="export-dialog">
          <Suspense fallback={null}>
            <ExportDialog open={showExport} onClose={() => setShowExport(false)} />
          </Suspense>
        </ErrorBoundary>
      )}
      <ErrorBoundary surfaceName="update-dialog">
        <UpdateAvailableDialog />
      </ErrorBoundary>
    </>
  );
}
