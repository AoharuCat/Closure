import type { RuntimeIncidentCardPayload } from '@closure/shared-contracts';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { isSessionChatIncidentCard } from '../../shared/store/sessionChatIncidentCards';
import { stripInternalChainNodePrefix } from '../../shared/utils/chainErrorDisplay';

export interface InlineChainRunSnapshot {
  sessionId?: string | null;
  runId?: string | null;
  status: string;
  errorMessage?: string | null;
  resumable?: boolean;
  completedNodeCount?: number;
  completedNodes?: readonly string[];
  partialDraftSaved?: boolean;
  draftText?: string;
  streamText?: string;
}

const RESUME_ERROR_VISIBLE_STATUSES = new Set(['error', 'aborted', 'interrupted']);
const CHAIN_ERROR_WRAPPER_PREFIX_RE =
  /^\s*(?:chapter chain failed|model request admission denied|admission-authority\s*\([^)]*\))\s*[:：]\s*/i;

function normalizeChainErrorText(text: string | null | undefined): string {
  if (!text) return '';
  let out = stripInternalChainNodePrefix(text).trim();
  for (let i = 0; i < 4; i += 1) {
    const inner = stripInternalChainNodePrefix(
      out.replace(CHAIN_ERROR_WRAPPER_PREFIX_RE, ''),
    ).trim();
    if (!inner || inner === out) break;
    out = inner;
  }
  return out.replace(/\s+/g, ' ').toLowerCase();
}

function isSameNormalizedChainError(a: string, b: string): boolean {
  return Boolean(a && b && a === b);
}

function hasVisibleChainResumeError(
  chainRun: InlineChainRunSnapshot | null | undefined,
  resumeNorm: string,
): boolean {
  return Boolean(chainRun && RESUME_ERROR_VISIBLE_STATUSES.has(chainRun.status) && resumeNorm);
}

/**
 * Returns true when a runtime incident card duplicates the error already shown
 * by the inline `ChainRunCard` (either the run's own error or its resume error).
 */
export function isDuplicateChainErrorIncident(
  card: RuntimeIncidentCardPayload,
  chainRun: InlineChainRunSnapshot | null | undefined,
  activeSessionId: string | null | undefined,
  resumeErrorMessage?: string | null,
): boolean {
  if (card.subsystem !== 'chapter-chain' && card.subsystem !== 'chapter-chain-resume') return false;
  if (!chainRun) return false;
  const ownerSid = chainRun.sessionId ?? activeSessionId ?? null;
  if (card.sessionId && (!ownerSid || card.sessionId !== ownerSid)) return false;
  const cardNorm = normalizeChainErrorText(card.summary);
  const resumeNorm = normalizeChainErrorText(resumeErrorMessage);
  if (card.runId && chainRun.runId && card.runId !== chainRun.runId) return false;
  if (
    hasVisibleChainResumeError(chainRun, resumeNorm) &&
    isSameNormalizedChainError(cardNorm, resumeNorm)
  ) {
    return true;
  }
  if (chainRun.status !== 'error') return false;
  if (card.runId && chainRun.runId) return card.runId === chainRun.runId;
  const runNorm = normalizeChainErrorText(chainRun.errorMessage);
  return isSameNormalizedChainError(cardNorm, runNorm);
}

/**
 * Returns true when the session tail error banner repeats the exact normalized
 * error already displayed inside the inline `ChainRunCard`.
 */
export function isDuplicateChainTailError(params: {
  error: string | null;
  isBrokenCheckpointError: boolean;
  chainRun: InlineChainRunSnapshot | null | undefined;
  resumeErrorMessage?: string | null;
}): boolean {
  const { error, isBrokenCheckpointError, chainRun, resumeErrorMessage } = params;
  if (isBrokenCheckpointError) return false;
  const tailNorm = normalizeChainErrorText(error);
  if (!tailNorm) return false;
  const chainErrNorm = normalizeChainErrorText(chainRun?.errorMessage);
  const resumeErrNorm = normalizeChainErrorText(resumeErrorMessage);
  return (
    (chainRun?.status === 'error' && isSameNormalizedChainError(tailNorm, chainErrNorm)) ||
    (hasVisibleChainResumeError(chainRun, resumeErrNorm) &&
      isSameNormalizedChainError(tailNorm, resumeErrNorm))
  );
}

/** Partitions runtime incidents into visible cards vs cards superseded by inline banners/chain cards. */
export function partitionAttentionIncidents(params: {
  runtimeIncidentCards: readonly RuntimeIncidentCardPayload[];
  sessionId?: string | null;
  projectPath?: string;
  generating: boolean;
  hasSessionTailError: boolean;
  chainRun: InlineChainRunSnapshot | null | undefined;
  resumeErrorMessage?: string | null;
}): { visibleIncidents: RuntimeIncidentCardPayload[]; excludedIncidentIds: Set<string> } {
  const {
    runtimeIncidentCards,
    sessionId,
    projectPath,
    generating,
    hasSessionTailError,
    chainRun,
    resumeErrorMessage,
  } = params;
  const kept: RuntimeIncidentCardPayload[] = [];
  const excluded = new Set<string>();
  for (const c of runtimeIncidentCards) {
    const sameSession =
      (!c.sessionId || !sessionId || c.sessionId === sessionId) &&
      (!c.projectPath || !projectPath || sameProjectPath(c.projectPath, projectPath));
    if (!sameSession) continue;
    if (
      (generating || hasSessionTailError) &&
      isSessionChatIncidentCard(c, sessionId, projectPath)
    ) {
      excluded.add(c.incidentId);
      continue;
    }
    if (isDuplicateChainErrorIncident(c, chainRun, sessionId, resumeErrorMessage)) {
      excluded.add(c.incidentId);
      continue;
    }
    kept.push(c);
  }
  return { visibleIncidents: kept, excludedIncidentIds: excluded };
}
