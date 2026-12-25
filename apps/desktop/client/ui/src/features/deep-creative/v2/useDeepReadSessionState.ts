import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ReadingActionKind, ReadingDagTurn } from '@closure/shared-contracts';
import type { SessionTrackScope } from '@closure/shared-contracts/renderer';
import { isDualTrackHybridProject } from '../../agent-panel/SessionTrackControls';
import { buildReadingDagSubmitPayload } from './DeepCreativeTrackField';
import { useAppStore } from '../../../shared/store/appStore';
import { useMaterialsStore } from '../../../shared/store/materialsStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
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
  const [customDocInput, setCustomDocInput] = useState('');
  const [homeFocusPrompt, setHomeFocusPrompt] = useState(initialFocusPrompt ?? '');
  const [handoffBanner, setHandoffBanner] = useState<{ source: string; target: string } | null>(
    null,
  );
  const [lastRetryAction, setLastRetryAction] = useState<(() => Promise<void>) | null>(null);
  const [mobilePane, setMobilePane] = useState<'source' | 'notes'>('notes');
  const [promotingTurnId, setPromotingTurnId] = useState<string | null>(null);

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

  useEffect(() => setLastRetryAction(null), [diCurrentReadingId]);

  useEffect(() => {
    const applyHandoff = (payload: DeepCreativeHandoffPayload) => {
      if (payload.target !== 'deep_read_dag') return;
      consumeDeepCreativeHandoff(['deep_read_dag']);
      if (payload.materialId) {
        const matId = payload.materialId;
        setSelectedDocIds((prev) => (prev.includes(matId) ? prev : [...prev, matId]));
        setCustomDocInput(matId);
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
    setLastRetryAction(null);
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
    const docIds =
      selectedDocIds.length > 0
        ? selectedDocIds
        : customDocInput.trim()
          ? [customDocInput.trim()]
          : [];
    if (docIds.length === 0) return;
    const payload = {
      docIds: [...docIds],
      initialAction: 'overview' as const,
      focusPrompt: homeFocusPrompt.trim() || undefined,
      ...(isDualTrack ? { requestedTrack } : {}),
    };
    return runTracked(async () => {
      await diStartReading(payload);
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

  return {
    t,
    materials,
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
    customDocInput,
    setCustomDocInput,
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
    compareSelectedTurnIds,
    dagDraft,
    setDagDraft,
    toggleCompareTurn,
    handleRunCompareTurns,
    handleSubmitDagDraft,
    handleFocusTurnCard,
    toggleDoc,
    handleStartSession,
    handleDeleteSession,
    handleJumpPage,
    handleAction,
    handlePromoteTurn,
  };
}
