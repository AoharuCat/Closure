import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Badge,
  Button,
  FluentIcon,
  Tab,
  TabList,
  Textarea,
  Tooltip,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useWorkbenchMessages } from '../agent-panel/useWorkbenchMessages';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import type { DirectorWorkbenchTab, WritingPanelRenderMode } from './writingDirectorTypes';
import { clampDockedDirectorWidth, useAuxDrawerEscapeClose } from './writingLayoutPolicy';

export interface DirectorWorkbenchShellProps {
  mode: WritingPanelRenderMode;
  writingHostWidth: number;
  leftChaptersWidth: number;
  dockedWidth: number;
  slideOverWidth: number;
  onWidthChange: (nextWidth: number, persist: boolean) => void;
  activeTab: DirectorWorkbenchTab;
  onSelectTab: (tab: DirectorWorkbenchTab) => void;
  onClose: () => void;
  /** True when the global AgentPanel is visibly docked beside WritingPage. */
  workbenchDockedBeside: boolean;
  liveTabContent: ReactNode;
  referenceTabContent: ReactNode;
  postWriteTabContent: ReactNode;
  liveStatus?: 'running' | 'waiting' | 'error' | null;
  postWriteBadgeCount?: number;
}

export function DirectorWorkbenchShell({
  mode,
  writingHostWidth,
  leftChaptersWidth,
  dockedWidth,
  slideOverWidth,
  onWidthChange,
  activeTab,
  onSelectTab,
  onClose,
  workbenchDockedBeside,
  liveTabContent,
  referenceTabContent,
  postWriteTabContent,
  liveStatus = null,
  postWriteBadgeCount = 0,
}: DirectorWorkbenchShellProps) {
  const {
    resolvedLocale,
    projectPath,
    sessionId,
    activeSessionRunning,
    agentViewReadonly,
    isSandbox,
    sendAgentMessage,
    requestWorkbenchInputFocus,
    workbenchBoundaryHint,
  } = useAppStore(
    useShallow((s) => {
      let boundary = 0;
      for (const m of s.agentMessages) {
        boundary += (m.toolResults?.length ?? 0) + (m.streaming ? 0 : 1);
      }
      return {
        resolvedLocale: s.resolvedLocale,
        projectPath: s.currentProject?.path,
        sessionId: s.agentSessionId,
        activeSessionRunning: s.activeSessionRunning,
        agentViewReadonly: Boolean(s.agentViewReadonly),
        isSandbox: isSandboxShowcaseMeta(s.currentProject),
        sendAgentMessage: s.sendAgentMessage,
        requestWorkbenchInputFocus: s.requestWorkbenchInputFocus,
        workbenchBoundaryHint: boundary,
      };
    }),
  );
  const { t } = useI18n(resolvedLocale);
  const supplements = useWorkbenchMessages(
    projectPath,
    sessionId,
    workbenchBoundaryHint,
    activeSessionRunning,
  );
  const pendingCount = supplements.items.length;
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [resizing, setResizing] = useState(false);
  const composingRef = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const shellRef = useRef<HTMLElement>(null);
  const prevModeRef = useRef<WritingPanelRenderMode>(mode);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useAuxDrawerEscapeClose(mode === 'overlay', onClose);

  useEffect(() => {
    const prevMode = prevModeRef.current;
    prevModeRef.current = mode;
    if (mode === 'overlay' && prevMode !== 'overlay') {
      const activeEl =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      returnFocusRef.current = activeEl;
      if (activeEl && activeEl !== shellRef.current) activeEl.blur();
      shellRef.current?.focus({ preventScroll: true });
    } else if (prevMode === 'overlay' && mode !== 'overlay') {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      const focusEl = document.activeElement;
      if (
        target?.isConnected &&
        (!focusEl || focusEl === document.body || shellRef.current?.contains(focusEl))
      ) {
        target.focus({ preventScroll: true });
      }
    }
  }, [mode]);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    },
    [],
  );

  const handleResizePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (mode !== 'docked') return;
      e.preventDefault();
      dragCleanupRef.current?.();
      const startX = e.clientX;
      const startWidth = dockedWidth;
      let latest = startWidth;
      const prevSelect = document.body.style.userSelect;
      document.body.style.userSelect = 'none';
      setResizing(true);

      const onMove = (ev: PointerEvent) => {
        latest = clampDockedDirectorWidth(
          startWidth + (startX - ev.clientX),
          writingHostWidth,
          leftChaptersWidth,
        );
        onWidthChange(latest, false);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', cleanup);
        window.removeEventListener('pointercancel', cleanup);
        window.removeEventListener('blur', cleanup);
        document.body.style.userSelect = prevSelect;
        setResizing(false);
        onWidthChange(latest, true);
        dragCleanupRef.current = null;
      };
      dragCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', cleanup);
      window.addEventListener('pointercancel', cleanup);
      window.addEventListener('blur', cleanup);
    },
    [mode, dockedWidth, writingHostWidth, leftChaptersWidth, onWidthChange],
  );

  const handleResizeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (mode !== 'docked') return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = clampDockedDirectorWidth(
        dockedWidth + (e.key === 'ArrowLeft' ? 16 : -16),
        writingHostWidth,
        leftChaptersWidth,
      );
      onWidthChange(next, true);
    },
    [mode, dockedWidth, writingHostWidth, leftChaptersWidth, onWidthChange],
  );

  const handleSendSteering = useCallback(async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || agentViewReadonly || isSandbox || supplements.busy) return;
    setSending(true);
    try {
      const ok = activeSessionRunning
        ? await supplements.send(trimmed)
        : await sendAgentMessage(trimmed);
      if (ok) setDraft('');
    } finally {
      setSending(false);
    }
  }, [
    draft,
    sending,
    agentViewReadonly,
    isSandbox,
    supplements,
    activeSessionRunning,
    sendAgentMessage,
  ]);

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      const isIme =
        composingRef.current ||
        e.nativeEvent.isComposing ||
        e.keyCode === 229 ||
        e.nativeEvent.keyCode === 229;
      if (isIme) return;
      if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
      e.preventDefault();
      void handleSendSteering();
    },
    [handleSendSteering],
  );

  if (mode === 'hidden') return null;

  const isOverlay = mode === 'overlay';
  const effectiveWidth = isOverlay ? slideOverWidth : dockedWidth;
  const style = {
    width: `${effectiveWidth}px`,
    '--writing-director-width': `${effectiveWidth}px`,
  } as CSSProperties;

  const activeContent =
    activeTab === 'live'
      ? liveTabContent
      : activeTab === 'postwrite'
        ? postWriteTabContent
        : referenceTabContent;

  const composerDisabled = agentViewReadonly || isSandbox || sending || supplements.busy;

  return (
    <>
      {isOverlay ? (
        <div
          className="writing-director-overlay-backdrop"
          aria-hidden="true"
          data-testid="director-overlay-backdrop"
          onClick={onClose}
        />
      ) : null}
      <aside
        ref={shellRef}
        tabIndex={-1}
        className={`writing-director-shell${isOverlay ? ' is-overlay closure-acrylic' : ' is-docked'}${resizing ? ' is-resizing' : ''}`}
        style={style}
        aria-label={t('writing.director.ariaLabel')}
        data-testid="director-workbench-shell"
        data-director-mode={mode}
        data-director-tab={activeTab}
      >
        {!isOverlay ? (
          <div
            className="writing-director-resize-handle"
            role="separator"
            aria-orientation="vertical"
            tabIndex={0}
            aria-label={t('writing.director.resizeHandle')}
            onPointerDown={handleResizePointerDown}
            onKeyDown={handleResizeKeyDown}
          />
        ) : null}

        <div className="writing-director-header">
          <TabList
            size="small"
            className="writing-director-tabs"
            selectedValue={activeTab}
            aria-label={t('writing.director.tabsAriaLabel')}
            onTabSelect={(_, data) => onSelectTab(data.value as DirectorWorkbenchTab)}
          >
            <Tab
              value="live"
              data-testid="director-tab-live"
              title={t('writing.director.tabs.live')}
            >
              <span className="writing-director-tab-label">{t('writing.director.tabs.live')}</span>
              {liveStatus ? (
                <StatusIndicator
                  status={liveStatus === 'waiting' ? 'warning' : liveStatus}
                  static={liveStatus !== 'running'}
                  className="writing-director-tab-dot"
                  data-director-live-status={liveStatus}
                  aria-hidden="true"
                />
              ) : null}
            </Tab>
            <Tab
              value="reference"
              data-testid="director-tab-reference"
              title={t('writing.director.tabs.reference')}
            >
              <span className="writing-director-tab-label">
                {t('writing.director.tabs.reference')}
              </span>
            </Tab>
            <Tab
              value="postwrite"
              data-testid="director-tab-postwrite"
              title={t('writing.director.tabs.postwrite')}
            >
              <span className="writing-director-tab-label">
                {t('writing.director.tabs.postwrite')}
              </span>
              {postWriteBadgeCount > 0 ? (
                <Badge
                  size="small"
                  shape="rounded"
                  appearance="tint"
                  color="warning"
                  className="writing-director-tab-badge"
                >
                  {postWriteBadgeCount}
                </Badge>
              ) : null}
            </Tab>
          </TabList>

          <Tooltip label={t('writing.director.collapse')}>
            <Button
              appearance="subtle"
              size="small"
              className="writing-director-close-btn"
              aria-label={t('writing.director.collapse')}
              data-testid="director-collapse-btn"
              icon={<FluentIcon name="close" width={14} height={14} />}
              onClick={onClose}
            />
          </Tooltip>
        </div>

        <div className="writing-director-body" data-testid={`director-panel-${activeTab}`}>
          {activeContent}
        </div>

        {workbenchDockedBeside ? (
          <Button
            appearance="subtle"
            size="small"
            className="writing-director-focus-strip"
            data-testid="director-workbench-focus-strip"
            onClick={requestWorkbenchInputFocus}
          >
            <span className="writing-director-focus-strip__left">
              <FluentIcon name="chat" width={14} height={14} />
              <span className="writing-director-focus-strip__label">
                {t('writing.director.continueInWorkbench')}
              </span>
            </span>
            {pendingCount > 0 ? (
              <Badge
                size="small"
                shape="rounded"
                appearance="tint"
                color="brand"
                data-testid="director-pending-count-badge"
              >
                {t('writing.director.pendingCount', { count: pendingCount })}
              </Badge>
            ) : (
              <FluentIcon name="chevronRight" width={12} height={12} />
            )}
          </Button>
        ) : (
          <div className="writing-director-steering" data-testid="director-steering-composer">
            <Textarea
              className="writing-director-steering__input"
              size="small"
              rows={activeTab === 'live' ? 2 : 1}
              value={draft}
              disabled={composerDisabled}
              placeholder={t(
                isSandbox
                  ? 'statusBar.demoReadonly'
                  : agentViewReadonly
                    ? 'agent.childViewReadonlyBanner'
                    : activeSessionRunning
                      ? 'workbench.messages.placeholder'
                      : 'writing.director.steeringPlaceholder',
              )}
              data-testid="director-steering-input"
              onChange={(_, data) => setDraft(data.value)}
              onKeyDown={handleComposerKeyDown}
              onCompositionStart={() => (composingRef.current = true)}
              onCompositionEnd={() => (composingRef.current = false)}
            />
            <div className="writing-director-steering__footer">
              {pendingCount > 0 ? (
                <Badge size="small" shape="rounded" appearance="tint" color="brand">
                  {t('writing.director.pendingCount', { count: pendingCount })}
                </Badge>
              ) : (
                <span className="writing-director-steering__hint">
                  {t('writing.director.steeringHint')}
                </span>
              )}
              <Button
                appearance="primary"
                size="small"
                disabled={composerDisabled || draft.trim().length === 0}
                data-testid="director-steering-send-btn"
                icon={<FluentIcon name="send" width={14} height={14} />}
                onClick={() => void handleSendSteering()}
              >
                {t('writing.director.steeringSend')}
              </Button>
            </div>
          </div>
        )}
      </aside>
    </>
  );
}
