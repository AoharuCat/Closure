import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ReadingActionKind, ReadingDagTurn } from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import { isDualTrackHybridProject } from '../../agent-panel/SessionTrackControls';
import { buildReadingDagSubmitPayload } from './DeepCreativeTrackField';
import { useDeepReadDocsAndImport } from './useDeepReadDocsAndImport';
import { syncReadingTurnToChat } from '../../../shared/api/deepInquiryApi';
import { useAppStore } from '../../../shared/store/appStore';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import { useMaterialsStore } from '../../../shared/store/materialsStore';
import {
  ensureBoundChatSessionId,
  useDeepInquiryStore,
} from '../../../shared/store/deepInquiryStore';
import { useConfirmStore } from '../../../shared/store/confirmStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../tour/sandboxGuard';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  consumeDeepCreativeHandoff,
  subscribeDeepCreativeHandoff,
  type DeepCreativeHandoffPayload,
} from './deepCreativeHandoff';

const EMPTY_TURN_IDS: string[] = [];

export function useDeepReadSessionState(initialDocIds?: string[], initialFocusPrompt?: string) {
  const { resolvedLocale, currentProject, projectWritingRulesByPath, projectPath } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      projectPath: s.currentProject?.path ?? null,
    })),
  );
  const { materials, loadMaterialsList } = useMaterialsStore(
    useShallow((s) => ({
      materials: s.materialsList,
      loadMaterialsList: s.loadMaterialsList,
    })),
  );
  const {
    diReadingSessions,
    rawReadingError,
    diReadingErrorBySessionId,
    diCurrentReadingId,
    rawReadingDetail,
    diReadingDetailBySessionId,
    diReadingActionBusyBySessionId,
    diReadingStartingCount,
    diReadingDagGraph,
    diReadingDagGraphBySessionId,
    diReadingDraftBySessionId,
    diLoadReadingSessions,
    diStartReading,
    diOpenReadingSession,
    diCloseReadingSession,
    diDeleteReadingSession,
    diRunReadingAction,
    diRunReadingDagAction,
    diPromoteNoteToInquiry,
    diPatchReadingDraft,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      diReadingSessions: s.diReadingSessions,
      rawReadingError: s.diReadingError,
      diReadingErrorBySessionId: s.diReadingErrorBySessionId,
      diCurrentReadingId: s.diCurrentReadingId,
      rawReadingDetail: s.diCurrentReadingDetail,
      diReadingDetailBySessionId: s.diReadingDetailBySessionId,
      diReadingActionBusyBySessionId: s.diReadingActionBusyBySessionId,
      diReadingStartingCount: s.diReadingStartingCount,
      diReadingDagGraph: s.diReadingDagGraph,
      diReadingDagGraphBySessionId: s.diReadingDagGraphBySessionId,
      diReadingDraftBySessionId: s.diReadingDraftBySessionId,
      diLoadReadingSessions: s.diLoadReadingSessions,
      diStartReading: s.diStartReading,
      diOpenReadingSession: s.diOpenReadingSession,
      diCloseReadingSession: s.diCloseReadingSession,
      diDeleteReadingSession: s.diDeleteReadingSession,
      diRunReadingAction: s.diRunReadingAction,
      diRunReadingDagAction: s.diRunReadingDagAction,
      diPromoteNoteToInquiry: s.diPromoteNoteToInquiry,
      diPatchReadingDraft: s.diPatchReadingDraft,
    })),
  );
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const { t } = useI18n(resolvedLocale);
  const isDualTrack = isDualTrackHybridProject(currentProject, projectWritingRulesByPath);
  const [requestedTrack, setRequestedTrack] = useState<SessionTrackScope>('public');
  useEffect(() => setRequestedTrack('public'), [projectPath]);

  const activeDetail = diCurrentReadingId
    ? (diReadingDetailBySessionId[diCurrentReadingId] ??
      (rawReadingDetail?.session?.sessionId === diCurrentReadingId ? rawReadingDetail : null))
    : null;
  const activeSession = activeDetail?.session;
  const diReadingActionBusy = Boolean(
    diCurrentReadingId && diReadingActionBusyBySessionId[diCurrentReadingId],
  );
  const diReadingError = diCurrentReadingId
    ? (diReadingErrorBySessionId[diCurrentReadingId] ??
      (Object.keys(diReadingErrorBySessionId).length === 0 ? rawReadingError : null))
    : rawReadingError;
  const effectiveReadingDag = diCurrentReadingId
    ? (diReadingDagGraphBySessionId[diCurrentReadingId] ??
      (diReadingDagGraph?.sessionId === diCurrentReadingId ? diReadingDagGraph : null))
    : null;

  const sessionDraft = diCurrentReadingId
    ? diReadingDraftBySessionId[diCurrentReadingId]
    : undefined;
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(initialDocIds ?? []);
  const [homeFocusPrompt, setHomeFocusPrompt] = useState(initialFocusPrompt ?? '');
  const [handoffBanner, setHandoffBanner] = useState<{ source: string; target: string } | null>(
    null,
  );
  const [lastRetryAction, setLastRetryAction] = useState<(() => Promise<void>) | null>(null);
  const [mobilePane, setMobilePane] = useState<'source' | 'notes'>('notes');
  const [promotingTurnId, setPromotingTurnId] = useState<string | null>(null);
  const [syncingTurnId, setSyncingTurnId] = useState<string | null>(null);
  const [syncedTurnIds, setSyncedTurnIds] = useState<Record<string, boolean>>({});
  const [syncError, setSyncError] = useState<string | null>(null);
  const scopeEpochRef = useRef(0);
  const prevProjectPathRef = useRef(projectPath);

  const handleAutoSelectDocs = useCallback((autoIds: string[]) => {
    setSelectedDocIds((prev) => Array.from(new Set([...autoIds, ...prev])));
  }, []);

  const { readingDocs, docsLoading, importing, importError, handlePickFiles, handleDropFiles } =
    useDeepReadDocsAndImport({
      projectPath,
      currentProject,
      resolvedLocale,
      materials,
      loadMaterialsList,
      onAutoSelectDocs: handleAutoSelectDocs,
      t,
    });

  const focusPrompt = diCurrentReadingId ? (sessionDraft?.focusPrompt ?? '') : homeFocusPrompt;
  const setFocusPrompt = (v: string) =>
    diCurrentReadingId
      ? diPatchReadingDraft(diCurrentReadingId, { focusPrompt: v })
      : setHomeFocusPrompt(v);
  const pageJumpInput = sessionDraft?.pageJumpInput ?? '';
  const setPageJumpInput = (v: string) =>
    diCurrentReadingId && diPatchReadingDraft(diCurrentReadingId, { pageJumpInput: v });
  const compareDocId = sessionDraft?.compareDocId ?? '';
  const setCompareDocId = (v: string) =>
    diCurrentReadingId && diPatchReadingDraft(diCurrentReadingId, { compareDocId: v });
  const compareSelectedTurnIds = sessionDraft?.compareSelectedTurnIds ?? EMPTY_TURN_IDS;
  const setCompareSelectedTurnIds = (next: string[] | ((prev: string[]) => string[])) => {
    if (!diCurrentReadingId) return;
    const resolved = typeof next === 'function' ? next(compareSelectedTurnIds) : next;
    diPatchReadingDraft(diCurrentReadingId, { compareSelectedTurnIds: resolved });
  };
  const dagDraft = sessionDraft?.dagDraft ?? null;
  const setDagDraft = (
    next:
      | { turnId: string; kind: 'fork' | 'reread' | 'presuppose'; value: string }
      | null
      | ((
          prev: { turnId: string; kind: 'fork' | 'reread' | 'presuppose'; value: string } | null,
        ) => { turnId: string; kind: 'fork' | 'reread' | 'presuppose'; value: string } | null),
  ) => {
    if (!diCurrentReadingId) return;
    const resolved = typeof next === 'function' ? next(dagDraft) : next;
    diPatchReadingDraft(diCurrentReadingId, { dagDraft: resolved });
  };

  useEffect(() => {
    scopeEpochRef.current += 1;
    setLastRetryAction(null);
    setSyncingTurnId(null);
    setSyncedTurnIds({});
    setSyncError(null);
  }, [diCurrentReadingId]);

  useEffect(() => {
    const applyHandoff = (payload: DeepCreativeHandoffPayload) => {
      if (payload.target !== 'deep_read_dag') return;
      consumeDeepCreativeHandoff(['deep_read_dag']);
      if (payload.materialId) {
        const matId = payload.materialId;
        setSelectedDocIds((prev) => (prev.includes(matId) ? prev : [...prev, matId]));
        const curSession = useDeepInquiryStore.getState().diCurrentReadingDetail?.session;
        if (curSession && !curSession.docIds.includes(matId)) diCloseReadingSession();
      }
      if (payload.prompt) setHomeFocusPrompt(payload.prompt);
      else if (payload.materialTitle) setHomeFocusPrompt(payload.materialTitle);
      if (payload.materialTitle || payload.sourceLabel || payload.materialId) {
        setHandoffBanner({
          source: payload.sourceLabel ?? t('deepCreative.v2.modeRead'),
          target: payload.materialTitle ?? payload.materialId ?? payload.prompt ?? '',
        });
      }
    };
    const pending = consumeDeepCreativeHandoff(['deep_read_dag']);
    if (pending) applyHandoff(pending);
    return subscribeDeepCreativeHandoff(applyHandoff);
  }, [diCloseReadingSession, t]);

  useEffect(() => {
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath;
      scopeEpochRef.current += 1;
      setLastRetryAction(null);
      setSelectedDocIds([]);
      setHomeFocusPrompt('');
      setHandoffBanner(null);
      setSyncingTurnId(null);
      setSyncedTurnIds({});
      setSyncError(null);
    }
    if (!projectPath) return;
    void diLoadReadingSessions();
    void loadMaterialsList().catch(() => {});
  }, [projectPath, diLoadReadingSessions, loadMaterialsList]);

  const dagTurnById = useMemo(() => {
    const map = new Map<string, ReadingDagTurn>();
    for (const dt of effectiveReadingDag?.turns ?? []) map.set(dt.turnId, dt);
    return map;
  }, [effectiveReadingDag]);

  const toggleCompareTurn = (turnId: string) => {
    setCompareSelectedTurnIds((prev) =>
      prev.includes(turnId) ? prev.filter((id) => id !== turnId) : [...prev, turnId],
    );
  };

  const runTracked = (fn: () => Promise<void>) => {
    setLastRetryAction(() => fn);
    return fn();
  };

  const handleRunCompareTurns = () => {
    if (!diCurrentReadingId || diReadingActionBusy || compareSelectedTurnIds.length < 2) return;
    const payload = {
      action: 'compare' as const,
      sessionId: diCurrentReadingId,
      parentTurnIds: [...compareSelectedTurnIds],
      focusPrompt: focusPrompt.trim() || undefined,
    };
    return runTracked(async () => {
      const res = await diRunReadingDagAction(payload);
      if (res?.ok) setCompareSelectedTurnIds([]);
    });
  };

  const handleSubmitDagDraft = () => {
    if (!diCurrentReadingId || !dagDraft || diReadingActionBusy) return;
    const payload = buildReadingDagSubmitPayload({
      sessionId: diCurrentReadingId,
      draft: dagDraft,
      focusPrompt,
    });
    if (!payload) return;
    return runTracked(async () => {
      const res = await diRunReadingDagAction(payload);
      if (res?.ok) setDagDraft(null);
    });
  };

  const handleFocusTurnCard = (turnId: string) => {
    const el = document.querySelector<HTMLElement>(`[data-turn-id="${turnId}"]`);
    if (el && typeof el.scrollIntoView === 'function')
      el.scrollIntoView({ behavior: 'auto', block: 'nearest' });
  };

  const toggleDoc = (docId: string) => {
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((d) => d !== docId) : [...prev, docId],
    );
  };

  const handleStartSession = () => {
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || selectedDocIds.length === 0 || importing) return;
    const originProjectPath = projectPath;
    const docIds = [...selectedDocIds];
    const firstDoc = readingDocs.find((d) => d.docId === docIds[0]);
    const suggestedTitle = firstDoc
      ? t('deepCreative.v2.readWorkspace.autoSessionTitle', { title: firstDoc.title })
      : undefined;
    return runTracked(async () => {
      const sourceSessionId = await ensureBoundChatSessionId(suggestedTitle);
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, originProjectPath)) return;
      await diStartReading({
        projectPath: originProjectPath,
        docIds,
        initialAction: 'overview',
        focusPrompt: homeFocusPrompt.trim() || undefined,
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(isDualTrack ? { requestedTrack } : {}),
      });
    });
  };

  const handleDeleteSession = async (sessionId: string, title: string) => {
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const ok = await requestConfirm({
      title: t('deepCreative.v2.readWorkspace.deleteSessionTitle'),
      message: t('deepCreative.v2.readWorkspace.deleteSessionMessage', { title }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      variant: 'danger',
    });
    if (ok) void diDeleteReadingSession(sessionId);
  };

  const handleJumpPage = (pageNum: number) => {
    if (!diCurrentReadingId || !Number.isFinite(pageNum) || pageNum <= 0) return;
    void diOpenReadingSession(diCurrentReadingId, Math.round(pageNum));
  };

  const handleAction = (actionKind: ReadingActionKind) => {
    if (!diCurrentReadingId || diReadingActionBusy) return;
    const currentPhys = activeDetail?.currentPhysicalPage;
    const payload = {
      sessionId: diCurrentReadingId,
      actionKind,
      pageSpec: pageJumpInput.trim() || (currentPhys ? String(currentPhys) : undefined),
      focusPrompt: focusPrompt.trim() || undefined,
      compareDocId: actionKind === 'compare' && compareDocId ? compareDocId : undefined,
    };
    return runTracked(async () => {
      await diRunReadingAction(payload);
    });
  };

  const handlePromoteTurn = async (turnId: string) => {
    if (!diCurrentReadingId || promotingTurnId) return;
    setPromotingTurnId(turnId);
    try {
      await diPromoteNoteToInquiry({ sessionId: diCurrentReadingId, turnId });
    } finally {
      setPromotingTurnId(null);
    }
  };

  const handleSyncTurnToChat = async (turnId: string) => {
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (!projectPath || !diCurrentReadingId || syncingTurnId) return;
    const originProjectPath = projectPath;
    const originSessionId = diCurrentReadingId;
    const originEpoch = scopeEpochRef.current;
    const isStale = () =>
      originEpoch !== scopeEpochRef.current ||
      !sameProjectPath(useAppStore.getState().currentProject?.path, originProjectPath) ||
      useDeepInquiryStore.getState().diCurrentReadingId !== originSessionId;
    setSyncingTurnId(turnId);
    setSyncError(null);
    try {
      const app = useAppStore.getState();
      const recordedSourceId = activeSession?.sourceSessionId;
      const recordedAlive =
        Boolean(recordedSourceId) &&
        (app.agentSessions.length === 0 ||
          app.agentSessions.some((sess) => sess.id === recordedSourceId));
      const boundSessionId =
        (recordedAlive ? recordedSourceId : undefined) ||
        app.agentSessionId ||
        (await ensureBoundChatSessionId(activeSession?.title));
      if (isStale()) return;
      const res = await syncReadingTurnToChat({
        projectPath: originProjectPath,
        sessionId: originSessionId,
        turnId,
        ...(boundSessionId ? { sourceSessionId: boundSessionId } : {}),
      });
      if (isStale()) return;
      if (res.ok && res.notified) {
        setSyncedTurnIds((prev) => ({ ...prev, [turnId]: true }));
      } else if (!res.ok || res.error) {
        setSyncError(
          t('deepCreative.v2.readWorkspace.syncToChatFailed', {
            message: res.error ?? t('deepCreative.view.loadFailed'),
          }),
        );
      }
    } catch (err) {
      if (isStale()) return;
      setSyncError(
        t('deepCreative.v2.readWorkspace.syncToChatFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      if (!isStale()) setSyncingTurnId(null);
    }
  };

  return {
    t,
    readingDocs,
    docsLoading,
    importing,
    importError,
    isDualTrack,
    requestedTrack,
    setRequestedTrack,
    diReadingSessions,
    diReadingError,
    diReadingActionBusy,
    diReadingStartingCount,
    diOpenReadingSession,
    diCloseReadingSession,
    activeDetail,
    activeSession,
    effectiveReadingDag,
    dagTurnById,
    selectedDocIds,
    focusPrompt,
    setFocusPrompt,
    handoffBanner,
    lastRetryAction,
    mobilePane,
    setMobilePane,
    pageJumpInput,
    setPageJumpInput,
    compareDocId,
    setCompareDocId,
    promotingTurnId,
    syncingTurnId,
    syncedTurnIds,
    syncError,
    compareSelectedTurnIds,
    dagDraft,
    setDagDraft,
    toggleCompareTurn,
    handleRunCompareTurns,
    handleSubmitDagDraft,
    handleFocusTurnCard,
    toggleDoc,
    handlePickFiles,
    handleDropFiles,
    handleStartSession,
    handleDeleteSession,
    handleJumpPage,
    handleAction,
    handlePromoteTurn,
    handleSyncTurnToChat,
  };
}
