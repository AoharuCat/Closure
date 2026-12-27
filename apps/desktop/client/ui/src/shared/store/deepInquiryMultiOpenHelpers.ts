import type {
  DeepInquiryRunSummary,
  DeepReadingSessionSummary,
  DeleteDeepReadingSessionResult,
  SteerIntentKind,
} from '@closure/shared-contracts';
import { callDesktopFallback, toDesktopErrorMessage } from '../api/callDesktop';
import { isDeepInquiryRunArchived } from '../api/deepInquiryApi';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import { readTypedStorage, writeTypedStorage } from './storage';

export const DI_PROPOSAL_STATES_STORAGE_KEY = 'closure:di-proposal-states:v1';
export const DI_OPEN_TABS_STORAGE_PREFIX = 'closure:di-open-tabs:v1:';
export const DI_STREAMING_SNAPSHOT_PREFIX = 'closure:di-streaming-snapshot:v1:';
export const DI_SHADOW_BRANCH_SLOT_CAP = 3;

const MAX_PERSISTED_PROPOSAL_STATES = 300;
const MAX_OPEN_TABS_PER_KIND = 12;
const MAX_PERSISTED_STREAM_CHARS = 120_000;

export type ProposalUiState = {
  status: 'idle' | 'starting' | 'started' | 'dismissed';
  runId?: string;
  readingSessionId?: string;
  error?: string;
};

export interface DeepInquiryProposalKeyInput {
  projectPath?: string | null;
  sessionId?: string | null;
  messageId?: string | null;
  proposalId: string;
}

export function buildDeepInquiryProposalKey(input: DeepInquiryProposalKeyInput): string {
  const proposalId = input.proposalId.trim();
  const projectKey = normalizeProjectPathForCompare(input.projectPath ?? '');
  const sessionKey = (input.sessionId ?? '').trim();
  const messageKey = (input.messageId ?? '').trim();
  if (!projectKey && !sessionKey && !messageKey) return proposalId;
  return `v1|${encodeURIComponent(projectKey)}|${encodeURIComponent(sessionKey)}|${encodeURIComponent(messageKey)}|${encodeURIComponent(proposalId)}`;
}

type PersistedProposalEntry = {
  status: 'dismissed' | 'started';
  runId?: string;
  readingSessionId?: string;
  updatedAt: number;
};

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

const pickProposalRefs = (
  status: 'dismissed' | 'started',
  rec: { runId?: unknown; readingSessionId?: unknown },
) => {
  if (status !== 'started') return {};
  const runId = nonEmpty(rec.runId);
  const readingSessionId = nonEmpty(rec.readingSessionId);
  return { ...(runId ? { runId } : {}), ...(readingSessionId ? { readingSessionId } : {}) };
};

function readPersistedProposalRecord(): Record<string, PersistedProposalEntry> {
  try {
    const raw = readTypedStorage(DI_PROPOSAL_STATES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PersistedProposalEntry> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      if (rec.status !== 'dismissed' && rec.status !== 'started') continue;
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      out[key] = { status: rec.status, ...pickProposalRefs(rec.status, rec), updatedAt };
    }
    return out;
  } catch {
    return {};
  }
}

export function readPersistedProposalStates(): Record<string, ProposalUiState> {
  const out: Record<string, ProposalUiState> = {};
  for (const [k, e] of Object.entries(readPersistedProposalRecord())) {
    out[k] = { status: e.status, ...pickProposalRefs(e.status, e) };
  }
  return out;
}

export function writePersistedProposalState(key: string, next: ProposalUiState): void {
  if (!key || (next.status !== 'dismissed' && next.status !== 'started')) return;
  try {
    const all = readPersistedProposalRecord();
    delete all[key];
    all[key] = {
      status: next.status,
      ...pickProposalRefs(next.status, next),
      updatedAt: Date.now(),
    };
    const entries = Object.entries(all);
    const toSave =
      entries.length > MAX_PERSISTED_PROPOSAL_STATES
        ? Object.fromEntries(
            entries
              .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
              .slice(-MAX_PERSISTED_PROPOSAL_STATES),
          )
        : all;
    writeTypedStorage(DI_PROPOSAL_STATES_STORAGE_KEY, JSON.stringify(toSave));
  } catch {
    /* ignore storage quota */
  }
}

