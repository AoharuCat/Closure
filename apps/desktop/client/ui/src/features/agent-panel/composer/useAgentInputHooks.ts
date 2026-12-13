import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { fetchAgentSession, type AgentSkillInfo } from '../../../shared/api/agent';
import {
  appendDeepInquiryRunIdAnchor,
  makeSessionInputDraftKey,
} from '../../../shared/store/agentBackgroundUnread';
import { useAppStore } from '../../../shared/store/appStore';
import { storage } from '../../../shared/store/storage';
import {
  consumeDeepCreativeHandoff,
  isAdultDeepCreativeHandoffTrack,
  subscribeDeepCreativeHandoff,
  type DeepCreativeHandoffPayload,
} from '../../deep-creative/v2/deepCreativeHandoff';
import { isDualTrackHybridProject } from '../SessionTrackControls';
import {
  filterComposerAutocompleteSkills,
  formatComposerSkillInvocation,
  parseComposerSkillTrigger,
} from './ComposerSkillAutocomplete';

const EMPTY_AGENT_SKILLS: readonly AgentSkillInfo[] = [];
const INPUT_HEIGHT_MIN = 40;

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;
type UpdateTextFn = (nextOrUpdater: string | ((prev: string) => string)) => void;

export function useComposerDraftSync(projectPath: string | undefined, sessionId: string | null) {
  const composerKey = makeSessionInputDraftKey(projectPath, sessionId);
  const storeDraftText = useAppStore((st) => st.inputDraftsBySessionKey?.[composerKey]?.text ?? '');
  const composerKeyRef = useRef(composerKey);
  const lastSyncedStoreTextRef = useRef(storeDraftText);
  const [text, setText] = useState(storeDraftText);
  const textRef = useRef(text);

  const updateText = useCallback<UpdateTextFn>((nextOrUpdater) => {
    const next =
      typeof nextOrUpdater === 'function' ? nextOrUpdater(textRef.current) : nextOrUpdater;
    textRef.current = next;
    setText(next);
    const store = useAppStore.getState();
    if (typeof store.setSessionInputDraft === 'function') {
      store.setSessionInputDraft(composerKeyRef.current, { text: next });
      lastSyncedStoreTextRef.current =
        useAppStore.getState().inputDraftsBySessionKey?.[composerKeyRef.current]?.text ?? '';
    }
  }, []);

  useLayoutEffect(() => {
    const prevKey = composerKeyRef.current;
    if (prevKey !== composerKey) {
      useAppStore
        .getState()
        .syncSessionDraftOnSwitch?.(prevKey, composerKey, textRef.current, sessionId);
      const restored = useAppStore.getState().inputDraftsBySessionKey?.[composerKey]?.text ?? '';
      composerKeyRef.current = composerKey;
      lastSyncedStoreTextRef.current = restored;
      textRef.current = restored;
      setText(restored);
      return;
    }
    if (storeDraftText !== lastSyncedStoreTextRef.current) {
      lastSyncedStoreTextRef.current = storeDraftText;
      textRef.current = storeDraftText;
      setText(storeDraftText);
    }
  }, [composerKey, sessionId, storeDraftText]);

  return { composerKey, composerKeyRef, text, updateText };
}

export function useComposerTextareaResize(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  text: string,
  inputBusy: boolean,
) {
  const [userInputHeight, setUserInputHeight] = useState<number>(() =>
    storage.get<number>('agentInputHeight', 0),
  );
  const userInputHeightRef = useRef(userInputHeight);
  userInputHeightRef.current = userInputHeight;
  const dragStateRef = useRef<{ startY: number; startHeight: number } | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const maxVh = Math.round(window.innerHeight * 0.4);
    const grown = Math.min(el.scrollHeight, 160);
    const target = Math.min(Math.max(grown, userInputHeight), maxVh);
    el.style.height = `${target}px`;
  }, [textareaRef, text, userInputHeight]);

  const onResizeHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = textareaRef.current;
    if (!el || inputBusy) return;
    dragStateRef.current = {
      startY: e.clientY,
      startHeight: Math.round(el.getBoundingClientRect().height),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizeHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st) return;
    const maxVh = Math.round(window.innerHeight * 0.4);
    const dy = e.clientY - st.startY;
    const next = Math.max(INPUT_HEIGHT_MIN, Math.min(st.startHeight - dy, maxVh));
    userInputHeightRef.current = next;
    storage.set('agentInputHeight', next);
    setUserInputHeight(next);
  };
  const onResizeHandlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStateRef.current) return;
    dragStateRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    storage.set('agentInputHeight', userInputHeightRef.current);
  };

  return { onResizeHandlePointerDown, onResizeHandlePointerMove, onResizeHandlePointerUp };
}

