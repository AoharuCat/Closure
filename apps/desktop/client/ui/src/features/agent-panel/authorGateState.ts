import type { EscalateFindingsEntry } from '../../shared/store/chainTimeline';

export type AuthorGateStateView = {
  agentSessionId?: string | null;
  selectedChainSessionId?: string | null;
  pendingQuestionsBySession?: Readonly<Record<string, readonly unknown[] | undefined>>;
  pendingToolConfirmBySession?: Readonly<Record<string, unknown>>;
  escalateFindingsBySession?: Readonly<Record<string, EscalateFindingsEntry | undefined>>;
  chainRunBySession?: Readonly<Record<string, { status?: string; runId?: string } | undefined>>;
  agentRunStates?: Readonly<Record<string, { phase?: string } | undefined>>;
};

/**
 * True when `sessionId` has an active, unresolved escalate finding entry whose run
 * is not completed/aborted/superseded and whose Leader agent turn is not actively running.
 */
function hasActiveEscalateFinding(
  state: AuthorGateStateView,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false;
  const entry = state.escalateFindingsBySession?.[sessionId];
  if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) return false;
  if (state.agentRunStates?.[sessionId]?.phase === 'running') return false;
  const chainRun = state.chainRunBySession?.[sessionId];
  if (chainRun?.status !== 'paused') return false;
  if (Boolean(chainRun.runId) && Boolean(entry.runId) && chainRun.runId !== entry.runId) {
    return false;
  }
  return true;
}

export function selectComposerAuthorGate(
  state: AuthorGateStateView,
  execPrefix: string,
): { hasPendingQuestion: boolean; hasActiveEscalate: boolean } {
  const sid = state.agentSessionId;
  const hasPendingQuestion = sid
    ? (state.pendingQuestionsBySession?.[sid]?.some(
        (q) =>
          typeof (q as { questionId?: unknown })?.questionId !== 'string' ||
          !(q as { questionId: string }).questionId.startsWith(execPrefix),
      ) ?? false)
    : false;
  return { hasPendingQuestion, hasActiveEscalate: hasActiveEscalateFinding(state, sid) };
}

/**
 * Counts distinct sessions waiting on the author (pending question, tool confirmation,
 * or active unresolved escalate finding). Deduplicated per session so a session with
 * multiple gates is never double-counted.
 */
export function countAwaitingAuthorSessions(state: AuthorGateStateView): number {
  const candidates = new Set<string>();
  if (state.agentSessionId) candidates.add(state.agentSessionId);
  if (state.selectedChainSessionId) candidates.add(state.selectedChainSessionId);
  let count = 0;
  for (const sid of candidates) {
    const hasQuestion = (state.pendingQuestionsBySession?.[sid]?.length ?? 0) > 0;
    const hasToolConfirm = Boolean(state.pendingToolConfirmBySession?.[sid]);
    const hasEscalate = hasActiveEscalateFinding(state, sid);
    if (hasQuestion || hasToolConfirm || hasEscalate) count += 1;
  }
  return count;
}
