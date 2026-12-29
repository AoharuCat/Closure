import { translate } from '../../shared/i18n/useI18n';
import { normalizePath } from '../../shared/utils/paths';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { documentBufferRegistry } from '../../shared/store/documentBufferRegistry';
import { hasActiveBlockingModal } from '../../shared/store/modalStackStore';
import { useToastStore } from '../../shared/store/toastStore';
import type { ChainRunState } from '../../shared/store/chainStreamTypes';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';

type NavOpenFile = { path: string; kind?: string; content?: string; savedContent?: string };

/** Minimal structural store surface required for writing-run navigation without circular imports. */
export type WritingRunNavState = {
  currentProject?: { path?: string } | null;
  activePage?: string;
  mainView?: string;
  manuscriptInspection?: unknown | null;
  writingView?: 'manuscript' | 'run';
  writingChapterId?: string | null;
  selectedChainSessionId?: string | null;
  chainRunBySession?: Record<string, ChainRunState | undefined>;
  chainRunAnchorByProject?: Record<string, string>;
  novelChapters?: readonly NovelChapterMeta[];
  openFiles?: readonly NavOpenFile[];
  resolvedLocale?: string;
  setSelectedChainSessionId?: (sessionId: string | null) => void;
  setWritingView?: (view: 'manuscript' | 'run') => void;
  setActivePage?: (page: 'writing') => void;
};

export type WritingRunNavStore = {
  getState: () => WritingRunNavState;
};

export type OpenWritingRunViewOptions = {
  /** When true, applies project-match, rising-edge dedup, and unsaved-manuscript protection. */
  auto?: boolean;
  /** Optional explicit project path ownership for the run (falls back to session lookup). */
  projectPath?: string;
  /** Deduplication identity for one chapter-chain run (e.g. `runId` or `preparing:${startedAt}`). */
  runKey?: string;
  /** Bypass the unsaved-manuscript dirty guard even when `auto` is true. */
  skipDirtyGuard?: boolean;
  /** Optional explicit store handle (used by `agentEvents` and focused tests). */
  store?: WritingRunNavStore;
};

let registeredStore: WritingRunNavStore | null = null;
let sessionProjectResolver: ((sessionId: string) => string | undefined) | null = null;
let sourceUpdatesCloser: (() => void) | null = null;
let sourceUpdatesOpenGetter: (() => boolean) | null = null;

/** Tracks `${sessionId}:${runKey}` pairs that already triggered an automatic navigation. */
const autoNavigatedRunKeys = new Set<string>();
/**
 * Remembers the most recent auto-navigated run key per session so a run that starts in
 * pre-DAG `preparing:*` and later receives a concrete `runId` never yanks the user back.
 */
const lastAutoNavKeyBySession = new Map<string, string>();

let resetRegistered = false;
function ensureResetRegistered(): void {
  if (resetRegistered) return;
  resetRegistered = true;
  registerProjectReset(() => {
    autoNavigatedRunKeys.clear();
    lastAutoNavKeyBySession.clear();
  });
}

export function registerWritingRunNavStore(
  store: WritingRunNavStore,
  resolveSessionProject?: (sessionId: string) => string | undefined,
): void {
  ensureResetRegistered();
  registeredStore = store;
  if (resolveSessionProject) {
    sessionProjectResolver = resolveSessionProject;
  }
}

export function registerSourceUpdatesCloser(closer: () => void, isOpen?: () => boolean): void {
  sourceUpdatesCloser = closer;
  sourceUpdatesOpenGetter = isOpen ?? null;
}

/** Clears per-session auto-navigation markers once a run reaches a terminal status. */
export function resetWritingRunAutoNavForSession(sessionId: string): void {
  lastAutoNavKeyBySession.delete(sessionId);
  const prefix = `${sessionId}:`;
  for (const key of Array.from(autoNavigatedRunKeys)) {
    if (key.startsWith(prefix)) autoNavigatedRunKeys.delete(key);
  }
}

