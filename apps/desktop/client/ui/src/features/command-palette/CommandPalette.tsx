import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { useOpenProject } from '../../shared/hooks/useOpenProject';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Input,
  Spinner,
  ToggleButton,
} from '../../shared/components/fluent';
import {
  buildCommandRegistry,
  fuzzyMatch,
  type CommandCategory,
  type CommandEntry,
} from './commandRegistry';
import {
  filterPaletteFiles,
  listPaletteFiles,
  readPaletteFile,
  type PaletteFile,
} from './filePalette';
import { rememberSettingsDialogOpener } from '../../shared/components/settingsDialogFocus';
import { requestEnhancedGenerationFocus } from '../model-settings/rolesModel';
import { flushAllBeforeSaveOrCommit } from '../../shared/hooks/useCloseGuard';
import { useToastStore } from '../../shared/store/toastStore';
import { gitCreateNode } from '../../shared/api/git';
import { useCommandPaletteLifecycle } from './useCommandPaletteLifecycle';
import './CommandPalette.css';
import { FieldError } from '../../shared/components/feedback';

const STAGGER_CAP_INDEX = 8;
function staggerStyle(index: number): CSSProperties {
  return { '--cmd-palette-i': Math.min(index, STAGGER_CAP_INDEX) } as CSSProperties;
}

