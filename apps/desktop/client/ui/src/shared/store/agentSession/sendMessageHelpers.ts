import type { Attachment } from '../../types/attachment';
import { abortAgentRun, type AgentMessage, type InterruptedWorkItem } from '../../api/agent';
import { translate } from '../../i18n/useI18n';
import { omitUnreadReply } from '../agentBackgroundUnread';
import { omitSessionRetryKey } from '../agentModelRetry';
import { purgeSessionStreams } from '../agentStreamBuffer';
import { endSessionRunPhase } from '../agentRunPhaseTracker';
import { syncSessionDraftAttachments } from '../agentBackgroundUnread';
import { sameProjectPath } from '../projectRunBusy';
import type { AgentRunState } from '../agentEvents';
import {
  clearPreTurnStaleChain,
  hasOnlyRecoveredPendingQuestions,
  type PendingQuestionLike,
} from '../agentSessionHelpers';
import type { AgentSessionCoordinator, AgentSessionDeps, InboxUploadEntry } from './types';

export const ABORT_CONVERGE_TIMEOUT_MS = 1500;

export function isRetryableChainStatus(status: string | undefined): boolean {
  return status === 'error' || status === 'aborted' || status === 'interrupted';
}

export function stripImagePreviewBytes(attachments: Attachment[]): Attachment[] {
  return attachments.map((reference) => {
    if (reference.type !== 'image') return reference;
    // Reuse the exact persisted pointer/hash; preview bytes never enter IPC.
    return {
      type: reference.type,
      id: reference.id,
      label: reference.label,
      path: reference.path,
      b64hash: reference.b64hash,
    };
  });
}

export function buildOptimisticReferences(
  attachments: Attachment[],
  uploadStates: Record<string, InboxUploadEntry>,
): Attachment[] | undefined {
  if (attachments.length === 0) return undefined;
  return attachments.map((a) => {
    if (a.type !== 'image') return a;
    const thumb = uploadStates[a.id]?.thumbDataUrl;
    return thumb ? { ...a, dataUrl: thumb } : a;
  });
}

export function handleRecallRejectedSend(args: {
  coord: AgentSessionCoordinator;
  sid: string;
  myGen: number;
  projectPath: string;
  isCurrentScope: () => boolean;
  sendIntentToken: number;
  userMsg: AgentMessage;
  content: string;
  attachments: Attachment[];
  initialUploadStates: Record<string, InboxUploadEntry>;
}): void {
  const {
    coord,
    sid,
    myGen,
    projectPath,
    isCurrentScope,
    sendIntentToken,
    userMsg,
    content,
    attachments,
    initialUploadStates,
  } = args;
  const { get, set } = coord;
  if (
    coord.sessionRunGeneration.get(sid) === myGen &&
    get().agentRunStates[sid]?.phase === 'running'
  ) {
    get().setAgentRunState(sid, { phase: 'idle', activity: undefined });
    endSessionRunPhase(sid);
  }
  if (
    !isCurrentScope() ||
    get().agentSessionId !== sid ||
    coord.autoResumeToken !== sendIntentToken ||
    get().sessionSwitching
  ) {
    return;
  }
  const uncommitted = get().agentMessages.some(
    (message) =>
      message.id === userMsg.id &&
      message.role === 'user' &&
      !message.nativeEntryId &&
      message.content === userMsg.content,
  );
  if (!uncommitted) {
    set({
      activeSessionRunning: false,
      agentError: translate(get().resolvedLocale ?? 'zh-CN', 'workbench.recall.sendUnknown'),
    });
    return;
  }
  set((current) => {
    const restoredAttachments = [
      ...current.pendingAttachments,
      ...attachments.filter(
        (attachment) =>
          !current.pendingAttachments.some(
            (newer) => newer.id === attachment.id && newer.type === attachment.type,
          ),
      ),
    ];
    return {
      activeSessionRunning: false,
      agentError: translate(current.resolvedLocale ?? 'zh-CN', 'workbench.recall.sendRejected'),
      agentMessages: current.agentMessages.filter(
        (message) =>
          !(
            message.id === userMsg.id &&
            message.role === 'user' &&
            !message.nativeEntryId &&
            message.content === userMsg.content
          ),
      ),
      pendingAttachments: restoredAttachments,
      attachmentUploadStates: {
        ...initialUploadStates,
        ...current.attachmentUploadStates,
      },
      inputDraftsBySessionKey: syncSessionDraftAttachments(
        current.inputDraftsBySessionKey,
        projectPath,
        sid,
        restoredAttachments,
      ),
    };
  });
  const recovery = get() as unknown as {
    presetDraft?: (text: string) => void;
    draftPreset?: string | null;
  };
  recovery.presetDraft?.(recovery.draftPreset ? `${recovery.draftPreset}\n${content}` : content);
}

