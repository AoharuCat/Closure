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
import { useReducedMotion } from '../../shared/components/motion/reducedMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import './CommandPalette.css';

/**
 * 结果列表错峰入场（W7b，design §5「列表错峰」：步长 35ms、封顶 280ms）：只给前 8 项排
 * 延迟，第 9 项起与第 8 项同拍。条目 key 稳定（命令 id / 文件路径），过滤时留下的条目
 * 不重播，只有新出现的条目入场。动画本体在 components.css Command Palette 段
 * （closure-cmd-palette-item，减少动态下即时）。
 */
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
  const reduced = useReducedMotion();
  useModalStackRegistration('command-palette', open, 'palette', close);
  const handleOpenProject = useOpenProject();
  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [files, setFiles] = useState<PaletteFile[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  // CR-2（09-27 F2 审查）：两类失败面分轨——listError 只描述列表加载失败（遮蔽列表），
  // openError 描述打开单个文件失败（列表仍可用）。此前共用一个 fileError，文件模式
  // 的失败残留会在切回命令模式时遮蔽整个命令列表（early-return 漏清理）。
  const [listError, setListError] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const preservedQueryRef = useRef<string | null>(null);
  const fileRequest = useRef(0);
  const guideAfterExit = useRef(false);
  const [guideReady, setGuideReady] = useState(false);

  const commands = useMemo(() => {
    if (!open || mode !== 'commands') return [];
    const state = useAppStore.getState();
    return buildCommandRegistry({
      t,
      openSettings: () => {
        // 10-02 设置焦点缺陷（路径 C）：设置已开时不再无条件聚焦顶栏视图钮——
        // setSettingsDialogOpen(true) 对已开态无状态变化、不重挂，Fluent autoFocus
        // 不会把焦点收回，焦点会滞留在设置模态外，触发 tabster 抢焦（诊断见
        // research/settings-input-focus-diagnostic.md）。已开态连 opener 也不覆
        // 写（保持真正开设置那个入口的关闭还原契约）；焦点由面板关闭恢复链
        // （restorePaletteSettingsFocus）还给设置表面。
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
        const guard = state.guardStaleChapterLeave;
        if (typeof guard === 'function') {
          guard(() => state.setActivePage(page), { targetPage: page });
        } else {
          state.setActivePage(page);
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
  }, [open, mode, t, handleOpenProject]);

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
      // CR-2：early-return 必须清残留错误，否则文件模式的 listError/openError
      // 会遮蔽命令模式的列表（渲染按错误优先短路）。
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
  const finishPaletteExit = useCallback(() => {
    if (!guideAfterExit.current) return;
    guideAfterExit.current = false;
    setGuideReady(true);
  }, []);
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
          // CR-13（09-27 F2 审查）：readPaletteFile 以 null 表「文件读不出/已失效」，
          // 此前静默 no-op。按总方案 §9 失败契约给出内联可感知反馈——选内联而非
          // toast：错误留在失败现场（面板仍开着），且无需引入第二条反馈通道。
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

  const prevOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (wasOpen && !open && reduced) {
      finishPaletteExit();
    }
  }, [finishPaletteExit, open, reduced]);

  // M-P1-23: Ensure the search <input> always receives initial focus when
  // CommandPalette opens or switches modes, overriding Tabster's default of
  // focusing the first focusable header control.
  useEffect(() => {
    if (!open) return;
    const focusInput = () => {
      const el = inputRef.current;
      if (el && document.activeElement !== el) {
        el.focus();
      }
    };
    focusInput();
    const raf = requestAnimationFrame(focusInput);
    const timer = window.setTimeout(focusInput, 40);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [open, mode]);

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
      surfaceMotion={
        reduced
          ? null
          : {
              onMotionFinish: (_, data) => {
                if (data.direction === 'exit') finishPaletteExit();
              },
            }
      }
      onOpenChange={(_, data) => {
        if (!data.open) close();
      }}
    >
      {/* W7b（R1.4 / R5.7）：命令面板是轻量浮层而非内容对话框——表面用共享亚克力
          （closure-acrylic，透明效果关时自动退不透明）+ 大圆角，遮罩压暗底层含沙盒横幅
          （cmd-palette-backdrop + layer="palette"）；结果项错峰入场见 staggerStyle。 */}
      <DialogSurface
        layer="palette"
        className="cmd-palette closure-acrylic"
        backdrop={{ className: 'cmd-palette-backdrop' }}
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
                <div className="cmd-palette-empty" role="alert">
                  {listError}
                </div>
              )}
              {!loadingFiles && !listError && openError && (
                <div className="cmd-palette-empty" role="alert">
                  {openError}
                </div>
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
