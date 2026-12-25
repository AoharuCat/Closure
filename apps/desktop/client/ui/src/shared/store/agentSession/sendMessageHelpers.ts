import type { Attachment } from '../../types/attachment';
import type { AgentMessage } from '../../api/agent';
import { translate } from '../../i18n/useI18n';
import { omitSessionRetryKey } from '../agentModelRetry';
import { purgeSessionStreams } from '../agentStreamBuffer';
import { endSessionRunPhase } from '../agentRunPhaseTracker';
import { syncSessionDraftAttachments } from '../agentBackgroundUnread';
import type { AgentSessionCoordinator, InboxUploadEntry } from './types';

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