export function __clearWritingRunNavState(): void {
  autoNavigatedRunKeys.clear();
  lastAutoNavKeyBySession.clear();
}

function hasUnsavedActiveManuscript(state: WritingRunNavState): boolean {
  if (state.activePage !== 'writing' || state.writingView !== 'manuscript') return false;
  const chapters = state.novelChapters ?? [];
  const activeChapter = state.writingChapterId
    ? chapters.find((ch) => ch.id === state.writingChapterId)
    : undefined;
  const contentFile = activeChapter?.sections?.find((section) => section.contentFile)?.contentFile;
  const projectPath = state.currentProject?.path;
  const manuscriptPath =
    projectPath && contentFile ? `${normalizePath(projectPath)}/${contentFile}` : null;
  if (!manuscriptPath) return false;
  if (documentBufferRegistry.getMeta(manuscriptPath)?.dirty) return true;
  const openFiles = state.openFiles;
  if (!openFiles || openFiles.length === 0) return false;
  return openFiles.some(
    (f) =>
      isSameCanonicalProjectPath(f.path, manuscriptPath) &&
      f.kind !== 'image' &&
      f.kind !== 'docx' &&
      f.content !== f.savedContent,
  );
}

function resolveConcreteRunKey(
  sessionId: string,
  state: WritingRunNavState,
  explicitRunKey?: string,
): string | null {
  const trimmed = explicitRunKey?.trim();
  if (trimmed) return trimmed;
  const run = state.chainRunBySession?.[sessionId];
  if (run?.runId?.trim()) return run.runId.trim();
  if (typeof run?.startedAt === 'number' && Number.isFinite(run.startedAt)) {
    return `preparing:${run.startedAt}`;
  }
  return null;
}

function recordRunKey(sessionId: string, runKey: string): void {
  autoNavigatedRunKeys.add(`${sessionId}:${runKey}`);
  lastAutoNavKeyBySession.set(sessionId, runKey);
}

/** Returns true when the writing page is already displaying the target session's run view. */
export function isViewingWritingRunForSession(
  state: Pick<
    WritingRunNavState,
    | 'activePage'
    | 'mainView'
    | 'manuscriptInspection'
    | 'writingView'
    | 'selectedChainSessionId'
    | 'currentProject'
    | 'chainRunAnchorByProject'
  >,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId || state.activePage !== 'writing' || state.writingView !== 'run') return false;
  if ((state.mainView ?? 'page') !== 'page') return false;
  if (state.manuscriptInspection) return false;
  if (sourceUpdatesOpenGetter?.()) return false;
  if (state.selectedChainSessionId === sessionId) return true;
  if (state.selectedChainSessionId !== null && state.selectedChainSessionId !== undefined) {
    return false;
  }
  const projectPath = state.currentProject?.path;
  if (!projectPath) return false;
  const anchors = state.chainRunAnchorByProject;
  if (!anchors) return false;
  for (const [key, sid] of Object.entries(anchors)) {
    if (sid === sessionId && isSameCanonicalProjectPath(key, projectPath)) return true;
  }
  return false;
}

/**
 * Navigates to `writing -> run` for `sessionId` and closes any overlaying Source Updates workspace.
 * Auto navigations verify project ownership, deduplicate per run rising edge, and toast instead
 * of interrupting unsaved manuscripts, file tabs, inspections, blocking modals, or source updates.
 */
