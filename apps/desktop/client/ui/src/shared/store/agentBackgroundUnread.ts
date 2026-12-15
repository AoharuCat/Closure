import type { Attachment } from '../types/attachment';
import { translate } from '../i18n/useI18n';
import {
  isChainLeaseId,
  isPrimaryListableSession,
  normalizeProjectPathForCompare,
} from './projectRunBusy';
import { useToastStore } from './toastStore';

export type UnreadSessionReplyKind = 'done' | 'error';
export type UnreadSessionReply = {
  kind: UnreadSessionReplyKind;
  sessionTitle?: string;
  at: number;
};
export type SessionInputDraft = { text: string; attachments: Attachment[] };
type UnreadMap = Record<string, UnreadSessionReply>;
type DraftMap = Record<string, SessionInputDraft>;

export const DRAFT_SESSION_SLOT = '__draft__';
export const INPUT_DRAFT_MAX_ENTRIES = 40;
export const BACKGROUND_REPLY_TOAST_COOLDOWN_MS = 5000;

const recentBackgroundToasts = new Map<string, { kind: UnreadSessionReplyKind; at: number }>();

export function clearBackgroundToastThrottle(sessionId?: string): void {
  if (sessionId === undefined) recentBackgroundToasts.clear();
  else recentBackgroundToasts.delete(sessionId);
}

export function isBackgroundNotifiableSession(opts: {
  sessionId: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  runStateRole?: 'primary' | 'child' | 'fork';
  isBgChild?: boolean;
  sessionMeta?: { sessionRole?: 'primary' | 'child' | 'fork' | null; agentName?: string };
}): boolean {
  if (opts.sessionRole === 'child' || opts.runStateRole === 'child' || opts.isBgChild) return false;
  if (isChainLeaseId(opts.sessionId)) return false;
  if (opts.sessionMeta && !isPrimaryListableSession(opts.sessionMeta)) return false;
  return true;
}

export function upsertUnreadReply(
  map: UnreadMap,
  sessionId: string,
  kind: UnreadSessionReplyKind,
  sessionTitle?: string,
  now: number = Date.now(),
): UnreadMap {
  const resolvedTitle = sessionTitle?.trim() || map[sessionId]?.sessionTitle;
  return {
    ...map,
    [sessionId]: { kind, ...(resolvedTitle ? { sessionTitle: resolvedTitle } : {}), at: now },
  };
}

export function omitUnreadReply(map: UnreadMap, sessionId: string): UnreadMap {
  if (!(sessionId in map)) return map;
  const next = { ...map };
  delete next[sessionId];
  return next;
}

export function showBackgroundSessionReplyToast(opts: {
  sessionId: string;
  kind: UnreadSessionReplyKind;
  sessionTitle?: string;
  locale: string;
  onJump?: (sessionId: string) => void;
  now?: number;
}): boolean {
  const now = opts.now ?? Date.now();
  const prev = recentBackgroundToasts.get(opts.sessionId);
  if (prev && prev.kind === opts.kind && now - prev.at < BACKGROUND_REPLY_TOAST_COOLDOWN_MS) {
    return false;
  }
  recentBackgroundToasts.set(opts.sessionId, { kind: opts.kind, at: now });

  const title = opts.sessionTitle?.trim() || translate(opts.locale, 'agent.untitledSession');
  const message = translate(
    opts.locale,
    opts.kind === 'error' ? 'agent.bgSessionErrorToast' : 'agent.bgSessionReplyToast',
    { title },
  );
  useToastStore.getState().showToast(
    message,
    opts.kind === 'error' ? 'error' : 'info',
    6000,
    opts.onJump
      ? {
          label: translate(opts.locale, 'agent.bgSessionSwitchBack'),
          onClick: () => opts.onJump?.(opts.sessionId),
        }
      : undefined,
  );
  return true;
}

export function makeSessionInputDraftKey(
  projectPath: string | undefined | null,
  sessionId: string | undefined | null,
): string {
  return `${projectPath ? normalizeProjectPathForCompare(projectPath) : ''}::${sessionId ?? DRAFT_SESSION_SLOT}`;
}
export function filterSelfSessionAttachments(
  attachments: readonly Attachment[],
  sessionId: string | null | undefined,
): Attachment[] {
  return sessionId
    ? attachments.filter((a) => !(a.type === 'session' && a.id === sessionId))
    : [...attachments];
}

export function pruneSessionInputDrafts(
  drafts: DraftMap,
  maxEntries: number = INPUT_DRAFT_MAX_ENTRIES,
): DraftMap {
  const keys = Object.keys(drafts);
  if (keys.length <= maxEntries) return drafts;
  const next: DraftMap = {};
  for (const key of keys.slice(keys.length - maxEntries)) next[key] = drafts[key];
  return next;
}