export function CommandPalette() {
  const { open, mode, openPalette, close, locale, projectPath } = useAppStore(
    useShallow((s) => ({
      open: s.paletteOpen,
      mode: s.paletteMode,
      openPalette: s.openPalette,
      close: s.closePalette,
      locale: s.resolvedLocale,
      projectPath: s.currentProject?.path,
    })),
  );
  const { t } = useI18n(locale);
  const handleOpenProject = useOpenProject();
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [files, setFiles] = useState<PaletteFile[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const preservedQueryRef = useRef<string | null>(null);
  const fileRequest = useRef(0);
  const guideAfterExit = useRef(false);
  const [guideReady, setGuideReady] = useState(false);
  const finishPaletteExit = useCallback(() => {
    if (!guideAfterExit.current) return;
    guideAfterExit.current = false;
    setGuideReady(true);
  }, []);
  const { surfaceMotion, backdropMotion } = useCommandPaletteLifecycle({
    open,
    mode,
    onClose: close,
    inputRef,
    skipFocusRestoreRef: guideAfterExit,
    onExitComplete: finishPaletteExit,
  });

  const commands = useMemo(() => {
    if (!open || mode !== 'commands') return [];
    const state = useAppStore.getState();
    return buildCommandRegistry({
      hasProject: Boolean(state.currentProject),
      t,
      openSettings: () => {
        // Avoid refocusing the topbar trigger when settings are already open,
        // which would steal focus outside the active dialog.
        const live = useAppStore.getState();
        if (!live.settingsDialogOpen) {
          const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
          rememberSettingsDialogOpener(trigger);
          trigger?.focus();
        }
        live.setSettingsDialogOpen(true);
      },
      openAbout: () => {
        const live = useAppStore.getState();
        if (!live.settingsDialogOpen) {
          const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
          rememberSettingsDialogOpener(trigger);
          trigger?.focus();
        }
        live.openSettingsSection('about');
      },
      openGuide: () => {
        guideAfterExit.current = true;
      },
      checkForUpdate: () => {
        void state.checkForUpdate();
      },
      toggleProjectTree: () => state.toggleProjectTree(),
      toggleBottomPanel: () => state.toggleBottomPanel(),
      newProject: () => state.setNewProjectDialogOpen(true),
      openProject: () => {
        void handleOpenProject();
      },
      saveFile: () => {
        void (async () => {
          const live = useAppStore.getState();
          const curPath = live.currentProject?.path;
          if (!curPath) {
            if (live.activeFilePath) await live.saveFile(live.activeFilePath);
            return;
          }
          live.setSaveStatus('saving');
          try {
            const flushed = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
            if (
              flushed.failed.length > 0 ||
              flushed.participantFailures.length > 0 ||
              flushed.error
            ) {
              throw new Error(flushed.error ?? 'save failed');
            }
            if (useAppStore.getState().currentProject?.path !== curPath) return;
            await useAppStore.getState().refreshWordCount();
            if (useAppStore.getState().currentProject?.path !== curPath) return;
            const settled = await useAppStore.getState().flushDirty();
            if (settled.failed.length > 0 || settled.error) {
              throw new Error(settled.error ?? 'save failed');
            }
            const after = useAppStore.getState();
            after.setLastSavedAt(Date.now());
            after.setSaveStatus('saved');
            useToastStore.getState().showToast(t('topbar.saved'));
          } catch (err) {
            if (useAppStore.getState().currentProject?.path !== curPath) return;
            useAppStore.getState().setSaveStatus('error');
            if (err instanceof Error && err.message === 'new edits pending') return;
            useToastStore.getState().showToast(t('topbar.saveFailed'), 'error');
          }
        })();
      },
      closeFile: () => {
        if (state.activeFilePath) state.requestCloseFile(state.activeFilePath);
      },
      reopenClosed: () => {
        void state.reopenLastClosedFile();
      },
      exportProject: state.currentProject?.path
        ? () => {
            useAppStore.getState().setExportDialogOpen(true);
          }
        : undefined,
      saveVersion: state.currentProject?.path
        ? () => {
            const dir = state.currentProject!.path;
            const now = new Date();
            void (async () => {
              const flushed = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
              if (
                flushed.failed.length > 0 ||
                flushed.participantFailures.length > 0 ||
                flushed.error
              ) {
                useToastStore.getState().showToast(t('topbar.saveFailed'), 'error');
                return;
              }
              if (useAppStore.getState().currentProject?.path !== dir) return;
              await gitCreateNode(
                dir,
                `snapshot: ${now.toLocaleDateString()} ${now.toLocaleTimeString()}`,
              );
            })();
          }
        : undefined,
      navigate: (page) => {
        const live = useAppStore.getState();
        if (page === 'projects') {
          live.setHomeSection('projects');
          return;
        }
        const isGlobal = page === 'materials' || page === 'decon' || page === 'craft';
        const go = () =>
          isGlobal ? live.navigateToGlobalOrWorkspacePage(page) : live.setActivePage(page);
        const guard = live.guardStaleChapterLeave;
        if ((!isGlobal || live.currentProject) && typeof guard === 'function') {
          guard(go, { targetPage: page });
        } else {
          go();
        }
      },
      showSidebar: (panel) => state.setActiveSidebarPanel(panel),
      showWorkbench: () => state.setAgentPanelOpen(true),
    }).concat([
      {
        id: 'enhancedGenerationSettings',
        label: t('modelRoles.cmdOpenEnhancedSettings'),
        category: 'system',
        aliases: [
          '增强生成',
          'TVD',
          '内容分级',
          '无审查',
          '决策模型',
          '裁判',
          '分类器',
          'R18',
          'enhanced generation',
          'tvd',
          'content rating',
          'uncensored',
          'decision model',
          'evaluator',
          'classifier',
        ],
        handler: () => {
          const live = useAppStore.getState();
          if (!live.settingsDialogOpen) {
            const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
            rememberSettingsDialogOpener(trigger);
            trigger?.focus();
          }
          requestEnhancedGenerationFocus();
          live.openSettingsSection('agent');
        },
      },
      {
        id: 'decisionModelsSettings',
        label: t('modelRoles.cmdOpenDecisionModels'),
        category: 'system',
        aliases: [
          '决策模型',
          '无审查',
          'OpenRouter',
          'H2O',
          '裁判',
          '增强生成',
          'decision model',
          'uncensored',
          'openrouter',
          'h2o',
          'evaluator',
          'enhanced generation',
        ],
        handler: () => {
          const live = useAppStore.getState();
          if (!live.settingsDialogOpen) {
            const trigger = document.querySelector<HTMLElement>('[data-settings-focus-trigger]');
            rememberSettingsDialogOpener(trigger);
            trigger?.focus();
          }
          live.openSettingsSection('model');
        },
      },
    ]);
  }, [open, mode, projectPath, t, handleOpenProject]);

  const filteredCommands = useMemo(() => {
    const normalizedQuery = query.startsWith('>') ? query.slice(1).trimStart() : query;
    if (!normalizedQuery) return commands;
    return commands
      .map((cmd) => ({
        cmd,
        score: [cmd.label, ...(cmd.aliases ?? [])]
          .map((text) => fuzzyMatch(normalizedQuery, text))
          .filter((score) => score >= 0)
          .reduce((best, score) => Math.min(best, score), Infinity),
      }))
      .filter(({ score }) => Number.isFinite(score))
      .sort((a, b) => a.score - b.score)
      .map(({ cmd }) => cmd);
  }, [commands, query]);
  const filteredFiles = useMemo(() => filterPaletteFiles(files, query), [files, query]);
  const entries = mode === 'files' ? filteredFiles : filteredCommands;

  useEffect(() => {
    if (!open) return;
    guideAfterExit.current = false;
    if (preservedQueryRef.current !== null) {
      setQuery(preservedQueryRef.current);
      preservedQueryRef.current = null;
    } else {
      setQuery('');
    }
    setSelectedIdx(0);
  }, [open, mode]);

  useEffect(() => {
    const request = ++fileRequest.current;
    if (!open || mode !== 'files' || !projectPath) {
      setFiles([]);
      setLoadingFiles(false);
      setListError(null);
      setOpenError(null);
      return;
    }
    setLoadingFiles(true);
    setListError(null);
    setOpenError(null);
    void listPaletteFiles(projectPath)
      .then((next) => {
        if (
          fileRequest.current === request &&
          useAppStore.getState().currentProject?.path === projectPath
        )
          setFiles(next);
      })
      .catch((cause) => {
        if (fileRequest.current === request)
          setListError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (fileRequest.current === request) setLoadingFiles(false);
      });
    return () => {
      fileRequest.current += 1;
    };
  }, [open, mode, projectPath]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, mode, entries.length]);

  const executeCommand = useCallback(
    (cmd: CommandEntry) => {
      close();
      cmd.handler();
    },
    [close],
  );
  useEffect(() => {
    if (!guideReady) return;
    setGuideReady(false);
    // Fluent unmounts the exiting surface in the motion-finish commit. Transfer
    // focus only afterwards, when that modal can no longer hide the new Guide.
    if (!useAppStore.getState().paletteOpen) useAppStore.getState().openGuide();
  }, [guideReady]);
  const executeFile = useCallback(
    async (file: PaletteFile) => {
      if (!projectPath) return;
      const request = fileRequest.current;
      setOpenError(null);
      try {
        const loaded = await readPaletteFile(projectPath, file);
        if (!loaded) {
          if (
            fileRequest.current === request &&
            useAppStore.getState().currentProject?.path === projectPath
          ) {
            setOpenError(t('commandPalette.openFailed'));
          }
          return;
        }
        if (
          fileRequest.current !== request ||
          useAppStore.getState().currentProject?.path !== projectPath
        )
          return;
        close();
        const proceed = () => {
          useAppStore
            .getState()
            .openFile(
              loaded.path,
              file.name,
              loaded.content,
              loaded.kind === 'image' ? { kind: 'image', dataUrl: loaded.dataUrl } : undefined,
            );
        };
        const guard = useAppStore.getState().guardStaleChapterLeave;
        if (typeof guard === 'function') {
          guard(proceed, { targetMainView: 'files' });
        } else {
          proceed();
        }
      } catch (cause) {
        if (fileRequest.current === request)
          setOpenError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [close, projectPath, t],
  );

  const handleKey = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, Math.max(0, entries.length - 1)));
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, 0));
    }
    if (
      event.key === 'Enter' &&
      !event.nativeEvent.isComposing &&
      !('keyCode' in event.nativeEvent && event.nativeEvent.keyCode === 229)
    ) {
      event.preventDefault();
      const selected = entries[selectedIdx];
      if (selected) {
        if (mode === 'files') void executeFile(selected as PaletteFile);
        else executeCommand(selected as CommandEntry);
      }
    }
  };

  // CR-18：roving focus 语义——焦点保持在输入框（combobox 模式），aria-activedescendant
  // 指向当前活跃项，读屏器随方向键播报选项；选项本身设 tabIndex={-1} 避免 Tab 陷入列表。
  const activeOptionId = entries.length ? `cmd-palette-option-${selectedIdx}` : undefined;

  const switchPaletteMode = useCallback(
    (nextMode: 'commands' | 'files') => {
      if (nextMode === 'files' && !projectPath) return;
      if (mode !== nextMode) {
        openPalette(nextMode);
      }
      inputRef.current?.focus();
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    },
    [mode, openPalette, projectPath],
  );

  const handleQueryChange = useCallback(
    (rawVal: string) => {
      if (mode === 'files' && rawVal.startsWith('>')) {
        preservedQueryRef.current = rawVal.slice(1).trimStart();
        openPalette('commands');
        requestAnimationFrame(() => {
          inputRef.current?.focus();
        });
        return;
      }
      setQuery(rawVal);
    },
    [mode, openPalette],
  );

  const modeSwitch = (
    <div
      className="cmd-palette-mode-switch"
      role="group"
      aria-label={t('commandPalette.modeSwitchLabel')}
    >
      <ToggleButton
        size="small"
        appearance="subtle"
        tabIndex={-1}
        checked={mode === 'commands'}
        className={`cmd-palette-mode-btn${mode === 'commands' ? ' is-active' : ''}`}
        data-testid="cmd-palette-mode-commands"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => switchPaletteMode('commands')}
      >
        {t('commandPalette.commandMode')}
      </ToggleButton>
      <ToggleButton
        size="small"
        appearance="subtle"
        tabIndex={-1}
        checked={mode === 'files'}
        disabled={!projectPath}
        className={`cmd-palette-mode-btn${mode === 'files' ? ' is-active' : ''}`}
        data-testid="cmd-palette-mode-files"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => switchPaletteMode('files')}
      >
        {t('commandPalette.fileMode')}
      </ToggleButton>
    </div>
  );

  const showCategories =
    mode === 'commands' && !(query.startsWith('>') ? query.slice(1).trim() : query.trim());
  const categoryLabels: Record<CommandCategory, string> = {
    creative: t('commandPalette.categories.creative'),
    navigate: t('commandPalette.categories.navigate'),
    workspace: t('commandPalette.categories.workspace'),
    system: t('commandPalette.categories.system'),
  };

  return (
    <Dialog
      open={open}
      surfaceMotion={surfaceMotion}
      onOpenChange={(_, data) => {
        if (!data.open) close();
      }}
    >
      <DialogSurface
        layer="palette"
        className="cmd-palette closure-acrylic"
        backdrop={{ className: 'cmd-palette-backdrop' }}
        backdropMotion={backdropMotion}
      >
        <DialogBody>
          <DialogTitle action={modeSwitch}>
            {mode === 'files' ? t('commandPalette.fileMode') : t('commandPalette.commandMode')}
          </DialogTitle>
          <DialogContent>
            <Input
              ref={inputRef}
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls="cmd-palette-listbox"
              aria-activedescendant={activeOptionId}
              className="cmd-palette-fluent-input"
              placeholder={
                mode === 'files'
                  ? t('commandPalette.filePlaceholder')
                  : t('commandPalette.commandPlaceholder')
              }
              aria-label={
                mode === 'files'
                  ? t('commandPalette.filePlaceholder')
                  : t('commandPalette.commandPlaceholder')
              }
              value={query}
              onChange={(_, data) => handleQueryChange(data.value)}
              onKeyDown={handleKey}
              contentBefore={<FluentIcon name={mode === 'files' ? 'document' : 'search'} />}
            />
            <div
              className="cmd-palette-list"
              role="listbox"
              id="cmd-palette-listbox"
              aria-label={t('commandPalette.title')}
            >
              {loadingFiles && (
                <div className="cmd-palette-empty">
                  <Spinner size="tiny" label={t('commandPalette.loadingFiles')} />
                </div>
              )}
              {listError && (
                <FieldError className="cmd-palette-empty" role="alert">
                  {listError}
                </FieldError>
              )}
              {!loadingFiles && !listError && openError && (
                <FieldError className="cmd-palette-empty" role="alert">
                  {openError}
                </FieldError>
              )}
              {!loadingFiles &&
                !listError &&
                entries.map((entry, index) => {
                  if (mode === 'files') {
                    const fileEntry = entry as PaletteFile;
                    return (
                      <button
                        type="button"
                        role="option"
                        tabIndex={-1}
                        id={`cmd-palette-option-${index}`}
                        aria-selected={index === selectedIdx}
                        key={fileEntry.path}
                        className={`cmd-palette-item closure-cmd-palette-item${index === selectedIdx ? ' is-selected' : ''}`}
                        style={staggerStyle(index)}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelectedIdx(index)}
                        onClick={() => void executeFile(fileEntry)}
                      >
                        {/* CR-9：图标白名单（shared/components/fluent/icons.tsx）无 image/媒体
                           图形；文件条目统一 document，不再误用 openFolder 的文件夹语义。 */}
                        <FluentIcon name="document" />
                        <span className="cmd-palette-item-label">{fileEntry.path}</span>
                      </button>
                    );
                  }
                  const cmdEntry = entry as CommandEntry;
                  const prevCategory =
                    index > 0 ? (entries[index - 1] as CommandEntry).category : undefined;
                  const showCategoryHeader =
                    showCategories && cmdEntry.category && cmdEntry.category !== prevCategory;
                  return (
                    <Fragment key={cmdEntry.id}>
                      {showCategoryHeader && (
                        <div
                          className="cmd-palette-category"
                          role="presentation"
                          aria-hidden="true"
                        >
                          {categoryLabels[cmdEntry.category!]}
                        </div>
                      )}
                      <button
                        type="button"
                        role="option"
                        tabIndex={-1}
                        id={`cmd-palette-option-${index}`}
                        aria-selected={index === selectedIdx}
                        className={`cmd-palette-item closure-cmd-palette-item${index === selectedIdx ? ' is-selected' : ''}`}
                        style={staggerStyle(index)}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelectedIdx(index)}
                        onClick={() => executeCommand(cmdEntry)}
                      >
                        <span className="cmd-palette-item-label">{cmdEntry.label}</span>
                        {cmdEntry.shortcut && (
                          <span className="cmd-palette-item-shortcut">{cmdEntry.shortcut}</span>
                        )}
                      </button>
                    </Fragment>
                  );
                })}
              {!loadingFiles && !listError && entries.length === 0 && (
                <div className="cmd-palette-empty">
                  {t(mode === 'files' ? 'commandPalette.noFiles' : 'commandPalette.noResults')}
                </div>
              )}
            </div>
          </DialogContent>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