export function openWritingRunView(
  sessionId: string,
  opts: OpenWritingRunViewOptions = {},
): boolean {
  ensureResetRegistered();
  const targetSid = sessionId.trim();
  if (!targetSid) return false;
  const store = opts.store ?? registeredStore;
  if (!store) return false;
  const state = store.getState();

  const concreteRunKey = resolveConcreteRunKey(targetSid, state, opts.runKey);
  const effectiveRunKey = concreteRunKey ?? 'active';
  const fullKey = `${targetSid}:${effectiveRunKey}`;

  if (opts.auto) {
    const activeProjectPath = state.currentProject?.path;
    const ownerProjectPath = opts.projectPath ?? sessionProjectResolver?.(targetSid);
    if (
      !activeProjectPath ||
      !ownerProjectPath ||
      !isSameCanonicalProjectPath(activeProjectPath, ownerProjectPath)
    ) {
      return false;
    }
    if (autoNavigatedRunKeys.has(fullKey)) return false;
    const prevKey = lastAutoNavKeyBySession.get(targetSid);
    if (prevKey && prevKey.startsWith('preparing:') && !effectiveRunKey.startsWith('preparing:')) {
      recordRunKey(targetSid, effectiveRunKey);
      return false;
    }
    const blockedByView =
      state.mainView === 'files' ||
      Boolean(state.manuscriptInspection) ||
      hasActiveBlockingModal() ||
      Boolean(sourceUpdatesOpenGetter?.());
    if (blockedByView || (!opts.skipDirtyGuard && hasUnsavedActiveManuscript(state))) {
      recordRunKey(targetSid, effectiveRunKey);
      const locale = state.resolvedLocale ?? 'zh-CN';
      useToastStore
        .getState()
        .showToast(translate(locale, 'writing.run.autoNavDirtyNotice'), 'info', 4500);
      return false;
    }
  }

  if (concreteRunKey !== null) {
    recordRunKey(targetSid, concreteRunKey);
  }
  sourceUpdatesCloser?.();
  state.setSelectedChainSessionId?.(targetSid);
  state.setWritingView?.('run');
  state.setActivePage?.('writing');
  return true;
}

export type ChainStreamNavEventData = {
  runId?: string;
  status?: string;
  phaseLabel?: string;
};

/** Resolves the `setAgentRunState` patch for a `chain-node-done` event (sentinel or normal node). */
export function resolveChainNodeDoneRunPatch(
  data: { nodeId: string; status?: string; phaseLabel?: string },
  isSentinel: boolean,
  projectPath?: string,
): { phase: 'running' | 'idle' | 'error'; activity?: string; projectPath?: string } {
  const proj = projectPath !== undefined ? { projectPath } : {};
  if (!isSentinel) return { phase: 'running', activity: data.nodeId, ...proj };
  if (data.status === 'running') {
    return { phase: 'running', activity: data.phaseLabel?.trim() || 'preparing', ...proj };
  }
  const ok =
    data.status === 'completed' ||
    data.status === 'paused' ||
    data.status === 'aborted' ||
    data.status === 'auto_revise_pending';
  return { phase: ok ? 'idle' : 'error', activity: undefined, ...proj };
}

/** Handles rising-edge auto-navigation and terminal reset for live chapter-chain stream events. */
export function handleChainStreamAutoNav(
  store: WritingRunNavStore,
  sessionId: string,
  prevRun: ChainRunState | undefined,
  data: ChainStreamNavEventData,
  projectPath?: string,
  isSentinel?: boolean,
): void {
  const { runId, status, phaseLabel } = data;
  if (isSentinel) {
    if (
      status === 'completed' ||
      status === 'error' ||
      status === 'aborted' ||
      status === 'interrupted'
    ) {
      resetWritingRunAutoNavForSession(sessionId);
      return;
    }
    if (status !== 'running') return;
    const nextRun = store.getState().chainRunBySession?.[sessionId];
    const enteredPreparing = Boolean(phaseLabel?.trim()) && !prevRun?.preparingLabel;
    if (prevRun?.status !== 'running' || enteredPreparing) {
      const key =
        runId ??
        nextRun?.runId ??
        (nextRun?.startedAt ? `preparing:${nextRun.startedAt}` : undefined);
      openWritingRunView(sessionId, { auto: true, projectPath, runKey: key, store });
    }
    return;
  }
  if (prevRun?.status === 'running' || status === 'error' || status === 'blocked') return;
  openWritingRunView(sessionId, { auto: true, projectPath, runKey: runId, store });
}
