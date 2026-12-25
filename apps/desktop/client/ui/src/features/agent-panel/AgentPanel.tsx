import { WorkbenchRecallPanel } from './WorkbenchRecallPanel';
import { recallNativeEntryId } from './useWorkbenchRecall';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import type { WorkbenchDraftTarget } from '../../shared/store/panelsSlice';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Button,
  FluentIcon,
  Tab,
  TabList,
  Menu,
  MenuTrigger,
  MenuList,
  MenuItem,
  MenuItemCheckbox,
  MenuItemRadio,
  MenuDivider,
  MenuPopover,
  Badge,
} from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { Portrait } from '../../shared/components/Portrait';
import { NavIndicator } from '../../shared/components/NavIndicator';
import { ContentTransition, SlideIn } from '../../shared/components/motion';
import { AgentAvatar } from './AgentAvatar';
import { deriveAgentAvatarStatus } from './agentAvatarStatus';
import { useLeaderDisplayName } from './useLeaderDisplayName';
import { AgentMessages } from './AgentMessages';
import { AgentTurnScrubber } from './AgentTurnScrubber';
import type { AgentMessagesScrollHandle } from './useAgentMessageScroll';
import { AgentInput } from './AgentInput';
const AgentHistory = lazy(() =>
  import('./AgentHistory').then((m) => ({ default: m.AgentHistory })),
);
import {
  isDualTrackHybridProject,
  NewSessionTrackButton,
  SessionTrackBadge,
} from './SessionTrackControls';
import { WorkbenchStateControl } from './WorkbenchStateControl';
import { WorkbenchExecutionQuestion } from './WorkbenchExecutionQuestion';
import { WorkbenchTaskCapsule } from './WorkbenchTaskCapsule';
import {
  AgentCocreationMenuItems,
  AgentCocreationOverlays,
} from '../cocreation/AgentCocreationSlot';
import './workbench.css';
import {
  buildWorkbenchStateControlProps,
  dispatchWorkbenchAnswer,
  useWorkbenchAuthority,
} from './useWorkbenchAuthority';
import { WorkbenchDraftPanel, type WorkbenchDraftBuffer } from './WorkbenchDraftPanel';
import { CouncilStatusBanner } from './CouncilStatusBanner';
import { InterruptedWorkBanner } from './InterruptedWorkBanner';
import { DeepInquiryFocusStrip } from './DeepInquiryFocusStrip';
import { GatewayClaimUnlockCard } from './GatewayClaimUnlockCard';
import { ChildInspector } from './ChildInspector';
const MethodologyPicker = lazy(() =>
  import('./MethodologyPicker').then((m) => ({ default: m.MethodologyPicker })),
);
const ResearchPicker = lazy(() =>
  import('./ResearchPicker').then((m) => ({ default: m.ResearchPicker })),
);
const DeepCreativeView = lazy(() =>
  import('../deep-creative/DeepCreativeView').then((m) => ({ default: m.DeepCreativeView })),
);
import {
  peekDeepCreativeHandoff,
  subscribeDeepCreativeHandoff,
  type DeepCreativeHandoffPayload,
} from '../deep-creative/v2/deepCreativeHandoff';
import { hasDeepInquiryBridge } from '../../shared/api/deepInquiryApi';
import { ensureDeepInquiryEventSubscription } from '../../shared/store/deepInquiryStore';
import { summarizeDeepCreativeBadgeMetrics } from '../../shared/store/deepInquiryMultiOpenHelpers';
import { AgentFluentIcon } from './fluentAgentIcons';
import { extractPresentResultFallbackSummary } from './toolMeta';
import { ChildInspectHeader } from './BgTaskBar';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { isSandboxShowcaseProject } from '../../shared/store/agentSessionHelpers';
import { INBOX_UPLOAD_EXTENSIONS } from '../../shared/api/inboxAttachments';
import { CHAT_IMAGE_EXT_RE, subscribeImageRelayProgress } from '../../shared/api/chatImages';
import { COMPOSER_BEAM_PALETTES, useComposerBeamStyle } from './composer/composerBeamPalettes';
import { useToastStore } from '../../shared/store/toastStore';
import { ShowcaseReplayPanel } from '../tour/ShowcaseReplayPanel';
import { getTourCopy } from '../tour/tourSteps';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';

type PanelView = 'chat' | 'history' | 'methodologies' | 'research' | 'deep-creative';

const INBOX_DOC_RE = new RegExp(
  `(${INBOX_UPLOAD_EXTENSIONS.map((ext) => ext.replace('.', '\\.')).join('|')})$`,
  'i',
);
const DROP_IMAGE_RE = CHAT_IMAGE_EXT_RE;

/** 识图转述末帧短驻留后自动消隐延迟（ms）。 */
const IMAGE_RELAY_CLEAR_DELAY_MS = 2000;