export function useLeaderChatHandoff(options: {
  sessionId: string | null;
  projectPath: string | undefined;
  currentProject: Parameters<typeof isDualTrackHybridProject>[0];
  projectWritingRulesByPath: Parameters<typeof isDualTrackHybridProject>[1];
  activeSessionRunning: boolean;
  targetUnavailable: boolean;
  dismissTargetUnavailable: () => void;
  newAgentSession: (opts?: {
    trackScope?: 'public' | 'adult';
    boundChapterId?: string;
  }) => Promise<void>;
  showToast: (message: string, variant?: 'info' | 'warning' | 'error' | 'success') => void;
  tRef: MutableRefObject<TranslateFn>;
  updateText: UpdateTextFn;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const {
    sessionId,
    projectPath,
    currentProject,
    projectWritingRulesByPath,
    activeSessionRunning,
    targetUnavailable,
    dismissTargetUnavailable,
    newAgentSession,
    showToast,
    tRef,
    updateText,
    textareaRef,
  } = options;
  const [blockedAdultHandoff, setBlockedAdultHandoff] = useState<DeepCreativeHandoffPayload | null>(
    null,
  );

  const reconcileStaleRunningState = useCallback(async () => {
    if (!sessionId || !projectPath) {
      dismissTargetUnavailable();
      return;
    }
    try {
      const latest = await fetchAgentSession(sessionId, projectPath);
      if (useAppStore.getState().agentSessionId !== sessionId) return;
      if (!latest || latest.status !== 'running') {
        useAppStore.getState().setAgentRunState(sessionId, { phase: 'idle', activity: undefined });
        useAppStore.setState((prev) =>
          prev.agentSessionId === sessionId
            ? { activeSessionRunning: false, agentSessionStatus: latest?.status ?? 'idle' }
            : prev,
        );
        dismissTargetUnavailable();
      }
    } catch {
      // Keep banner visible if session status query fails.
    }
  }, [sessionId, projectPath, dismissTargetUnavailable]);

  useEffect(() => {
    if (!targetUnavailable || !activeSessionRunning) return;
    void reconcileStaleRunningState();
  }, [targetUnavailable, activeSessionRunning, reconcileStaleRunningState]);

  useEffect(() => {
    const applyLeaderChatHandoff = (payload: DeepCreativeHandoffPayload) => {
      if (payload.target !== 'leader_chat') return;
      consumeDeepCreativeHandoff(['leader_chat']);
      const st = useAppStore.getState();
      const activeMeta = st.agentSessions.find((sess) => sess.id === st.agentSessionId);
      const activeTrack = activeMeta?.trackScope ?? st.agentSessionTrackScope ?? 'public';
      if (
        isAdultDeepCreativeHandoffTrack(payload.effectiveRatingTrack) &&
        activeTrack !== 'adult'
      ) {
        setBlockedAdultHandoff(payload);
        showToast(tRef.current('agent.handoffBlockedAdultToPublic'), 'warning');
        return;
      }
      setBlockedAdultHandoff(null);
      const incoming = appendDeepInquiryRunIdAnchor(payload.prompt, payload.runId, tRef.current);
      if (incoming) {
        updateText((prev) => (prev.trim().length > 0 ? `${prev}\n\n${incoming}` : incoming));
      }
      textareaRef.current?.focus();
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => textareaRef.current?.focus());
      }
    };

    const pending = consumeDeepCreativeHandoff(['leader_chat']);
    if (pending) applyLeaderChatHandoff(pending);
    return subscribeDeepCreativeHandoff(applyLeaderChatHandoff);
  }, [showToast, tRef, textareaRef, updateText]);

  const handleOpenAdultSessionForHandoff = useCallback(async () => {
    if (!blockedAdultHandoff) return;
    const payload = blockedAdultHandoff;
    setBlockedAdultHandoff(null);
    await newAgentSession({
      trackScope: 'adult',
      ...(payload.targetChapterId ? { boundChapterId: payload.targetChapterId } : {}),
    });
    const incoming = appendDeepInquiryRunIdAnchor(payload.prompt, payload.runId, tRef.current);
    if (incoming) {
      updateText((prev) => (prev.trim().length > 0 ? `${prev}\n\n${incoming}` : incoming));
    }
    textareaRef.current?.focus();
  }, [blockedAdultHandoff, newAgentSession, tRef, textareaRef, updateText]);

  const canOfferAdultHandoffSwitch = isDualTrackHybridProject(
    currentProject,
    projectWritingRulesByPath,
  );

  return {
    blockedAdultHandoff,
    setBlockedAdultHandoff,
    canOfferAdultHandoffSwitch,
    reconcileStaleRunningState,
    handleOpenAdultSessionForHandoff,
  };
}