export function upsertSessionInputDraft(
  drafts: DraftMap,
  key: string,
  draft: SessionInputDraft,
  maxEntries: number = INPUT_DRAFT_MAX_ENTRIES,
): DraftMap {
  if (draft.text.length === 0 && draft.attachments.length === 0)
    return omitSessionInputDraft(drafts, key);
  const next: DraftMap = {};
  for (const [k, v] of Object.entries(drafts)) {
    if (k !== key) next[k] = v;
  }
  next[key] = { text: draft.text, attachments: [...draft.attachments] };
  return pruneSessionInputDrafts(next, maxEntries);
}

export function omitSessionInputDraft(drafts: DraftMap, key: string): DraftMap {
  if (!(key in drafts)) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}

export function omitSessionInputDraftsForSession(drafts: DraftMap, sessionId: string): DraftMap {
  return omitSessionInputDraftsByPredicate(drafts, (key) => key.endsWith(`::${sessionId}`));
}

export function omitSessionInputDraftsForProject(drafts: DraftMap, projectPath: string): DraftMap {
  const prefix = `${normalizeProjectPathForCompare(projectPath)}::`;
  return omitSessionInputDraftsByPredicate(drafts, (key) => key.startsWith(prefix));
}

function omitSessionInputDraftsByPredicate(
  drafts: DraftMap,
  shouldOmit: (key: string) => boolean,
): DraftMap {
  let changed = false;
  const next: DraftMap = {};
  for (const [k, v] of Object.entries(drafts)) {
    if (shouldOmit(k)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : drafts;
}

export function syncSessionDraftAttachments(
  drafts: DraftMap,
  projectPath: string | undefined | null,
  sessionId: string | null | undefined,
  attachments: Attachment[],
): DraftMap {
  const key = makeSessionInputDraftKey(projectPath, sessionId);
  return upsertSessionInputDraft(drafts, key, { text: drafts[key]?.text ?? '', attachments });
}

export function transitionSessionDraftSlot(opts: {
  drafts: DraftMap;
  prevKey: string;
  nextKey: string;
  prevAttachments: Attachment[];
  prevText?: string;
  nextSessionId: string | null;
  clearOnSameKey?: boolean;
}): {
  inputDraftsBySessionKey: DraftMap;
  pendingAttachments: Attachment[];
  changedSlot: boolean;
} {
  const { drafts, prevKey, nextKey, prevAttachments, prevText, nextSessionId, clearOnSameKey } =
    opts;
  if (prevKey === nextKey) {
    if (clearOnSameKey) {
      return {
        inputDraftsBySessionKey: omitSessionInputDraft(drafts, nextKey),
        pendingAttachments: [],
        changedSlot: true,
      };
    }
    return {
      inputDraftsBySessionKey: drafts,
      pendingAttachments: filterSelfSessionAttachments(prevAttachments, nextSessionId),
      changedSlot: false,
    };
  }
  const withPrev = upsertSessionInputDraft(drafts, prevKey, {
    text: prevText !== undefined ? prevText : (drafts[prevKey]?.text ?? ''),
    attachments: prevAttachments,
  });
  const restoredRaw = withPrev[nextKey];
  const pendingAttachments = filterSelfSessionAttachments(
    restoredRaw?.attachments ?? [],
    nextSessionId,
  );
  const inputDraftsBySessionKey =
    restoredRaw && pendingAttachments.length !== restoredRaw.attachments.length
      ? upsertSessionInputDraft(withPrev, nextKey, {
          text: restoredRaw.text,
          attachments: pendingAttachments,
        })
      : withPrev;
  return { inputDraftsBySessionKey, pendingAttachments, changedSlot: true };
}

export function migrateLocalDraftSlotToSession(
  state: { inputDraftsBySessionKey: DraftMap; pendingAttachments: Attachment[] },
  projectPath: string,
  sessionId: string,
): {
  inputDraftsBySessionKey: DraftMap;
  pendingAttachments: Attachment[];
  activeDraftSlotKey: string;
} {
  const { inputDraftsBySessionKey: drafts, pendingAttachments } = state;
  const draftKey = makeSessionInputDraftKey(projectPath, null);
  const nextKey = makeSessionInputDraftKey(projectPath, sessionId);
  const existingDraft = drafts[draftKey];
  const carriedText = existingDraft?.text ?? '';
  const carriedAttachments =
    pendingAttachments.length > 0 ? pendingAttachments : (existingDraft?.attachments ?? []);
  const inputDraftsBySessionKey =
    carriedText.length > 0 || carriedAttachments.length > 0
      ? upsertSessionInputDraft(omitSessionInputDraft(drafts, draftKey), nextKey, {
          text: carriedText,
          attachments: carriedAttachments,
        })
      : drafts;
  return {
    inputDraftsBySessionKey,
    pendingAttachments: carriedAttachments,
    activeDraftSlotKey: nextKey,
  };
}

export function appendDeepInquiryRunIdAnchor(
  prompt: string | undefined,
  runId: string | undefined,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const base = prompt?.trim() ?? '';
  const trimmedRunId = runId?.trim() ?? '';
  if (!trimmedRunId || base.includes(trimmedRunId)) return base;
  const anchor = t('agentPanorama.focusStrip.runIdAnchor', { runId: trimmedRunId });
  return base ? `${base} ${anchor}` : anchor;
}