export interface PersistedOpenTabs {
  runIds: string[];
  readingIds: string[];
}

function openTabsStorageKey(projectPath: string): string {
  return `${DI_OPEN_TABS_STORAGE_PREFIX}${encodeURIComponent(normalizeProjectPathForCompare(projectPath))}`;
}

export function readPersistedOpenTabs(projectPath: string | null | undefined): PersistedOpenTabs {
  if (!projectPath || !projectPath.trim()) return { runIds: [], readingIds: [] };
  try {
    const raw = readTypedStorage(openTabsStorageKey(projectPath));
    if (!raw) return { runIds: [], readingIds: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { runIds: [], readingIds: [] };
    }
    const rec = parsed as Record<string, unknown>;
    const sanitize = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? Array.from(
            new Set(arr.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)),
          ).slice(0, MAX_OPEN_TABS_PER_KIND)
        : [];
    return {
      runIds: sanitize(rec.runIds),
      readingIds: sanitize(rec.readingIds),
    };
  } catch {
    return { runIds: [], readingIds: [] };
  }
}

export function writePersistedOpenTabs(p: string | null | undefined, tabs: PersistedOpenTabs) {
  if (!p?.trim()) return;
  const payload = {
    runIds: tabs.runIds.slice(0, MAX_OPEN_TABS_PER_KIND),
    readingIds: tabs.readingIds.slice(0, MAX_OPEN_TABS_PER_KIND),
  };
  try {
    writeTypedStorage(openTabsStorageKey(p), JSON.stringify(payload));
  } catch {
    /* ignore quota */
  }
}

export function upsertOpenTabId(
  ids: readonly string[],
  id: string,
  maxTabs = MAX_OPEN_TABS_PER_KIND,
): string[] {
  const trimmed = id.trim();
  if (!trimmed || ids.includes(trimmed)) return [...ids];
  const next = [...ids, trimmed];
  return next.length > maxTabs ? next.slice(next.length - maxTabs) : next;
}

export const removeOpenTabId = (ids: readonly string[], id: string): string[] =>
  ids.includes(id) ? ids.filter((item) => item !== id) : [...ids];

function streamingSnapshotKey(projectPath: string): string {
  return `${DI_STREAMING_SNAPSHOT_PREFIX}${encodeURIComponent(normalizeProjectPathForCompare(projectPath))}`;
}