export function AgentPanel({ panelVisible = true }: { panelVisible?: boolean } = {}) {
  const {
    agentMessages,
    activeSessionRunning,
    agentError,
    newAgentSession,
    compactAgentContext,
    isCompacting,
    loadAgentSessions,
    loadAgentSkills,
    agentSessionId,
    agentSessionTrackScope,
    activeSessionTitle,
    activeSessionTrackScope,
    currentProject,
    projectWritingRulesByPath,
    resolvedLocale,
    agentExpanded,
    toggleAgentExpanded,
    agentCreationMode,
    setAgentCreationMode,
    uploadInboxFiles,
    uploadChatImages,
    loadAgentBgTasks,
    loadInterruptedWork,
  } = useAppStore(
    useShallow((s) => ({
      agentMessages: s.agentMessages,
      activeSessionRunning: s.activeSessionRunning,
      agentError: s.agentError,
      newAgentSession: s.newAgentSession,
      compactAgentContext: s.compactAgentContext,
      isCompacting: Boolean(s.agentSessionId && s.compactingSessionIds?.[s.agentSessionId]),
      loadAgentSessions: s.loadAgentSessions,
      loadAgentSkills: s.loadAgentSkills,
      agentSessionId: s.agentSessionId,
      agentSessionTrackScope: s.agentSessionTrackScope,
      activeSessionTitle: s.agentSessions.find((sess) => sess.id === s.agentSessionId)?.title ?? '',
      activeSessionTrackScope: s.agentSessions.find((sess) => sess.id === s.agentSessionId)
        ?.trackScope,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      resolvedLocale: s.resolvedLocale,
      agentExpanded: s.agentExpanded,
      toggleAgentExpanded: s.toggleAgentExpanded,
      agentCreationMode: s.agentCreationMode,
      setAgentCreationMode: s.setAgentCreationMode,
      uploadInboxFiles: s.uploadInboxFiles,
      uploadChatImages: s.uploadChatImages,
      loadAgentBgTasks: s.loadAgentBgTasks,
      loadInterruptedWork: s.loadInterruptedWork,
    })),
  );
  const {
    diRuns,
    diReadingSessions,
    diReadingActionBusyBySessionId,
    diLoadRuns,
    diLoadReadingSessions,
    diSetWorkbenchMode,
    diOpenWorkbenchTick,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      diRuns: s.diRuns,
      diReadingSessions: s.diReadingSessions,
      diReadingActionBusyBySessionId: s.diReadingActionBusyBySessionId,
      diLoadRuns: s.diLoadRuns,
      diLoadReadingSessions: s.diLoadReadingSessions,
      diSetWorkbenchMode: s.diSetWorkbenchMode,
      diOpenWorkbenchTick: s.diOpenWorkbenchTick,
    })),
  );

  const { t } = useI18n(resolvedLocale);
  const isDualTrack = isDualTrackHybridProject(currentProject, projectWritingRulesByPath);
  const effectiveActiveTrackScope = activeSessionTrackScope ?? agentSessionTrackScope;
  const leaderDisplayName = useLeaderDisplayName(t);
  const loadLeaderPersonaSettings = useAppStore((s) => s.loadLeaderPersonaSettings);
  const showToast = useToastStore((s) => s.showToast);
  const [view, setView] = useState<PanelView>('chat');
  const [returnToChatSeq, setReturnToChatSeq] = useState(0);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const messagesScrollHandleRef = useRef<AgentMessagesScrollHandle | null>(null);
  const [historyRailOpen, setHistoryRailOpen] = useState(false);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [recallOpen, setRecallOpen] = useState(false);
  const [recallSelection, setRecallSelection] = useState<{
    entryId?: string;
    mode: 'context' | 'query';
    requestId: number;
  }>({ mode: 'query', requestId: 0 });
  const recallReturnFocus = useRef<HTMLElement | null>(null);
  const [draftRequest, setDraftRequest] = useState<WorkbenchDraftTarget | null>(null);
  const requestedDraft = useAppStore((s) => s.workbenchDraftTarget);
  const draftBuffers = useRef(new Map<string, WorkbenchDraftBuffer>());
  const childMessageBuffers = useRef(new Map<string, string>());
  const draftReturnFocusRef = useRef<HTMLElement | null>(null);
  const [inspector, setInspector] = useState<{
    projectPath: string;
    parentSessionId: string;
    selectedId: string | null;
  } | null>(null);
  const inspectorReturnFocusRef = useRef<HTMLElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const capsuleTriggerRef = useRef<HTMLButtonElement>(null);
  const [dropzoneDragging, setDropzoneDragging] = useState(false);

  const [imageRelayProgress, setImageRelayProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const relayClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const off = subscribeImageRelayProgress((p) => {
      if (
        !p ||
        typeof p.current !== 'number' ||
        typeof p.total !== 'number' ||
        !Number.isFinite(p.current) ||
        !Number.isFinite(p.total) ||
        p.total <= 0
      )
        return;
      if (relayClearTimerRef.current !== null) {
        clearTimeout(relayClearTimerRef.current);
        relayClearTimerRef.current = null;
      }
      setImageRelayProgress({ current: p.current, total: p.total });
      if (p.current >= p.total) {
        relayClearTimerRef.current = setTimeout(() => {
          relayClearTimerRef.current = null;
          setImageRelayProgress(null);
        }, IMAGE_RELAY_CLEAR_DELAY_MS);
      }
    });
    return () => {
      if (relayClearTimerRef.current !== null) {
        clearTimeout(relayClearTimerRef.current);
        relayClearTimerRef.current = null;
      }
      off?.();
    };
  }, []);

  // Only genuine author questions remain actionable; old proposals are historical drafts.
  const pendingSummaryBase = useAppStore(
    useShallow((s) => ({
      questions: s.agentSessionId
        ? (s.pendingQuestionsBySession?.[s.agentSessionId]?.length ?? 0)
        : 0,
    })),
  );
  const handlePendingSummaryLocate = () => {
    if (messagesScrollHandleRef.current) {
      messagesScrollHandleRef.current.scrollToBottom();
      return;
    }
    const el = messagesScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const [beamStyle, setBeamStyle] = useComposerBeamStyle();

  const expandLabel = agentExpanded
    ? t('workspace.collapseWorkbench')
    : t('workspace.expandWorkbench');

  const agentMode = useAppStore((s) => s.agentMode);
  const bgHydrateProjectPath = currentProject?.path;
  const isSandboxShowcase = isSandboxShowcaseProject(currentProject);
  useEffect(() => {
    if (!bgHydrateProjectPath || isSandboxShowcase) return;
    void loadAgentSkills();
  }, [bgHydrateProjectPath, isSandboxShowcase, loadAgentSkills]);
  const lastPersonaHydrateKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof loadLeaderPersonaSettings !== 'function') return;
    const hydrateKey = bgHydrateProjectPath ?? '__global__';
    if (lastPersonaHydrateKeyRef.current === hydrateKey) return;
    lastPersonaHydrateKeyRef.current = hydrateKey;
    void loadLeaderPersonaSettings(bgHydrateProjectPath);
  }, [bgHydrateProjectPath, loadLeaderPersonaSettings]);
  const workbenchQuestionHints = useAppStore((s) =>
    s.agentSessionId ? s.pendingQuestionsBySession[s.agentSessionId] : undefined,
  );
  const workbench = useWorkbenchAuthority(
    isSandboxShowcase ? undefined : bgHydrateProjectPath,
    agentSessionId,
    workbenchQuestionHints,
    activeSessionRunning,
  );
  const executionQuestionRef = useRef<HTMLDivElement>(null);
  const inspectorVisible =
    view === 'chat' &&
    !recallOpen &&
    inspector !== null &&
    inspector.parentSessionId === agentSessionId &&
    bgHydrateProjectPath !== undefined &&
    sameProjectPath(inspector.projectPath, bgHydrateProjectPath);
  const ensureDraftSession = useAppStore((s) => s.ensureWorkbenchDraftSession);
  const draftSessionPending = useAppStore((s) => s.workbenchDraftSessionPending);
  const draftSessionError = useAppStore((s) => s.workbenchDraftSessionError);
  const draftCreateRequest = useAppStore((s) => s.workbenchDraftCreateRequest);
  const draftCaller =
    agentSessionId ??
    (draftRequest &&
    bgHydrateProjectPath &&
    sameProjectPath(draftRequest.projectPath, bgHydrateProjectPath)
      ? draftRequest.ref.sessionId
      : null);
  const draftsVisible =
    view === 'chat' &&
    draftsOpen &&
    !inspectorVisible &&
    !historyRailOpen &&
    Boolean(bgHydrateProjectPath) &&
    !recallOpen;
  const recallContexts = useMemo(() => {
    const toolResultsByCallId = new Map<
      string,
      NonNullable<(typeof agentMessages)[number]['toolResults']>[number]
    >();
    for (const msg of agentMessages) {
      for (const tr of msg.toolResults ?? []) {
        if (tr.toolCallId) toolResultsByCallId.set(tr.toolCallId, tr);
      }
    }
    return agentMessages.flatMap((message, index) => {
      const entryId = recallNativeEntryId(message);
      if (!entryId) return [];
      const visibleText = message.content.trim()
        ? message.content
        : (extractPresentResultFallbackSummary(message, toolResultsByCallId) ?? '');
      return [
        {
          entryId,
          label: `${index + 1}. ${visibleText.slice(0, 100) || t('workbench.recall.reply')}`,
        },
      ];
    });
  }, [agentMessages, t]);
  const recallVisible = view === 'chat' && recallOpen && Boolean(bgHydrateProjectPath);
  const chatSurfaceActive = panelVisible && view === 'chat' && !draftsVisible;
  const inspectingOverlayOpen = recallVisible || inspectorVisible;
  const prevExpandedForScrollRef = useRef(agentExpanded);
  const prevInspectingForScrollRef = useRef(inspectingOverlayOpen);
  useEffect(() => {
    const expandedReturned = !prevExpandedForScrollRef.current && agentExpanded;
    const overlayClosed = prevInspectingForScrollRef.current && !inspectingOverlayOpen;
    prevExpandedForScrollRef.current = agentExpanded;
    prevInspectingForScrollRef.current = inspectingOverlayOpen;
    if (chatSurfaceActive && (expandedReturned || overlayClosed)) {
      setReturnToChatSeq((n) => n + 1);
    }
  }, [agentExpanded, inspectingOverlayOpen, chatSurfaceActive]);
  const handleTurnScrubberJump = useCallback(
    (turnId: string) => messagesScrollHandleRef.current?.scrollToTurnMessage(turnId) ?? false,
    [],
  );
  const openRecall = useCallback((entryId?: string) => {
    recallReturnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView('chat');
    setInspector(null);
    setHistoryRailOpen(false);
    setDraftsOpen(false);
    setRecallOpen(true);
    setRecallSelection((previous) => ({
      entryId: entryId ?? previous.entryId,
      mode: entryId ? 'context' : 'query',
      requestId: previous.requestId + 1,
    }));
  }, []);
  const closeRecall = () => {
    setRecallOpen(false);
    requestAnimationFrame(() => {
      const origin = recallReturnFocus.current;
      if (origin?.isConnected) origin.focus();
      else moreButtonRef.current?.focus();
    });
  };
  const showChildren = (selectedId: string | null = null) => {
    if (!bgHydrateProjectPath || !agentSessionId) return;
    inspectorReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView('chat');
    setDraftsOpen(false);
    setRecallOpen(false);
    setHistoryRailOpen(false);
    setInspector({
      projectPath: bgHydrateProjectPath,
      parentSessionId: agentSessionId,
      selectedId,
    });
  };
  const closeInspector = () => {
    setInspector(null);
    requestAnimationFrame(() => {
      const trigger = inspectorReturnFocusRef.current;
      if (trigger?.isConnected) trigger.focus();
      else if (capsuleTriggerRef.current?.isConnected) capsuleTriggerRef.current.focus();
      else moreButtonRef.current?.focus();
    });
  };
  const prevPanelSessionIdRef = useRef(agentSessionId);
  useEffect(() => {
    setInspector(null);
    setDraftsOpen(false);
    setRecallOpen(false);
    setRecallSelection({ mode: 'query', requestId: 0 });
    if (agentSessionId && agentSessionId !== prevPanelSessionIdRef.current) {
      setView('chat');
    }
    prevPanelSessionIdRef.current = agentSessionId;
  }, [bgHydrateProjectPath, agentSessionId]);
  useEffect(() => {
    if (!draftCreateRequest || draftCreateRequest.sessionId !== agentSessionId) return;
    setView('chat');
    setInspector(null);
    setHistoryRailOpen(false);
    setRecallOpen(false);
    setDraftsOpen(true);
  }, [draftCreateRequest, agentSessionId]);
  useEffect(() => {
    if (
      !requestedDraft ||
      !bgHydrateProjectPath ||
      isSandboxShowcase ||
      !sameProjectPath(requestedDraft.projectPath, bgHydrateProjectPath)
    )
      return;
    draftReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setView('chat');
    setInspector(null);
    setHistoryRailOpen(false);
    setRecallOpen(false);
    setDraftRequest(requestedDraft);
    setDraftsOpen(true);
    useAppStore.getState().clearWorkbenchDraftTarget(requestedDraft.requestId);
  }, [requestedDraft, bgHydrateProjectPath, isSandboxShowcase]);
  useEffect(() => {
    if (!bgHydrateProjectPath || isSandboxShowcase) return;
    void loadAgentBgTasks?.();
    void loadInterruptedWork?.();
  }, [bgHydrateProjectPath, isSandboxShowcase, loadAgentBgTasks, loadInterruptedWork]);

  useEffect(() => {
    if (!bgHydrateProjectPath || isSandboxShowcase) return;
    if (hasDeepInquiryBridge()) {
      ensureDeepInquiryEventSubscription(useDeepInquiryStore);
      void diLoadRuns();
      void diLoadReadingSessions();
    }
  }, [bgHydrateProjectPath, isSandboxShowcase, diLoadRuns, diLoadReadingSessions]);

  const lastDiOpenTickRef = useRef(diOpenWorkbenchTick);
  useEffect(() => {
    if (diOpenWorkbenchTick === lastDiOpenTickRef.current) return;
    lastDiOpenTickRef.current = diOpenWorkbenchTick;
    setDraftsOpen(false);
    setInspector(null);
    setHistoryRailOpen(false);
    setRecallOpen(false);
    setView('deep-creative');
  }, [diOpenWorkbenchTick]);

  // Cross-page deep-creative handoff routing (cold mount + live event).
  useEffect(() => {
    if (isSandboxShowcase) return;
    const handleHandoff = (payload: DeepCreativeHandoffPayload) => {
      setDraftsOpen(false);
      setInspector(null);
      setHistoryRailOpen(false);
      setRecallOpen(false);
      if (payload.target === 'leader_chat') {
        setView('chat');
      } else if (payload.target === 'living_gap_tree') {
        diSetWorkbenchMode('inquiry');
        setView('deep-creative');
      } else if (payload.target === 'deep_read_dag') {
        diSetWorkbenchMode('read');
        setView('deep-creative');
      }
    };
    const pending = peekDeepCreativeHandoff();
    if (pending) {
      handleHandoff(pending);
    }
    return subscribeDeepCreativeHandoff(handleHandoff);
  }, [isSandboxShowcase, diSetWorkbenchMode]);

  const dcStrip = useMemo(
    () =>
      summarizeDeepCreativeBadgeMetrics(diRuns, diReadingSessions, diReadingActionBusyBySessionId),
    [diRuns, diReadingSessions, diReadingActionBusyBySessionId],
  );
  const dcEntryBadge =
    dcStrip.totalBadgeCount > 0 ? (
      <Badge
        appearance={dcStrip.attentionCount > 0 ? 'tint' : 'outline'}
        color={dcStrip.tone === 'subtle' ? 'informative' : dcStrip.tone}
        size="small"
        data-testid="agent-deep-creative-badge"
        aria-label={
          dcStrip.pendingMessages > 0
            ? t('deepCreative.entry.waitingAuthorBadge', { count: dcStrip.pendingMessages })
            : t('deepCreative.entry.activeCountBadge', { count: dcStrip.totalBadgeCount })
        }
      >
        {dcStrip.totalBadgeCount}
      </Badge>
    ) : null;

  const handleShowHistory = () => {
    setInspector(null);
    setDraftsOpen(false);
    setRecallOpen(false);
    loadAgentSessions();
    if (agentExpanded) {
      setView('chat');
      setHistoryRailOpen((v) => !v);
    } else {
      setView('history');
    }
  };

  const handleCompactContext = async () => {
    if (!agentSessionId || isCompacting) return;
    await compactAgentContext(agentSessionId);
  };

  // Keep the chat view synced when switching back from background notifications.
  useEffect(() => {
    if (agentExpanded && view === 'history') setView('chat');
  }, [agentExpanded, view]);

  const hasDropFiles = (e: React.DragEvent<HTMLDivElement>): boolean =>
    (e.dataTransfer?.files?.length ?? 0) > 0;

  const handleDropzoneDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDropFiles(e)) return;
    e.preventDefault(); // 允许 drop（否则 Electron 窗口内默认行为是打开文件）
    e.stopPropagation();
    setDropzoneDragging(true);
  };

  const handleDropzoneDragLeave = () => setDropzoneDragging(false);

  const handleDropzoneDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDropFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropzoneDragging(false);
    if (isSandboxShowcase) {
      showToast(getTourCopy(resolvedLocale).sandboxReadonlyIntercept, 'info', 3600);
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    const docs = files.filter((f) => INBOX_DOC_RE.test(f.name));
    const images = files.filter((f) => DROP_IMAGE_RE.test(f.name));
    const rejected = files.filter((f) => !INBOX_DOC_RE.test(f.name) && !DROP_IMAGE_RE.test(f.name));
    if (rejected.length > 0) {
      showToast(
        t('agent.dropzoneRejected', {
          names: rejected
            .slice(0, 5)
            .map((f) => f.name)
            .join('、'),
        }),
        'warning',
        5000,
      );
    }
    if (images.length > 0) void uploadChatImages(images);
    if (docs.length > 0) void uploadInboxFiles(docs);
  };

  const headerRef = useRef<HTMLElement>(null);
  const [measuredHeaderWidth, setMeasuredHeaderWidth] = useState<number | null>(null);
  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width > 0) setMeasuredHeaderWidth(width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [isSandboxShowcase]);
  const isCompactHeader =
    measuredHeaderWidth !== null ? measuredHeaderWidth <= 720 : !agentExpanded;

  const headerAvatarStatus = deriveAgentAvatarStatus({
    running: activeSessionRunning,
    awaitingCount: pendingSummaryBase.questions,
    error: agentError,
  });
  const activeTabValue = draftsVisible
    ? 'drafts'
    : recallVisible || inspectorVisible
      ? 'auxiliary'
      : view;
  const headerAvatarBreathing = activeSessionRunning && activeTabValue !== 'chat';

  if (isSandboxShowcase) {
    const sandboxInterceptCopy = getTourCopy(resolvedLocale).sandboxReadonlyIntercept;
    const sandboxBadgeLabel = t('agent.sandboxReadonlyBadge');
    return (
      <div className={`agent-panel${agentExpanded ? ' agent-panel--expanded' : ''}`}>
        <header ref={headerRef} className="agent-panel-header wb-header">
          <div className="wb-header-session">
            <AgentAvatar status="idle" breathing={false} size="md" />
            <b className="agent-panel-title" title={leaderDisplayName}>
              {leaderDisplayName}
            </b>
            <Badge
              appearance="tint"
              size="small"
              className="wb-header-sandbox-badge"
              title={sandboxInterceptCopy}
            >
              {sandboxBadgeLabel}
            </Badge>
          </div>
          <div className="wb-header-modes agent-workbench-capsule-switch">
            <NavIndicator
              orientation="horizontal"
              variant="pill"
              length="fill"
              inset={0}
              selector='[role="tab"][aria-selected="true"]'
              selectionKey="chat:sandbox"
            />
            <TabList
              size="small"
              appearance="subtle"
              selectedValue="chat"
              aria-label={t('agent.workbenchNavigation')}
            >
              <Tab value="chat">{t('agent.chatTab')}</Tab>
              <Tab value="drafts" disabled title={sandboxInterceptCopy}>
                {t('workbench.drafts.title')}
              </Tab>
              <Tab value="methodologies" disabled title={sandboxInterceptCopy}>
                {t('agent.methodsTab')}
              </Tab>
              <Tab value="deep-creative" disabled title={sandboxInterceptCopy}>
                {t('deepCreative.entry.label')}
              </Tab>
            </TabList>
          </div>
          <div className="wb-header-tools agent-panel-header-actions">
            <Button
              type="button"
              appearance="subtle"
              size="small"
              className={`agent-panel-icon-btn${agentExpanded ? ' is-active' : ''}`}
              onClick={toggleAgentExpanded}
              title={expandLabel}
              aria-label={expandLabel}
              aria-pressed={agentExpanded}
              icon={<AgentFluentIcon name={agentExpanded ? 'close_fullscreen' : 'open_in_full'} />}
            />
          </div>
        </header>
        <div className="agent-panel-body">
          <ShowcaseReplayPanel />
        </div>
      </div>
    );
  }

  return (
    <div className={`agent-panel${agentExpanded ? ' agent-panel--expanded' : ''}`}>
      <header ref={headerRef} className="agent-panel-header wb-header">
        <div className="wb-header-session">
          <AgentAvatar status={headerAvatarStatus} breathing={headerAvatarBreathing} size="md" />
          <b className="agent-panel-title" title={leaderDisplayName}>
            {leaderDisplayName}
          </b>
          {activeSessionTitle && <span className="wb-header-subtitle">{activeSessionTitle}</span>}
          <SessionTrackBadge
            trackScope={effectiveActiveTrackScope}
            isDualTrack={isDualTrack}
            t={t}
            testId="agent-active-session-track-badge"
          />
        </div>
        <div className="wb-header-modes agent-workbench-capsule-switch">
          <NavIndicator
            orientation="horizontal"
            variant="pill"
            length="fill"
            inset={0}
            selector='[role="tab"][aria-selected="true"]'
            selectionKey={`${activeTabValue}:${dcStrip.pendingMessages}`}
          />
          <TabList
            size="small"
            appearance="subtle"
            selectedValue={activeTabValue}
            aria-label={t('agent.workbenchNavigation')}
            onTabSelect={(_, data) => {
              const next = String(data.value);
              if (next === 'drafts') {
                if (!bgHydrateProjectPath) return;
                draftReturnFocusRef.current = null;
                setView('chat');
                setInspector(null);
                setHistoryRailOpen(false);
                setRecallOpen(false);
                setDraftsOpen(true);
                return;
              }
              setDraftsOpen(false);
              setInspector(null);
              setHistoryRailOpen(false);
              setRecallOpen(false);
              setView(next as PanelView);
              if (next === 'chat') setReturnToChatSeq((n) => n + 1);
            }}
          >
            <Tab value="chat">{t('agent.chatTab')}</Tab>
            <Tab value="drafts" disabled={!bgHydrateProjectPath}>
              {t('workbench.drafts.title')}
            </Tab>
            <Tab value="methodologies">{t('agent.methodsTab')}</Tab>
            <Tab value="deep-creative">
              {t('deepCreative.entry.label')}
              {dcEntryBadge}
            </Tab>
          </TabList>
        </div>
        <div className="wb-header-tools agent-panel-header-actions">
          <WorkbenchTaskCapsule
            locale={resolvedLocale}
            triggerRef={capsuleTriggerRef}
            onInspectChild={(selectedId) => showChildren(selectedId)}
            onShowAll={() => {
              if (agentSessionId) showChildren(null);
              else handleShowHistory();
            }}
          />
          <NewSessionTrackButton
            isDualTrack={isDualTrack}
            onCreateSession={(trackScope) => {
              void newAgentSession(trackScope ? { trackScope } : undefined);
              setView('chat');
              setHistoryRailOpen(false);
              setInspector(null);
              setDraftsOpen(false);
              setRecallOpen(false);
            }}
            t={t}
          />
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className={`agent-panel-icon-btn${view === 'history' || (agentExpanded && historyRailOpen) ? ' is-active' : ''}`}
            onClick={handleShowHistory}
            title={t('agent.history')}
            aria-label={t('agent.history')}
            icon={<AgentFluentIcon name="history" />}
          />
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className={`agent-panel-icon-btn${agentExpanded ? ' is-active' : ''}`}
            onClick={toggleAgentExpanded}
            title={expandLabel}
            aria-label={expandLabel}
            aria-pressed={agentExpanded}
            icon={<AgentFluentIcon name={agentExpanded ? 'close_fullscreen' : 'open_in_full'} />}
          />
          <Menu
            positioning="below-end"
            checkedValues={{ 'agent-panel-toggles': agentCreationMode ? ['creation-mode'] : [] }}
            onCheckedValueChange={(_, data) => {
              if (data.name === 'agent-panel-toggles') {
                void setAgentCreationMode(data.checkedItems.includes('creation-mode'));
              }
            }}
          >
            <MenuTrigger disableButtonEnhancement>
              <Button
                ref={moreButtonRef}
                type="button"
                appearance="subtle"
                size="small"
                className={`agent-panel-icon-btn${view === 'research' || recallVisible ? ' is-active' : ''}`}
                title={t('agent.moreActions')}
                aria-label={t('agent.moreActions')}
                icon={<FluentIcon name="more" />}
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<AgentFluentIcon name="compress" />}
                  disabled={!agentSessionId || activeSessionRunning || isCompacting}
                  onClick={() => {
                    void handleCompactContext();
                  }}
                >
                  {isCompacting ? t('agent.compactingContext') : t('agent.compactContext')}
                </MenuItem>
                <MenuItemCheckbox
                  icon={<AgentFluentIcon name="groups" />}
                  name="agent-panel-toggles"
                  value="creation-mode"
                  disabled={activeSessionRunning}
                  title={t('agent.creationModeToggle')}
                >
                  {t('agent.creationModeMenu')}
                </MenuItemCheckbox>
                <MenuDivider />
                <MenuItem
                  icon={<AgentFluentIcon name="search" />}
                  disabled={!bgHydrateProjectPath}
                  aria-label={t('workbench.recall.queryTitle')}
                  onClick={() => openRecall()}
                >
                  {t('workbench.recall.queryTitle')}
                </MenuItem>
                <AgentCocreationMenuItems disabled={!bgHydrateProjectPath} />
                {isCompactHeader && (
                  <>
                    <MenuItem
                      icon={<AgentFluentIcon name="lightbulb" />}
                      onClick={() => {
                        setDraftsOpen(false);
                        setInspector(null);
                        setHistoryRailOpen(false);
                        setRecallOpen(false);
                        setView(view === 'methodologies' ? 'chat' : 'methodologies');
                      }}
                    >
                      {t('agent.methodologyPickerOpen')}
                    </MenuItem>
                    <MenuItem
                      icon={<FluentIcon name="sparkle" />}
                      secondaryContent={dcEntryBadge ?? undefined}
                      onClick={() => {
                        setDraftsOpen(false);
                        setInspector(null);
                        setHistoryRailOpen(false);
                        setRecallOpen(false);
                        setView(view === 'deep-creative' ? 'chat' : 'deep-creative');
                      }}
                    >
                      {t('deepCreative.entry.label')}
                    </MenuItem>
                  </>
                )}
                <MenuItem
                  icon={<AgentFluentIcon name="search" />}
                  onClick={() => {
                    setDraftsOpen(false);
                    setInspector(null);
                    setHistoryRailOpen(false);
                    setRecallOpen(false);
                    setView(view === 'research' ? 'chat' : 'research');
                  }}
                >
                  {t('searchBoostResearch.title')}
                </MenuItem>
                <MenuDivider />
                <Menu
                  checkedValues={{ 'beam-style': [beamStyle] }}
                  onCheckedValueChange={(_, data) => {
                    const next = data.checkedItems[0];
                    if (next) setBeamStyle(next as typeof beamStyle);
                  }}
                >
                  <MenuTrigger disableButtonEnhancement>
                    <MenuItem icon={<AgentFluentIcon name="auto_fix_high" />}>
                      {t('agent.beamStyleMenu')}
                    </MenuItem>
                  </MenuTrigger>
                  <MenuPopover>
                    <MenuList>
                      {COMPOSER_BEAM_PALETTES.map((palette) => (
                        <MenuItemRadio key={palette.id} name="beam-style" value={palette.id}>
                          <span className="composer-beam-menu-option">
                            <span
                              className="composer-beam-menu-swatch"
                              data-beam-preview={palette.id}
                              aria-hidden="true"
                            />
                            <span>{t(palette.labelKey)}</span>
                          </span>
                        </MenuItemRadio>
                      ))}
                    </MenuList>
                  </MenuPopover>
                </Menu>
              </MenuList>
            </MenuPopover>
          </Menu>
        </div>
      </header>

      <div
        className={`agent-panel-body${inspectorVisible || draftsVisible || recallVisible ? ' agent-panel-body--inspecting' : ''}${draftsVisible ? ' agent-panel-body--drafts' : ''}`}
      >
        {view !== 'chat' && (
          <ContentTransition
            transitionKey={view === 'research' ? `research:${bgHydrateProjectPath ?? ''}` : view}
            distance={0}
            className="agent-panel-subview-host"
          >
            {view === 'history' ? (
              <Suspense fallback={null}>
                <AgentHistory onClose={() => setView('chat')} />
              </Suspense>
            ) : view === 'methodologies' ? (
              <Suspense fallback={null}>
                <MethodologyPicker onClose={() => setView('chat')} />
              </Suspense>
            ) : view === 'research' ? (
              <Suspense fallback={null}>
                <ResearchPicker key={bgHydrateProjectPath} onClose={() => setView('chat')} />
              </Suspense>
            ) : view === 'deep-creative' ? (
              <Suspense fallback={null}>
                <DeepCreativeView onClose={() => setView('chat')} />
              </Suspense>
            ) : null}
          </ContentTransition>
        )}
        {/* Keep the chat mounted across workbench navigation so the author's draft survives. */}
        <ContentTransition
          transitionKey="chat"
          active={view === 'chat' && !draftsVisible}
          distance={0}
          className="agent-panel-main-host"
        >
          <div
            hidden={view !== 'chat'}
            className={`agent-panel-main${dropzoneDragging ? ' agent-panel-main--dragging' : ''}`}
            onDragOver={handleDropzoneDragOver}
            onDragLeave={handleDropzoneDragLeave}
            onDrop={handleDropzoneDrop}
          >
            {agentExpanded && (
              <Portrait
                variant="e1"
                mode="backdrop"
                side="right"
                className="agent-panel-portrait"
              />
            )}
            <ChildInspectHeader />
            <CouncilStatusBanner
              onOpenDrafts={
                bgHydrateProjectPath
                  ? () => {
                      const active = document.activeElement;
                      draftReturnFocusRef.current = active instanceof HTMLElement ? active : null;
                      setView('chat');
                      setInspector(null);
                      setHistoryRailOpen(false);
                      setRecallOpen(false);
                      setDraftsOpen(true);
                    }
                  : undefined
              }
            />
            <InterruptedWorkBanner
              activeAttentionSessionId={view === 'chat' && !draftsVisible ? agentSessionId : null}
            />
            <DeepInquiryFocusStrip />
            <GatewayClaimUnlockCard />
            {imageRelayProgress && (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="agent-relay-progress"
                role="status"
              >
                <AgentFluentIcon
                  name="progress_activity"
                  className="agent-relay-progress-icon closure-agent-spin"
                />
                <span className="agent-relay-progress-text">
                  {t('agent.imageRelayProgress', {
                    current: imageRelayProgress.current,
                    total: imageRelayProgress.total,
                  })}
                </span>
              </InlineNotice>
            )}
            {pendingSummaryBase.questions > 0 && (
              <div className="agent-pending-summary" role="status">
                <Button
                  appearance="transparent"
                  size="small"
                  type="button"
                  className="agent-pending-summary-segment"
                  onClick={handlePendingSummaryLocate}
                >
                  <AgentFluentIcon name="pending_actions" />
                  {t('agent.pendingSummaryQuestion', { count: pendingSummaryBase.questions })}
                </Button>
              </div>
            )}
            <AgentTurnScrubber
              messages={agentMessages}
              scrollContainerRef={messagesScrollRef}
              locale={resolvedLocale}
              active={chatSurfaceActive}
              onJumpToTurn={handleTurnScrubberJump}
            />
            <AgentMessages
              messages={agentMessages}
              loading={activeSessionRunning}
              error={agentError}
              scrollContainerRef={messagesScrollRef}
              scrollHandleRef={messagesScrollHandleRef}
              active={chatSurfaceActive}
              returnTrigger={returnToChatSeq}
              onInspectChild={showChildren}
              onOpenRecall={openRecall}
            />
            {(workbench.readError || workbench.actionError) && (
              <AlertBanner
                intent="error"
                compact
                className="workbench-authority-error"
                action={{
                  label: t('workbench.retry'),
                  appearance: 'subtle',
                  disabled: workbench.loading,
                  onClick: () => {
                    void workbench.refresh();
                  },
                }}
              >
                {t(workbench.readError ? 'workbench.readFailed' : 'workbench.actionFailed')}
              </AlertBanner>
            )}
            {workbench.authority?.question && (
              <div ref={executionQuestionRef} tabIndex={-1} className="workbench-question-host">
                <WorkbenchExecutionQuestion
                  locale={resolvedLocale}
                  question={workbench.authority.question}
                  pending={workbench.busy || workbench.loading}
                  onAnswer={(allow, text, options) =>
                    dispatchWorkbenchAnswer(allow, text, options, {
                      sessionId: agentSessionId,
                      answer: workbench.answer,
                      recordWorkbenchModeChoice: useAppStore.getState().recordWorkbenchModeChoice,
                    })
                  }
                />
              </div>
            )}
            <AgentCocreationOverlays
              projectPath={bgHydrateProjectPath}
              sessionId={agentSessionId}
            />
            <AgentInput
              stateControl={
                <WorkbenchStateControl
                  {...buildWorkbenchStateControlProps({
                    ...useAppStore.getState(),
                    locale: resolvedLocale,
                    isSandboxShowcase,
                    agentMode,
                    agentSessionId,
                    activeSessionRunning,
                    messageCount: agentMessages.length,
                    workbench,
                  })}
                />
              }
            />
          </div>
        </ContentTransition>
        <SlideIn
          visible={Boolean(recallVisible && bgHydrateProjectPath)}
          from="right"
          unmountOnExit
        >
          <div
            className="agent-recall-slide-host"
            inert={!recallVisible}
            aria-hidden={!recallVisible || undefined}
          >
            {bgHydrateProjectPath && (
              <WorkbenchRecallPanel
                key={`recall:${JSON.stringify([bgHydrateProjectPath, agentSessionId])}`}
                projectPath={bgHydrateProjectPath}
                sessionId={agentSessionId}
                locale={resolvedLocale}
                contexts={recallContexts}
                initialEntryId={recallSelection.entryId}
                initialMode={recallSelection.mode}
                requestId={recallSelection.requestId}
                onContext={(entryId) =>
                  setRecallSelection((previous) => ({ ...previous, entryId }))
                }
                onClose={closeRecall}
              />
            )}
          </div>
        </SlideIn>
        {inspectorVisible && inspector && (
          <ChildInspector
            key={`${inspector.projectPath}:${inspector.parentSessionId}`}
            {...inspector}
            onSelect={(selectedId) =>
              setInspector((current) => (current ? { ...current, selectedId } : null))
            }
            messageBuffers={childMessageBuffers.current}
            onClose={closeInspector}
          />
        )}
        {bgHydrateProjectPath && (
          <ContentTransition
            transitionKey="drafts"
            active={draftsVisible}
            distance={0}
            className="agent-panel-drafts-host"
          >
            <WorkbenchDraftPanel
              key={JSON.stringify([bgHydrateProjectPath, draftCaller])}
              projectPath={bgHydrateProjectPath}
              sessionId={draftCaller}
              locale={resolvedLocale}
              hidden={!draftsVisible}
              viewSessionId={agentSessionId}
              onEnsureSession={() => {
                void ensureDraftSession();
              }}
              sessionPending={draftSessionPending}
              sessionError={draftSessionError}
              initialCreateRequestId={
                draftCreateRequest?.sessionId === draftCaller
                  ? draftCreateRequest.requestId
                  : undefined
              }
              initialRef={
                draftRequest && sameProjectPath(draftRequest.projectPath, bgHydrateProjectPath)
                  ? draftRequest.ref
                  : undefined
              }
              initialRequestId={draftRequest?.requestId}
              buffers={draftBuffers.current}
              onClose={() => {
                setDraftsOpen(false);
                requestAnimationFrame(() => {
                  const origin = draftReturnFocusRef.current;
                  if (origin?.isConnected) {
                    origin.focus();
                    return;
                  }
                  const composer =
                    document.querySelector<HTMLTextAreaElement>('.agent-input-textarea');
                  if (composer?.isConnected) composer.focus();
                  else moreButtonRef.current?.focus();
                });
              }}
            />
          </ContentTransition>
        )}
        {/* 全屏态历史细栏：挂右侧（历史钮在头部右侧，就近原则），聊天不被顶掉 */}
        <SlideIn
          visible={view === 'chat' && agentExpanded && historyRailOpen && !recallOpen}
          from="right"
          unmountOnExit
        >
          <aside
            className="agent-history-rail"
            inert={!(view === 'chat' && agentExpanded && historyRailOpen && !recallOpen)}
            aria-hidden={
              !(view === 'chat' && agentExpanded && historyRailOpen && !recallOpen) || undefined
            }
          >
            <Suspense fallback={null}>
              <AgentHistory onClose={() => setHistoryRailOpen(false)} keepOpenOnQuote />
            </Suspense>
          </aside>
        </SlideIn>
      </div>
    </div>
  );
}