export function useComposerSkillAutocomplete(options: {
  inputBusy: boolean;
  text: string;
  agentSkills: readonly AgentSkillInfo[] | undefined;
  t: TranslateFn;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  updateText: UpdateTextFn;
}) {
  const { inputBusy, text, agentSkills, t, textareaRef, updateText } = options;
  const skillAutocompleteId = useId();
  const skillListboxId = `${skillAutocompleteId}-skill-listbox`;
  const skillOptionIdPrefix = `${skillAutocompleteId}-skill-opt`;
  const [activeSkillIndex, setActiveSkillIndex] = useState(0);
  const [dismissedSkillText, setDismissedSkillText] = useState<string | null>(null);
  const pendingCaretRef = useRef<number | null>(null);

  const safeAgentSkills = agentSkills ?? EMPTY_AGENT_SKILLS;
  const skillTrigger = useMemo(
    () => (inputBusy ? null : parseComposerSkillTrigger(text, safeAgentSkills)),
    [inputBusy, text, safeAgentSkills],
  );
  const skillAutocompleteItems = useMemo(
    () =>
      skillTrigger ? filterComposerAutocompleteSkills(safeAgentSkills, skillTrigger.query, t) : [],
    [skillTrigger, safeAgentSkills, t],
  );
  const skillAutocompleteOpen =
    skillTrigger !== null && skillAutocompleteItems.length > 0 && dismissedSkillText !== text;
  const safeActiveSkillIndex =
    skillAutocompleteItems.length > 0
      ? Math.min(activeSkillIndex, skillAutocompleteItems.length - 1)
      : 0;
  const activeSkillOptionId = skillAutocompleteOpen
    ? `${skillOptionIdPrefix}-${safeActiveSkillIndex}`
    : undefined;

  useEffect(() => {
    setActiveSkillIndex(0);
  }, [skillTrigger?.query, skillTrigger?.mode]);

  useLayoutEffect(() => {
    const pos = pendingCaretRef.current;
    if (pos === null) return;
    pendingCaretRef.current = null;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(pos, pos);
  }, [textareaRef, text]);

  const handleSelectAutocompleteSkill = useCallback(
    (skill: AgentSkillInfo) => {
      const nextValue = formatComposerSkillInvocation(skill.name);
      pendingCaretRef.current = nextValue.length;
      setDismissedSkillText(null);
      setActiveSkillIndex(0);
      updateText(nextValue);
    },
    [updateText],
  );

  const handleSkillKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!skillAutocompleteOpen) return false;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveSkillIndex((prev) => (prev + 1) % skillAutocompleteItems.length);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveSkillIndex(
        (prev) => (prev - 1 + skillAutocompleteItems.length) % skillAutocompleteItems.length,
      );
      return true;
    }
    if (
      (e.key === 'Enter' || e.key === 'Tab') &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.repeat
    ) {
      e.preventDefault();
      const selectedSkill = skillAutocompleteItems[safeActiveSkillIndex];
      if (selectedSkill) handleSelectAutocompleteSkill(selectedSkill);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setDismissedSkillText(text);
      return true;
    }
    return false;
  };

  return {
    skillListboxId,
    skillOptionIdPrefix,
    skillAutocompleteItems,
    skillAutocompleteOpen,
    safeActiveSkillIndex,
    activeSkillOptionId,
    setActiveSkillIndex,
    setDismissedSkillText,
    handleSelectAutocompleteSkill,
    handleSkillKeyDown,
  };
}

export function extractPastedChatImages(e: React.ClipboardEvent<HTMLTextAreaElement>): File[] {
  const items = Array.from(e.clipboardData?.items ?? []);
  const imageFiles: File[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile?.();
    if (!file) continue;
    const key = `${file.name}|${file.type}|${file.size}`;
    if (seen.has(key)) continue;
    seen.add(key);
    imageFiles.push(file);
  }
  return imageFiles;
}