export function readPersistedStreamingByCard(
  projectPath: string | null | undefined,
): Record<string, string> {
  if (!projectPath || !projectPath.trim() || typeof sessionStorage === 'undefined') return {};
  try {
    const raw = sessionStorage.getItem(streamingSnapshotKey(projectPath));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (k && typeof v === 'string' && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeStreamingSnapshotNow(projectPath: string, streaming: Record<string, string>): void {
  if (!projectPath.trim() || typeof sessionStorage === 'undefined') return;
  try {
    const entries = Object.entries(streaming).filter(([, v]) => v.length > 0);
    if (entries.length === 0) {
      sessionStorage.removeItem(streamingSnapshotKey(projectPath));
      return;
    }
    let totalChars = 0;
    const bounded: Record<string, string> = {};
    for (const [k, v] of entries) {
      const remaining = MAX_PERSISTED_STREAM_CHARS - totalChars;
      if (remaining <= 0) break;
      const clipped = v.length > remaining ? v.slice(v.length - remaining) : v;
      bounded[k] = clipped;
      totalChars += clipped.length;
    }
    sessionStorage.setItem(streamingSnapshotKey(projectPath), JSON.stringify(bounded));
  } catch {
    // Ignore sessionStorage quota/security errors.
  }
}

export interface ThrottledStreamingPersister {
  schedule: (projectPath: string, streaming: Record<string, string>) => void;
  flushNow: (projectPath: string, streaming: Record<string, string>) => void;
  cancel: () => void;
}

export function createThrottledStreamingPersister(intervalMs = 1500): ThrottledStreamingPersister {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastWrittenAt = 0;
  let pendingProject: string | null = null;
  let pendingData: Record<string, string> | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastWrittenAt = 0;
    pendingProject = null;
    pendingData = null;
  };

  const flushNow = (projectPath: string, streaming: Record<string, string>) => {
    cancel();
    lastWrittenAt = Date.now();
    writeStreamingSnapshotNow(projectPath, streaming);
  };

  const schedule = (projectPath: string, streaming: Record<string, string>) => {
    if (!projectPath.trim()) return;
    const elapsed = Date.now() - lastWrittenAt;
    if (elapsed >= intervalMs && timer === null) {
      lastWrittenAt = Date.now();
      writeStreamingSnapshotNow(projectPath, streaming);
      return;
    }
    pendingProject = projectPath;
    pendingData = streaming;
    if (timer !== null) return;
    const waitMs = Math.max(50, intervalMs - elapsed);
    timer = setTimeout(() => {
      timer = null;
      if (pendingProject && pendingData) {
        const p = pendingProject;
        const d = pendingData;
        pendingProject = null;
        pendingData = null;
        lastWrittenAt = Date.now();
        writeStreamingSnapshotNow(p, d);
      }
    }, waitMs);
  };

  return { schedule, flushNow, cancel };
}

export interface DeepInquiryRunDraft {
  selectedOptionIds?: string[];
  decisionNote?: string;
  detailTab?: 'dag' | 'sisters' | 'contradictions' | 'divergence' | 'coverage' | 'report';
  selectedNodeId?: string | null;
  focusedCardId?: string | null;
  mergeNote?: string;
}

export interface DeepInquiryCardDraft {
  steerText?: string;
  steerIntent?: SteerIntentKind;
  consultText?: string;
}

export interface DeepReadingDagDraftState {
  turnId: string;
  kind: 'fork' | 'reread' | 'presuppose';
  value: string;
}

export interface DeepReadingSessionDraft {
  focusPrompt?: string;
  pageJumpInput?: string;
  compareDocId?: string;
  compareSelectedTurnIds?: string[];
  dagDraft?: DeepReadingDagDraftState | null;
}

export function deleteDeepReadingSessionApi(
  projectPath: string,
  sessionId: string,
): Promise<DeleteDeepReadingSessionResult & { error?: string }> {
  return callDesktopFallback(
    'deepInquiry',
    'deleteDeepReadingSession' as never,
    (err, unavailable): DeleteDeepReadingSessionResult & { error?: string } => ({
      ok: false,
      deleted: false,
      sessionId,
      removedDbRows: 0,
      removedArtifactPaths: [],
      error: unavailable
        ? 'desktop deleteDeepReadingSession bridge unavailable'
        : toDesktopErrorMessage(err),
    }),
    { projectPath, sessionId } as never,
  ) as Promise<DeleteDeepReadingSessionResult & { error?: string }>;
}

export interface DeepInquiryEventDebouncer {
  schedule: (key: string, delayMs: number, fn: () => void) => void;
  cancelAll: () => void;
}

export function createDeepInquiryEventDebouncer(): DeepInquiryEventDebouncer {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    schedule: (key, delayMs, fn) => {
      const existing = timers.get(key);
      if (existing !== undefined) clearTimeout(existing);
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          fn();
        }, delayMs),
      );
    },
    cancelAll: () => {
      for (const h of timers.values()) clearTimeout(h);
      timers.clear();
    },
  };
}

export interface DeepCreativeBadgeMetrics {
  runningCount: number;
  awaitingCount: number;
  pendingMessages: number;
  mergeReadyCount: number;
  mergeConflictCount: number;
  unreadCount: number;
  failedCount: number;
  activeReadingCount: number;
  activeShadowBranchCount: number;
  attentionCount: number;
  totalBadgeCount: number;
  tone: 'warning' | 'success' | 'informative' | 'subtle';
}

export function isBranchMergeReadyRun(run: DeepInquiryRunSummary): boolean {
  const meta = run.branchMetadata;
  return Boolean(
    meta &&
      meta.workspaceMode === 'branch_workspace' &&
      (meta.mergeStatus === 'ready_clean' || meta.mergeStatus === 'ready_conflict'),
  );
}

