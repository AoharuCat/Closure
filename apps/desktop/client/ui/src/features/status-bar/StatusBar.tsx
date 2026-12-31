import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { AUTOSAVE_RETRY_EVENT } from '../../shared/hooks/useAutoSave';
import { gitCreateNode } from '../../shared/api/git';
import { Button, FluentIcon, Input } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import {
  navigateToEnhancedGoalWorkspace,
  requestOpenWorkbenchTaskCapsule,
  selectStatusBarEnhancedSummary,
  useDismissedEnhancedGoalIds,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntimeStore } from '../../shared/store/enhancedGenerationRuntimeStore';
import {
  getSourceUpdatesMode,
  subscribeDomainActiveRuns,
} from '../../shared/store/domainActiveRunRegistry';
import { openSourceUpdatesLazy } from '../../shared/store/openSourceUpdatesLazy';
import { useToastStore } from '../../shared/store/toastStore';
import { formatShortcut, formatShortcutTokens } from '../../shared/platform/macosShortcuts';
import type { ProjectHydrationProgressEvent } from '../../shared/store/chapterDiskDerivation';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { countAwaitingAuthorSessions } from '../agent-panel/authorGateState';
import { flushAllBeforeSaveOrCommit } from '../../shared/hooks/useCloseGuard';
import { subscribeDocumentVisibility } from '../../shared/hooks/createProjectResource';

const CloudSyncStatusBadge = lazy(() =>
  import('../cloud-sync/CloudSyncStatusBadge').then((m) => ({ default: m.CloudSyncStatusBadge })),
);

// 命令面板入口提示（2026-10-01 用户反馈：快捷键不可发现）——状态栏右端常驻一枚按键提示，点它也能打开。
const PALETTE_SHORTCUT_SPEC = { mod: true, shift: true, key: 'P' } as const;