export function rollbackRejectedSend(args: {
  coord: AgentSessionCoordinator;
  sid: string;
  projectPath: string;
  userMsg: AgentMessage;
  content: string;
  attachments: Attachment[];
  initialUploadStates: Record<string, InboxUploadEntry>;
  keepSessionRunning: boolean;
  isRetryOrResume: boolean;
  keepComposer: boolean;
}): void {
  const {
    coord,
    sid,
    projectPath,
    userMsg,
    content,
    attachments,
    initialUploadStates,
    keepSessionRunning,
    isRetryOrResume,
    keepComposer,
  } = args;
  const { get, set } = coord;
  if (get().agentSessionId !== sid) return;
  set((current) => {
    const restoredAttachments = [
      ...current.pendingAttachments,
      ...attachments.filter(
        (attachment) =>
          !current.pendingAttachments.some(
            (newer) => newer.id === attachment.id && newer.type === attachment.type,
          ),
      ),
    ];
    return {
      activeSessionRunning: keepSessionRunning ? current.activeSessionRunning : false,
      ...(isRetryOrResume
        ? {}
        : {
            agentMessages: current.agentMessages.filter(
              (message) =>
                !(
                  message.id === userMsg.id &&
                  message.role === 'user' &&
                  !message.nativeEntryId &&
                  message.content === userMsg.content
                ),
            ),
          }),
      ...(keepComposer
        ? {}
        : {
            pendingAttachments: restoredAttachments,
            attachmentUploadStates: {
              ...initialUploadStates,
              ...current.attachmentUploadStates,
            },
            inputDraftsBySessionKey: syncSessionDraftAttachments(
              current.inputDraftsBySessionKey,
              projectPath,
              sid,
              restoredAttachments,
            ),
          }),
    };
  });
  if (!keepComposer && !get().sessionSwitching) {
    const recovery = get() as unknown as {
      presetDraft?: (text: string) => void;
      draftPreset?: string | null;
    };
    recovery.presetDraft?.(recovery.draftPreset ? `${recovery.draftPreset}\n${content}` : content);
  }
}

export function settleSendInvoke(args: {
  coord: AgentSessionCoordinator;
  sid: string;
  myGen: number;
  isCurrentScope: () => boolean;
  isErr: boolean;
  errMsg?: string;
}): void {
  const { coord, sid, myGen, isCurrentScope, isErr, errMsg } = args;
  const { get, set } = coord;
  if (coord.sessionRunGeneration.get(sid) !== myGen) return;
  endSessionRunPhase(sid);
  if (get().agentRunStates[sid]?.phase === 'running' || isErr) {
    get().setAgentRunState(sid, { phase: isErr ? 'error' : 'idle', activity: undefined });
  }
  purgeSessionStreams({ getState: get, setState: set }, sid);
  set((s) => {
    const nextRetry = omitSessionRetryKey(s.modelRetryBySession, sid);
    const nextPreTurn = clearPreTurnStaleChain(s.preTurnStaleChainBySession, sid);
    const clearTool = s.toolPhase?.sid === sid ? { toolPhase: undefined } : {};
    const viewPatch =
      isCurrentScope() && s.agentSessionId === sid
        ? {
            activeSessionRunning: false,
            ...(isErr
              ? {
                  agentSessionStatus: 'error',
                  agentError: s.agentError ?? errMsg ?? 'error',
                }
              : {}),
          }
        : {};
    return {
      ...(nextRetry ? { modelRetryBySession: nextRetry } : {}),
      ...(nextPreTurn !== s.preTurnStaleChainBySession
        ? { preTurnStaleChainBySession: nextPreTurn ?? {} }
        : {}),
      ...clearTool,
      ...viewPatch,
    };
  });
}