export function countActiveShadowBranches(runs: readonly DeepInquiryRunSummary[]): number {
  let count = 0;
  for (const run of runs) {
    if (isDeepInquiryRunArchived(run)) continue;
    const meta = run.branchMetadata;
    if (
      meta &&
      meta.workspaceMode === 'branch_workspace' &&
      (meta.mergeStatus === 'active' ||
        meta.mergeStatus === 'ready_clean' ||
        meta.mergeStatus === 'ready_conflict')
    ) {
      count += 1;
    }
  }
  return count;
}

export function summarizeDeepCreativeBadgeMetrics(
  runs: readonly DeepInquiryRunSummary[],
  readingSessions: readonly DeepReadingSessionSummary[] = [],
  readingBusyBySessionId: Readonly<Record<string, boolean>> = {},
): DeepCreativeBadgeMetrics {
  let runningCount = 0;
  let awaitingCount = 0;
  let pendingMessages = 0;
  let mergeReadyCount = 0;
  let mergeConflictCount = 0;
  let unreadCount = 0;
  let failedCount = 0;
  let attentionCount = 0;
  let totalRunBadges = 0;

  for (const run of runs) {
    if (isDeepInquiryRunArchived(run)) continue;
    const isRunning = run.status === 'running' || run.status === 'pending';
    const isAwaiting = run.status === 'awaiting-author';
    const isMergeReady = isBranchMergeReadyRun(run);
    const isConflict = run.branchMetadata?.mergeStatus === 'ready_conflict';
    const isFailed =
      run.status === 'error' || run.status === 'interrupted' || (run.failedCardsCount ?? 0) > 0;
    const hasUnread = run.unreadResults > 0;

    if (isRunning) runningCount += 1;
    if (isAwaiting) {
      awaitingCount += 1;
      pendingMessages += Math.max(1, run.pendingAuthorDecisionCount);
    }
    if (isMergeReady) mergeReadyCount += 1;
    if (isConflict) mergeConflictCount += 1;
    if (isFailed) failedCount += 1;
    if (hasUnread) unreadCount += run.unreadResults;

    const needsAttention = isAwaiting || isMergeReady || isFailed || hasUnread;
    if (needsAttention) attentionCount += 1;
    if (isRunning || needsAttention) totalRunBadges += 1;
  }

  let activeReadingCount = 0;
  const countedReadingIds = new Set<string>();
  for (const sess of readingSessions) {
    if (sess.status === 'running' || readingBusyBySessionId[sess.sessionId]) {
      activeReadingCount += 1;
      countedReadingIds.add(sess.sessionId);
    }
  }
  for (const [sid, busy] of Object.entries(readingBusyBySessionId)) {
    if (busy && !countedReadingIds.has(sid)) activeReadingCount += 1;
  }

  const activeShadowBranchCount = countActiveShadowBranches(runs);
  const tone: DeepCreativeBadgeMetrics['tone'] =
    awaitingCount > 0 || mergeConflictCount > 0 || failedCount > 0
      ? 'warning'
      : mergeReadyCount > 0 || unreadCount > 0
        ? 'success'
        : runningCount > 0 || activeReadingCount > 0
          ? 'informative'
          : 'subtle';
  return {
    runningCount,
    awaitingCount,
    pendingMessages,
    mergeReadyCount,
    mergeConflictCount,
    unreadCount,
    failedCount,
    activeReadingCount,
    activeShadowBranchCount,
    attentionCount,
    totalBadgeCount: totalRunBadges + activeReadingCount,
    tone,
  };
}

export interface PerKeySeqTracker {
  next: (key: string) => number;
  get: (key: string) => number;
  bump: (key?: string | null) => void;
  clear: () => void;
}

export function createPerKeySeqTracker(): PerKeySeqTracker {
  const map = new Map<string, number>();
  const next = (key: string): number => {
    const seq = (map.get(key) ?? 0) + 1;
    map.set(key, seq);
    return seq;
  };
  return {
    next,
    get: (k) => map.get(k) ?? 0,
    bump: (k) => k && void next(k),
    clear: () => map.clear(),
  };
}