function formatSavedAt(timestamp: number, locale: string): string {
  return new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function formatHydrationLabel(
  progress: ProjectHydrationProgressEvent,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const hasCounts =
    typeof progress.current === 'number' &&
    typeof progress.total === 'number' &&
    progress.total > 0;
  const counts = hasCounts ? { current: progress.current!, total: progress.total! } : undefined;
  const map: Record<string, [string, string?]> = {
    shell: ['statusBar.hydrationShell'],
    chapters: ['statusBar.hydrationChapters', 'statusBar.hydrationChaptersCount'],
    sources: ['statusBar.hydrationSources', 'statusBar.hydrationSourcesCount'],
    indexing: ['statusBar.hydrationIndexing', 'statusBar.hydrationIndexingCount'],
  };
  const entry = map[progress.phase];
  if (!entry) return '';
  return counts && entry[1] ? t(entry[1], counts) : t(entry[0]);
}

export const StatusBar = memo(function StatusBar() {
  const {
    activeSessionRunning,
    agentError,
    agentAwaitingCount,
    hasActiveFile,
    resolvedLocale,
    activePage,
    mainView,
    saveStatus,
    lastSavedAt,
    projectPath,
    isSandboxShowcase,
    hydrationProgress,
    gitRepoStatus,
    scheduleGitStatusRefresh,
    setGitDirtyCount,
  } = useAppStore(
    useShallow((s) => ({
      activeSessionRunning:
        s.activeSessionRunning ||
        Boolean(
          s.agentSessionId &&
            (s.agentRunStates?.[s.agentSessionId]?.phase === 'running' ||
              s.chainRunBySession?.[s.agentSessionId]?.status === 'running'),
        ),
      agentError: s.agentError,
      agentAwaitingCount: countAwaitingAuthorSessions(s),
      hasActiveFile:
        s.activeFilePath !== null && s.openFiles.some((f) => f.path === s.activeFilePath),
      resolvedLocale: s.resolvedLocale,
      activePage: s.activePage,
      mainView: s.mainView,
      saveStatus: s.saveStatus,
      lastSavedAt: s.lastSavedAt,
      projectPath: s.currentProject?.path ?? null,
      isSandboxShowcase: Boolean(
        (s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
      ),
      hydrationProgress: s.hydrationProgress,
      gitRepoStatus: s.gitRepoStatus,
      scheduleGitStatusRefresh: s.scheduleGitStatusRefresh,
      setGitDirtyCount: s.setGitDirtyCount,
    })),
  );

  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const openPalette = useAppStore((s) => s.openPalette);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const sourceUpdatesMode = useSyncExternalStore(subscribeDomainActiveRuns, getSourceUpdatesMode);
  const enhancedEntries = useEnhancedGenerationRuntimeStore((s) => s.entries);
  const enhancedSnapshots = useEnhancedGenerationRuntimeStore((s) => s.snapshots);
  const dismissedGoalIds = useDismissedEnhancedGoalIds(projectPath);

  const retryErroredEnhancedSnapshots = useCallback(() => {
    if (!projectPath) return;
    const runtimeStore = useEnhancedGenerationRuntimeStore.getState();
    let refreshed = false;
    for (const [scopeKey, snapshot] of Object.entries(runtimeStore.snapshots)) {
      if (snapshot.status !== 'error') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(scopeKey);
      } catch {
        continue;
      }
      if (
        !Array.isArray(parsed) ||
        typeof parsed[1] !== 'string' ||
        !sameProjectPath(parsed[1], projectPath)
      ) {
        continue;
      }
      if (parsed[0] === 'session' && typeof parsed[2] === 'string') {
        refreshed = true;
        void runtimeStore.refresh({
          kind: 'session',
          projectPath: parsed[1],
          sessionId: parsed[2],
        });
      } else if (parsed[0] === 'activity' && typeof parsed[2] === 'string') {
        refreshed = true;
        void runtimeStore.refresh({
          kind: 'activity',
          projectPath: parsed[1],
          activityId: parsed[2],
        });
      } else if (
        parsed[0] === 'operation' &&
        typeof parsed[2] === 'string' &&
        typeof parsed[3] === 'string'
      ) {
        refreshed = true;
        void runtimeStore.refresh({
          kind: 'operation',
          operation: { projectPath: parsed[1], sessionId: parsed[2], originalRequestId: parsed[3] },
        });
      }
    }
    if (!refreshed) {
      const sessionId = useAppStore.getState().agentSessionId || '*';
      void runtimeStore.refresh({ kind: 'session', projectPath, sessionId });
    }
  }, [projectPath]);

  const enhancedStatus = useMemo(() => {
    if (isSandboxShowcase) return null;
    const summary = selectStatusBarEnhancedSummary(
      enhancedEntries,
      enhancedSnapshots,
      projectPath,
      dismissedGoalIds,
    );
    if (!summary) return null;
    if (summary.kind === 'paused') {
      return {
        kind: 'paused' as const,
        label: t('enhancedRuntime.globalStatus.statusBarPaused', { count: summary.count }),
        targetGoal: summary.targetGoal,
      };
    }
    if (summary.kind === 'running') {
      return {
        kind: 'running' as const,
        label: t('enhancedRuntime.globalStatus.statusBarRunning', { count: summary.count }),
        targetGoal: summary.targetGoal,
      };
    }
    return {
      kind: 'error' as const,
      label: t('enhancedRuntime.errors.read-failed'),
      targetGoal: null,
    };
  }, [isSandboxShowcase, projectPath, enhancedEntries, enhancedSnapshots, dismissedGoalIds, t]);

  const agentBarState =
    agentAwaitingCount > 0
      ? { kind: 'awaiting' as const, label: t('agent.statusAwaiting'), icon: 'warning' as const }
      : activeSessionRunning
        ? { kind: 'running' as const, label: t('statusBar.agentRunning'), icon: 'sparkle' as const }
        : typeof agentError === 'string' && agentError.length > 0
          ? { kind: 'error' as const, label: t('agent.statusError'), icon: 'error' as const }
          : null;

  const [showCommitInput, setShowCommitInput] = useState(false);
  const [commitMsg, setCommitMsg] = useState('');

  const dirtyCount =
    projectPath && sameProjectPath(gitRepoStatus.projectPath, projectPath)
      ? gitRepoStatus.dirtyCount
      : 0;

  const lastSeenSavedAtRef = useRef<number | null>(lastSavedAt);

  useEffect(() => {
    if (!projectPath || isSandboxShowcase) {
      setShowCommitInput(false);
      return;
    }
    // Event-driven git dirty refresh: project open/switch, window focus, visibility return, and save events (zero steady-state polling).
    scheduleGitStatusRefresh(500);
    const onFocus = () => {
      if (document.visibilityState !== 'hidden') scheduleGitStatusRefresh(250);
    };
    window.addEventListener('focus', onFocus);
    const unsubVisibility = subscribeDocumentVisibility((visible) => {
      if (visible) scheduleGitStatusRefresh(250);
    });
    return () => {
      window.removeEventListener('focus', onFocus);
      unsubVisibility();
    };
  }, [projectPath, isSandboxShowcase, scheduleGitStatusRefresh]);

  useEffect(() => {
    if (!projectPath || isSandboxShowcase) {
      lastSeenSavedAtRef.current = lastSavedAt;
      return;
    }
    if (
      saveStatus === 'saved' &&
      lastSavedAt !== null &&
      lastSavedAt !== lastSeenSavedAtRef.current
    ) {
      lastSeenSavedAtRef.current = lastSavedAt;
      scheduleGitStatusRefresh(300);
    }
  }, [projectPath, isSandboxShowcase, saveStatus, lastSavedAt, scheduleGitStatusRefresh]);

  const handleSaveVersion = useCallback(async () => {
    if (!projectPath || isSandboxShowcase || !commitMsg.trim()) return;
    try {
      const flushed = await flushAllBeforeSaveOrCommit({ restoreFocus: false });
      if (flushed.failed.length > 0 || flushed.participantFailures.length > 0 || flushed.error) {
        throw new Error(flushed.error ?? 'save failed before version commit');
      }
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      await gitCreateNode(projectPath, commitMsg.trim());
      if (useAppStore.getState().currentProject?.path !== projectPath) return;
      setCommitMsg('');
      setShowCommitInput(false);
      setGitDirtyCount(0);
    } catch (cause) {
      if (useAppStore.getState().currentProject?.path === projectPath) {
        showToast(
          t('timeline.nodeCreateFailed', {
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
          'error',
        );
      }
    }
  }, [projectPath, isSandboxShowcase, commitMsg, setGitDirtyCount, showToast, t]);

  const retrySave = () => {
    window.dispatchEvent(new Event(AUTOSAVE_RETRY_EVENT));
  };

  const renderSaveStatus = () => {
    if (isSandboxShowcase) return null;
    if (saveStatus === 'saving') {
      return (
        <span className="status-bar-item status-bar-save is-saving">
          <FluentIcon name="refresh" className="status-bar-save-icon closure-status-spin" />
          {t('statusBar.saving')}
        </span>
      );
    }
    if (saveStatus === 'error') {
      return (
        <Button
          appearance="subtle"
          size="small"
          className="status-bar-item status-bar-save status-bar-save-retry is-error"
          onClick={retrySave}
          title={t('statusBar.saveRetry')}
        >
          <FluentIcon name="error" className="status-bar-save-icon" />
          {t('statusBar.saveFailed')}
        </Button>
      );
    }
    if (saveStatus === 'saved' && lastSavedAt != null) {
      return (
        <span className="status-bar-item status-bar-save is-saved">
          <FluentIcon name="check" className="status-bar-save-icon" />
          {t('statusBar.savedAt', { time: formatSavedAt(lastSavedAt, resolvedLocale) })}
        </span>
      );
    }
    return null;
  };

  const visibleHydration =
    hydrationProgress &&
    projectPath &&
    sameProjectPath(hydrationProgress.projectPath, projectPath) &&
    hydrationProgress.phase !== 'ready'
      ? hydrationProgress
      : null;
  const hydrationLabel = visibleHydration ? formatHydrationLabel(visibleHydration, t) : '';
  const paletteKeys = formatShortcutTokens(PALETTE_SHORTCUT_SPEC);
  const paletteShortcutLabel = formatShortcut(PALETTE_SHORTCUT_SPEC);

  return (
    <div className="status-bar">
      <div className="status-bar-left">
        {(mainView !== 'files' || !hasActiveFile) && (
          <span className="status-bar-item status-bar-page">
            {activePage === 'writing' && sourceUpdatesMode === 'batch'
              ? t('sourceUpdates.title')
              : t(`nav.${activePage}`)}
          </span>
        )}
        {isSandboxShowcase && (
          <span
            className="status-bar-item status-bar-demo-badge"
            data-testid="status-bar-demo-readonly"
          >
            {t('statusBar.demoReadonly')}
          </span>
        )}
        {!isSandboxShowcase && projectPath && dirtyCount > 0 && !showCommitInput && (
          <Button
            appearance="subtle"
            size="small"
            className="status-bar-item status-bar-git-dirty"
            onClick={() => setShowCommitInput(true)}
            title={t('statusBar.saveVersion')}
          >
            <FluentIcon name="history" />
            {t('statusBar.changes', { n: String(dirtyCount) })}
          </Button>
        )}
        {showCommitInput && (
          <span className="status-bar-item status-bar-commit-input">
            <Input
              size="small"
              value={commitMsg}
              onChange={(_, data) => setCommitMsg(data.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleSaveVersion();
                if (e.key === 'Escape') setShowCommitInput(false);
              }}
              placeholder={t('timeline.nodeMessage')}
              autoFocus
            />
            <Button
              size="small"
              appearance="subtle"
              disabled={!commitMsg.trim()}
              icon={<FluentIcon name="check" />}
              aria-label={t('timeline.save')}
              onClick={() => void handleSaveVersion()}
            />
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              aria-label={t('timeline.cancel')}
              onClick={() => setShowCommitInput(false)}
            />
          </span>
        )}
      </div>
      <div className="status-bar-right">
        {visibleHydration && hydrationLabel && (
          <StatusIndicator
            status="running"
            label={hydrationLabel}
            static={
              activeSessionRunning || enhancedStatus?.kind === 'running' || saveStatus === 'saving'
            }
            role="status"
            aria-live="polite"
            title={hydrationLabel}
            data-testid="status-bar-hydration-pill"
            className="status-bar-item status-bar-hydration"
            style={{ fontSize: 'var(--fontSizeBase200, 12px)' }}
          />
        )}
        {renderSaveStatus()}
        <Suspense fallback={null}>
          <CloudSyncStatusBadge />
        </Suspense>
        {enhancedStatus && (
          <Button
            appearance="subtle"
            size="small"
            className={`status-bar-item status-bar-enhanced-pill status-bar-enhanced-pill--${enhancedStatus.kind}`}
            data-testid="status-bar-enhanced-indicator"
            data-enhanced-status={enhancedStatus.kind}
            title={enhancedStatus.label}
            aria-label={enhancedStatus.label}
            onClick={() => {
              if (enhancedStatus.kind === 'error') {
                retryErroredEnhancedSnapshots();
              } else if (enhancedStatus.targetGoal) {
                const store = useAppStore.getState();
                navigateToEnhancedGoalWorkspace(enhancedStatus.targetGoal, {
                  setActivePage: store.setActivePage,
                  setWritingView: store.setWritingView,
                  setAgentExpanded: store.agentExpanded ? store.setAgentExpanded : undefined,
                  setAgentPanelOpen: store.setAgentPanelOpen,
                  setSelectedChainSessionId: store.setSelectedChainSessionId,
                  showSourceUpdates: openSourceUpdatesLazy,
                  diRequestOpenWorkbench: (opts) => {
                    const targetPath = useAppStore.getState().currentProject?.path;
                    const targetEpoch = useAppStore.getState().projectOpenEpoch;
                    void import('../../shared/store/deepInquiryStore')
                      .then((m) => {
                        const after = useAppStore.getState();
                        if (!targetPath || !sameProjectPath(after.currentProject?.path, targetPath))
                          return;
                        if (after.projectOpenEpoch !== targetEpoch || !after.agentPanelOpen) return;
                        m.useDeepInquiryStore.getState().diRequestOpenWorkbench(opts);
                      })
                      .catch((err) => console.warn('[deepInquiry] lazy store load failed:', err));
                  },
                  switchAgentSession: store.switchAgentSession,
                  openTaskCapsule: requestOpenWorkbenchTaskCapsule,
                  agentSessionId: store.agentSessionId,
                });
              } else {
                openSettingsSection('agent');
              }
            }}
          >
            <FluentIcon name={enhancedStatus.kind === 'error' ? 'error' : 'shield'} />
            <span>{enhancedStatus.label}</span>
          </Button>
        )}
        {agentBarState && (
          <span
            className={`status-bar-item status-bar-agent is-${agentBarState.kind}`}
            data-agent-status={agentBarState.kind}
          >
            <FluentIcon name={agentBarState.icon} className="status-bar-agent-icon" />
            {agentBarState.label}
          </span>
        )}
        <Button
          appearance="subtle"
          size="small"
          className="status-bar-item status-bar-palette"
          onClick={() => openPalette('commands')}
          aria-label={t('statusBar.commandPaletteHint', { keys: paletteShortcutLabel })}
          title={t('statusBar.commandPaletteHint', { keys: paletteShortcutLabel })}
        >
          <span className="status-bar-palette-label">{t('statusBar.commandPalette')}</span>
          <span className="status-bar-keys" aria-hidden="true">
            {paletteKeys.map((key) => (
              <kbd key={key} className="status-bar-kbd">
                {key}
              </kbd>
            ))}
          </span>
        </Button>
      </div>
    </div>
  );
});