export async function waitForPendingAbortConvergence(
  coord: AgentSessionCoordinator,
  existingSid: string,
  sendIntentToken: number,
  isCurrentScope: () => boolean,
): Promise<boolean> {
  const pendingAbort = coord.abortingSessionPromises.get(existingSid);
  if (!pendingAbort) return true;
  const preGen = coord.bumpSessionRunGeneration(existingSid);
  coord.convergingAbortSendSessions.add(existingSid);
  let convergeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pendingAbort,
      new Promise<void>((resolve) => {
        convergeTimer = setTimeout(resolve, ABORT_CONVERGE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (convergeTimer !== undefined) clearTimeout(convergeTimer);
    coord.convergingAbortSendSessions.delete(existingSid);
  }
  return (
    isCurrentScope() &&
    coord.autoResumeToken === sendIntentToken &&
    coord.sessionRunGeneration.get(existingSid) === preGen &&
    coord.get().agentSessionId === existingSid &&
    !coord.get().activeSessionRunning &&
    !coord.get().sessionSwitching &&
    !coord.get().agentViewReadonly
  );
}

/**
 * Returns another non-child session actively running in the same project.
 * Skips restart-recovered questions, explicitly aborted/settled sessions, paused chains,
 * and non-running background task entries to stay aligned with live backend run locks.
 */
export function findOtherBusyProjectRun(
  state: {
    agentRunStates: Record<string, AgentRunState>;
    pendingQuestionsBySession?: Record<string, ReadonlyArray<PendingQuestionLike> | undefined>;
    chainRunBySession?: Record<string, { status: string; updatedAt?: number } | undefined>;
    runOutcomeBySession?: Record<string, string | undefined>;
    bgTasksByChildSession?: Record<string, { status: string; updatedAt?: number } | undefined>;
  },
  projectPath: string,
  excludeSessionId: string | null,
): AgentRunState | undefined {
  return Object.values(state.agentRunStates).find((r) => {
    if (r.phase !== 'running' || r.sessionRole === 'child' || r.sessionId === excludeSessionId) {
      return false;
    }
    if (r.projectPath !== undefined && !sameProjectPath(r.projectPath, projectPath)) return false;
    const outcome = state.runOutcomeBySession?.[r.sessionId];
    if (outcome === 'aborted') return false;
    const pending = state.pendingQuestionsBySession?.[r.sessionId];
    if (Array.isArray(pending) && pending.length > 0) {
      return !hasOnlyRecoveredPendingQuestions(pending);
    }
    const chain = state.chainRunBySession?.[r.sessionId];
    if (
      chain?.status === 'paused' &&
      typeof chain.updatedAt === 'number' &&
      typeof r.updatedAt === 'number' &&
      chain.updatedAt >= r.updatedAt
    ) {
      return false;
    }
    const bgTask = state.bgTasksByChildSession?.[r.sessionId];
    if (bgTask !== undefined && bgTask.status !== 'running') return false;
    return true;
  });
}

export function buildCancelSessionPatch(
  s: AgentSessionDeps,
  sid: string,
  settleMsg: (m: AgentMessage) => AgentMessage,
): Partial<AgentSessionDeps> {
  const nextRetry = omitSessionRetryKey(s.modelRetryBySession, sid);
  const nextPreTurn = clearPreTurnStaleChain(s.preTurnStaleChainBySession, sid);
  const nextUnread = omitUnreadReply(s.unreadReplyBySession, sid);
  const nextInterrupted = s.interruptedWorkItems.filter(
    (item) => item.sessionId !== sid && item.id !== sid,
  );
  const curChain = s.chainRunBySession[sid];
  const shouldAbortChain =
    curChain !== undefined &&
    (curChain.status === 'running' ||
      curChain.status === 'paused' ||
      curChain.status === 'interrupted');
  const curBg = s.bgTasksByChildSession[sid];
  const shouldAbortBg =
    curBg !== undefined && (curBg.status === 'running' || curBg.status === 'interrupted');
  const now = Date.now();
  return {
    abortingSessionIds: { ...s.abortingSessionIds, [sid]: true },
    runOutcomeBySession: { ...s.runOutcomeBySession, [sid]: 'aborted' },
    agentSessionStatus: 'aborted',
    activeSessionRunning: false,
    agentMessages: s.agentMessages.map(settleMsg),
    ...(nextRetry ? { modelRetryBySession: nextRetry } : {}),
    ...(nextPreTurn !== s.preTurnStaleChainBySession
      ? { preTurnStaleChainBySession: nextPreTurn ?? {} }
      : {}),
    ...(nextUnread !== s.unreadReplyBySession ? { unreadReplyBySession: nextUnread } : {}),
    ...(nextInterrupted.length !== s.interruptedWorkItems.length
      ? { interruptedWorkItems: nextInterrupted }
      : {}),
    ...(shouldAbortChain
      ? {
          chainRunBySession: {
            ...s.chainRunBySession,
            [sid]: {
              ...curChain,
              status: 'aborted',
              streaming: false,
              preparingLabel: undefined,
              updatedAt: now,
            },
          },
        }
      : {}),
    ...(shouldAbortBg
      ? {
          bgTasksByChildSession: {
            ...s.bgTasksByChildSession,
            [sid]: { ...curBg, status: 'aborted', updatedAt: now },
          },
        }
      : {}),
  };
}

/** Excludes explicitly user-stopped or already-finalized chapter items from interrupted UI banners. */
export function filterVisibleInterruptedItems<
  T extends Pick<InterruptedWorkItem, 'id' | 'kind' | 'projectPath' | 'sessionId' | 'chapterId'>,
>(
  items: readonly T[],
  projectPath: string,
  runOutcomeBySession: Record<string, string | undefined> | undefined,
  chainRunBySession: Record<string, { status: string } | undefined> | undefined,
  novelChapters: ReadonlyArray<{ id: string; status?: string }>,
): T[] {
  return items.filter((item) => {
    if (!item?.projectPath || !sameProjectPath(item.projectPath, projectPath)) return false;
    const isTurn = item.kind === 'dialogue-turn' || (item.kind as string) === 'session_turn';
    const isChain = item.kind === 'chapter-chain' || (item.kind as string) === 'chapter_chain';
    const sid = item.sessionId ?? (isTurn ? item.id : undefined);
    if (sid) {
      if (runOutcomeBySession?.[sid] === 'aborted') return false;
      const chainStatus = chainRunBySession?.[sid]?.status;
      if (chainStatus === 'aborted' || chainStatus === 'completed') return false;
    }
    if (isChain && item.chapterId) {
      const ch = novelChapters.find((c) => c.id === item.chapterId);
      if (ch?.status === 'final') return false;
    }
    return true;
  });
}

/** Optimistically clears a stopped session or bg child task from local store state before invoking abort IPC. */
export function stopSessionOptimistic<
  S extends Pick<
    AgentSessionDeps,
    'bgTasksByChildSession' | 'chainRunBySession' | 'interruptedWorkItems' | 'runOutcomeBySession'
  >,
>(
  getState: () => {
    setAgentRunState: (sid: string, patch: { phase: 'idle'; activity: undefined }) => void;
    clearSessionPending: (sid: string) => void;
  },
  setState: (updater: (prev: S) => Partial<S>) => void,
  targetSid: string,
  taskId?: string,
): void {
  const st = getState();
  st.setAgentRunState(targetSid, { phase: 'idle', activity: undefined });
  st.clearSessionPending(targetSid);
  setState((prev) => {
    const curBg = prev.bgTasksByChildSession[targetSid];
    const curChain = prev.chainRunBySession[targetSid];
    const nextInterrupted = prev.interruptedWorkItems.filter(
      (item) => item.sessionId !== targetSid && item.id !== targetSid && item.id !== taskId,
    );
    const patch: Record<string, unknown> = {
      runOutcomeBySession: { ...prev.runOutcomeBySession, [targetSid]: 'aborted' },
    };
    if (curBg) {
      patch.bgTasksByChildSession = {
        ...prev.bgTasksByChildSession,
        [targetSid]: { ...curBg, status: 'aborted', updatedAt: Date.now() },
      };
    }
    if (curChain && curChain.status === 'running') {
      patch.chainRunBySession = {
        ...prev.chainRunBySession,
        [targetSid]: { ...curChain, status: 'aborted', streaming: false, updatedAt: Date.now() },
      };
    }
    if (nextInterrupted.length !== prev.interruptedWorkItems.length) {
      patch.interruptedWorkItems = nextInterrupted;
    }
    return patch as Partial<S>;
  });
  void abortAgentRun(targetSid).catch(() => {});
}
