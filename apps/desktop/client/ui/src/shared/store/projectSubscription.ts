import type { ProjectMeta } from './types';
import { runProjectResets } from './resetRegistry';
import {
  chaptersFromProjectDocument,
  chaptersFromStoredRecords,
  deriveChaptersFromDisk,
  getAsyncShellBridge,
  reconcileChaptersWithBridge,
  type NovelChapterWithOverrides,
  type ProjectHydrationProgressEvent,
  type ProjectShellSnapshot,
} from './chapterDiskDerivation';
import {
  isShowcaseSandboxProject,
  registerProjectWatchReleaseHandler,
  registerSilentEpochSyncWrapper,
  registerWorktreeReloadHandler,
  type ProjectMetaRead,
} from './projectSlice';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';
import { flushPendingEditorContent } from './editorContentFlush';
import { normalizePath } from '../utils/paths';
import { stripFrontmatter } from '../utils/frontmatter';

type AppStoreApi = {
  subscribe: (listener: (state: any) => void) => () => void;
  getState: () => any;
  setState: (partial: any) => void;
};

const installedStores = new WeakSet<AppStoreApi>();
const syncingShellEpochStores = new WeakSet<AppStoreApi>();

type SharedShellFlight = {
  projectPath: string;
  normalizedPath: string;
  promise: Promise<ProjectShellSnapshot | null>;
};

type StoreShellLifecycle = {
  lastWatchedPath: string | null;
  targetPath: string | null;
  queue: Promise<void>;
  seq: number;
  unwatchCount: number;
  scopeMounts: Map<string, number>;
};

const shellFlightsByStore = new WeakMap<AppStoreApi, SharedShellFlight>();
const shellLifecycleByStore = new WeakMap<AppStoreApi, StoreShellLifecycle>();
const hydrationUnsubByStore = new WeakMap<AppStoreApi, { bridgeFn: unknown; unsub: () => void }>();

const HEADING_RE = /^#\s+(.+?)\s*#*\s*$/m;

function getShellLifecycle(useAppStore: AppStoreApi): StoreShellLifecycle {
  let lifecycle = shellLifecycleByStore.get(useAppStore);
  if (!lifecycle) {
    lifecycle = {
      lastWatchedPath: null,
      targetPath: null,
      queue: Promise.resolve(),
      seq: 0,
      unwatchCount: 0,
      scopeMounts: new Map(),
    };
    shellLifecycleByStore.set(useAppStore, lifecycle);
  }
  return lifecycle;
}

export function retainScopeMount(useAppStore: AppStoreApi, projectPath: string): void {
  const norm = normalizeProjectPathForCompare(projectPath);
  if (!norm) return;
  const lifecycle = getShellLifecycle(useAppStore);
  lifecycle.scopeMounts.set(norm, (lifecycle.scopeMounts.get(norm) ?? 0) + 1);
}

export function releaseScopeMountDeferred(useAppStore: AppStoreApi, projectPath: string): void {
  const norm = normalizeProjectPathForCompare(projectPath);
  const lifecycle = getShellLifecycle(useAppStore);
  if (norm) {
    const next = Math.max(0, (lifecycle.scopeMounts.get(norm) ?? 0) - 1);
    if (next === 0) lifecycle.scopeMounts.delete(norm);
    else lifecycle.scopeMounts.set(norm, next);
  }
  // Defer cleanup across a microtask so React <StrictMode> double-invocation
  // (Setup #1 -> Cleanup #1 -> Setup #2 in the same commit) restores mount
  // count > 0 before cleanup executes, avoiding killing in-flight Stage 1/2A.
  queueMicrotask(() => {
    if (norm && (lifecycle.scopeMounts.get(norm) ?? 0) > 0) {
      return;
    }
    const latestPath = useAppStore.getState().currentProject?.path;
    if (!latestPath || sameProjectPath(latestPath, projectPath)) {
      clearSharedShellFlight(useAppStore, projectPath);
      void releaseWorkspaceProjectWatch(useAppStore, projectPath);
    }
  });
}

function enqueueShellTransition<T>(
  lifecycle: StoreShellLifecycle,
  task: () => Promise<T>,
): Promise<T> {
  const next = lifecycle.queue.then(task, task);
  lifecycle.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function unwatchActiveProjectLocked(lifecycle: StoreShellLifecycle): Promise<void> {
  if (!lifecycle.lastWatchedPath) return;
  lifecycle.lastWatchedPath = null;
  try {
    await getAsyncShellBridge()?.project?.unwatchProject?.();
  } catch {
    // Best-effort unwatch before associating next project or returning to bookshelf
  } finally {
    lifecycle.unwatchCount += 1;
  }
}

function claimShellTarget(lifecycle: StoreShellLifecycle, projectPath: string): number {
  if (!sameProjectPath(lifecycle.targetPath, projectPath)) {
    lifecycle.seq += 1;
    lifecycle.targetPath = projectPath;
  }
  return lifecycle.seq;
}

function isTargetStillActive(
  useAppStore: AppStoreApi,
  lifecycle: StoreShellLifecycle,
  capturedSeq: number,
  projectPath: string,
): boolean {
  if (lifecycle.seq !== capturedSeq) return false;
  if (!sameProjectPath(lifecycle.targetPath, projectPath)) return false;
  const storePath = useAppStore.getState().currentProject?.path;
  if (storePath && !sameProjectPath(storePath, projectPath)) return false;
  return true;
}

function ensureHydrationProgressSubscription(useAppStore: AppStoreApi): void {
  const api = getAsyncShellBridge();
  const subscribeFn = api?.project?.onProjectHydrationProgress;
  if (typeof subscribeFn !== 'function') return;
  const existing = hydrationUnsubByStore.get(useAppStore);
  if (existing && existing.bridgeFn === subscribeFn) return;
  existing?.unsub?.();
  const unsub = subscribeFn((evt: ProjectHydrationProgressEvent) => {
    useAppStore.getState().applyHydrationProgress?.(evt);
  });
  hydrationUnsubByStore.set(useAppStore, { bridgeFn: subscribeFn, unsub });
}

export function clearSharedShellFlight(
  useAppStore: AppStoreApi,
  expectedProjectPath?: string,
): void {
  if (!expectedProjectPath) {
    shellFlightsByStore.delete(useAppStore);
    return;
  }
  const existing = shellFlightsByStore.get(useAppStore);
  if (existing && sameProjectPath(existing.projectPath, expectedProjectPath)) {
    shellFlightsByStore.delete(useAppStore);
  }
}

export async function releaseWorkspaceProjectWatch(
  useAppStore: AppStoreApi,
  expectedProjectPath?: string,
  options?: { forceUnwatch?: boolean },
): Promise<void> {
  const lifecycle = getShellLifecycle(useAppStore);
  const baselineUnwatchCount = lifecycle.unwatchCount;
  if (!expectedProjectPath || sameProjectPath(lifecycle.targetPath, expectedProjectPath)) {
    lifecycle.seq += 1;
    lifecycle.targetPath = null;
  }
  clearSharedShellFlight(useAppStore, expectedProjectPath);
  await enqueueShellTransition(lifecycle, async () => {
    if (lifecycle.lastWatchedPath) {
      if (expectedProjectPath && !sameProjectPath(lifecycle.lastWatchedPath, expectedProjectPath)) {
        return;
      }
      if (
        lifecycle.targetPath &&
        sameProjectPath(lifecycle.targetPath, lifecycle.lastWatchedPath)
      ) {
        return;
      }
      await unwatchActiveProjectLocked(lifecycle);
      return;
    }
    if (options?.forceUnwatch && lifecycle.unwatchCount === baselineUnwatchCount) {
      try {
        await getAsyncShellBridge()?.project?.unwatchProject?.();
      } catch {
        // Best-effort unwatch when leaving showcase sandbox even if watch was initiated externally
      } finally {
        lifecycle.unwatchCount += 1;
      }
    }
  });
}

export function openOrJoinProjectShell(
  useAppStore: AppStoreApi,
  projectPath: string,
): Promise<ProjectShellSnapshot | null> | null {
  const api = getAsyncShellBridge();
  if (typeof api?.project?.openProjectShell !== 'function') return null;
  const norm = normalizeProjectPathForCompare(projectPath);
  const existing = shellFlightsByStore.get(useAppStore);
  if (existing && existing.normalizedPath === norm) {
    return existing.promise;
  }

  const lifecycle = getShellLifecycle(useAppStore);
  const capturedSeq = claimShellTarget(lifecycle, projectPath);
  const promise = enqueueShellTransition(lifecycle, async () => {
    if (!isTargetStillActive(useAppStore, lifecycle, capturedSeq, projectPath)) {
      return null;
    }
    if (lifecycle.lastWatchedPath && !sameProjectPath(lifecycle.lastWatchedPath, projectPath)) {
      await unwatchActiveProjectLocked(lifecycle);
      if (!isTargetStillActive(useAppStore, lifecycle, capturedSeq, projectPath)) {
        return null;
      }
    }
    const openFn = getAsyncShellBridge()?.project?.openProjectShell;
    if (typeof openFn !== 'function') return null;
    lifecycle.lastWatchedPath = projectPath;
    return await openFn(projectPath);
  });

  const entry: SharedShellFlight = { projectPath, normalizedPath: norm, promise };
  shellFlightsByStore.set(useAppStore, entry);
  const clearEntry = () => {
    if (shellFlightsByStore.get(useAppStore) === entry) shellFlightsByStore.delete(useAppStore);
  };
  void promise.then((res) => {
    if (res === null) clearEntry();
  }, clearEntry);
  return promise;
}

/**
 * Used by WorkspaceProjectScope: joins the Stage 1 `openProjectShell` IPC when
 * available (avoiding duplicate main-process watch/open invocations), falling
 * back to `watchProject` when the fast shell bridge is absent or returns null.
 */
export async function associateWorkspaceProject(
  useAppStore: AppStoreApi,
  projectPath: string,
): Promise<void> {
  ensureHydrationProgressSubscription(useAppStore);
  const desktop = getAsyncShellBridge();
  if (!desktop?.project?.watchProject && typeof desktop?.project?.openProjectShell !== 'function') {
    throw new Error('Desktop project association bridge unavailable');
  }
  const lifecycle = getShellLifecycle(useAppStore);
  const capturedSeq = claimShellTarget(lifecycle, projectPath);
  const shellPromise = openOrJoinProjectShell(useAppStore, projectPath);
  if (shellPromise) {
    const shell = await shellPromise;
    if (shell) return;
  }
  if (!isTargetStillActive(useAppStore, lifecycle, capturedSeq, projectPath)) {
    return;
  }
  if (typeof desktop?.project?.watchProject === 'function') {
    await enqueueShellTransition(lifecycle, async () => {
      if (!isTargetStillActive(useAppStore, lifecycle, capturedSeq, projectPath)) {
        return;
      }
      if (lifecycle.lastWatchedPath && !sameProjectPath(lifecycle.lastWatchedPath, projectPath)) {
        await unwatchActiveProjectLocked(lifecycle);
        if (!isTargetStillActive(useAppStore, lifecycle, capturedSeq, projectPath)) {
          return;
        }
      }
      const watchFn = getAsyncShellBridge()?.project?.watchProject;
      if (typeof watchFn !== 'function') return;
      lifecycle.lastWatchedPath = projectPath;
      await watchFn(projectPath);
    });
  }
}

function applyDirtyTabsGuardToChapters(
  projectPath: string,
  chapters: NovelChapterWithOverrides[],
  existingChapters: NovelChapterWithOverrides[],
  openFiles: Array<{
    path: string;
    kind?: string;
    unloaded?: boolean;
    content: string;
    savedContent: string;
  }>,
  reconciledTotalWordCount?: number,
): {
  chapters: NovelChapterWithOverrides[];
  hasDirtyChapterTab: boolean;
  adjustedWordCount?: number;
} {
  flushPendingEditorContent();
  const dirtyByNormPath = new Map<string, string>();
  for (const file of openFiles) {
    if (file.kind === 'text' && !file.unloaded && file.content !== file.savedContent) {
      dirtyByNormPath.set(normalizeProjectPathForCompare(file.path), file.content);
    }
  }
  if (dirtyByNormPath.size === 0) {
    return {
      chapters,
      hasDirtyChapterTab: false,
      adjustedWordCount: reconciledTotalWordCount,
    };
  }

  const base = normalizePath(projectPath).replace(/\/+$/, '');
  const existingById = new Map(existingChapters.map((c) => [c.id, c]));
  let wordDelta = 0;
  let hasDirtyChapterTab = false;

  const guarded = chapters.map((ch) => {
    const prev = existingById.get(ch.id);
    let chapterDirtyContent: string | undefined;
    const nextSections = ch.sections.map((sec) => {
      const fullNorm = normalizeProjectPathForCompare(`${base}/${sec.contentFile}`);
      const dirtyText = dirtyByNormPath.get(fullNorm);
      if (dirtyText === undefined) return sec;
      hasDirtyChapterTab = true;
      chapterDirtyContent = dirtyText;
      const liveWc = dirtyText.replace(/\s/g, '').length;
      wordDelta += liveWc - (sec.wordCount ?? 0);
      return { ...sec, wordCount: liveWc };
    });

    if (chapterDirtyContent === undefined) return ch;
    const body = stripFrontmatter(chapterDirtyContent);
    const liveHeading = body.match(HEADING_RE)?.[1]?.trim();
    return {
      ...ch,
      title: prev?.title || liveHeading || ch.title,
      sections: nextSections,
    };
  });

  return {
    chapters: guarded,
    hasDirtyChapterTab,
    adjustedWordCount:
      typeof reconciledTotalWordCount === 'number'
        ? Math.max(0, reconciledTotalWordCount + wordDelta)
        : undefined,
  };
}

function applyShellCreativeAndSceneGraph(
  useAppStore: AppStoreApi,
  shell: ProjectShellSnapshot,
): { needsSceneGraphRefresh: boolean } {
  const current = useAppStore.getState();
  const cf = (shell.creativeFields ?? {}) as Record<string, unknown>;
  const syntheticDoc: Record<string, unknown> = {
    ...cf,
    ...(cf.outline_v2 === undefined && cf.outline !== undefined ? { outline_v2: cf.outline } : {}),
    field_metadata: shell.fieldMetadata ?? cf.field_metadata ?? {},
  };
  current.loadCreativeFields?.(syntheticDoc as any);

  const snap = shell.sceneGraphSnapshot;
  if (snap && typeof snap === 'object') {
    const snapRec = snap as Record<string, unknown>;
    if ('source' in snapRec && snapRec.source && typeof snapRec.source === 'object') {
      const latestFields = { ...(useAppStore.getState().creativeFields ?? {}) };
      if (snapRec.graph === undefined) delete latestFields.scene_graph;
      else latestFields.scene_graph = snapRec.graph;
      useAppStore.setState({
        sceneGraphCommitted: snap,
        sceneGraphReadback: null,
        sceneGraphSaveError: null,
        sceneGraphReadError: null,
        creativeFields: latestFields,
      });
      return { needsSceneGraphRefresh: false };
    }
    if ('nodes' in snapRec || 'edges' in snapRec) {
      const latestFields = { ...(useAppStore.getState().creativeFields ?? {}), scene_graph: snap };
      useAppStore.setState({ creativeFields: latestFields });
    }
  }
  return { needsSceneGraphRefresh: true };
}

function scheduleStage2AChapterReconcile(
  useAppStore: AppStoreApi,
  projectPath: string,
  storeOpenEpoch: number,
  shellOpenEpoch: number,
  initialChapters: NovelChapterWithOverrides[],
  needsSceneGraphRefresh: boolean,
): void {
  const isCurrentEpoch = () => {
    const s = useAppStore.getState();
    return (
      sameProjectPath(s.currentProject?.path, projectPath) && s.projectOpenEpoch === storeOpenEpoch
    );
  };

  setTimeout(() => {
    if (!isCurrentEpoch()) return;
    if (needsSceneGraphRefresh) {
      void useAppStore.getState().refreshSceneGraph?.();
    }
    void (async () => {
      const baselineChapters =
        (useAppStore.getState().novelChapters as NovelChapterWithOverrides[] | undefined) ??
        initialChapters;
      const reconciled = await reconcileChaptersWithBridge(
        projectPath,
        baselineChapters,
        shellOpenEpoch,
      );
      if (!reconciled || !isCurrentEpoch()) return;
      if (reconciled.openEpoch !== undefined && reconciled.openEpoch !== shellOpenEpoch) {
        return;
      }
      const latest = useAppStore.getState();
      const {
        chapters: guardedChapters,
        hasDirtyChapterTab,
        adjustedWordCount,
      } = applyDirtyTabsGuardToChapters(
        projectPath,
        reconciled.chapters,
        (latest.novelChapters as NovelChapterWithOverrides[] | undefined) ?? baselineChapters,
        latest.openFiles ?? [],
        reconciled.totalWordCount,
      );

      if (!latest.chaptersMetaPending) {
        latest.setNovelChapters?.(guardedChapters, {
          persist: reconciled.changed && !hasDirtyChapterTab,
        });
      }
      if (typeof adjustedWordCount === 'number') {
        useAppStore.setState({ projectWordCount: adjustedWordCount });
      } else if (!reconciled.usedMainBridge) {
        void latest.refreshWordCount?.();
      }
    })();
  }, 50);
}

/**
 * Stage 1 fast shell open (`openProjectShell`) + deferred Stage 2A chapter reconcile,
 * with fallback to `loadProjectDocument` when the fast shell bridge is unavailable.
 */
export async function refreshProjectDocument(
  useAppStore: AppStoreApi,
  projectPath: string,
  options?: { hydrate?: boolean; forceFullReload?: boolean },
): Promise<void> {
  ensureHydrationProgressSubscription(useAppStore);
  const desktop = getAsyncShellBridge();
  const hasShellOpen = typeof desktop?.project?.openProjectShell === 'function';
  if (!desktop?.project?.loadProjectDocument && !hasShellOpen) return;

  const read: ProjectMetaRead | null = useAppStore.getState().beginProjectMetaRead(projectPath);
  if (!read) return;
  const hydrate =
    options?.hydrate !== false || useAppStore.getState().projectDocumentHydrated === false;

  try {
    if ((hydrate || options?.forceFullReload) && hasShellOpen) {
      if (options?.forceFullReload) {
        clearSharedShellFlight(useAppStore, projectPath);
      }
      const shellPromise = openOrJoinProjectShell(useAppStore, projectPath);
      const shell = shellPromise ? await shellPromise : null;
      if (!read.isCurrent()) return;
      if (shell) {
        syncingShellEpochStores.add(useAppStore);
        try {
          const state = useAppStore.getState();
          const prevEpoch = state.projectOpenEpoch;
          const nextEpoch =
            typeof prevEpoch === 'number' && Number.isFinite(prevEpoch)
              ? Math.max(prevEpoch, shell.openEpoch)
              : shell.openEpoch;
          if (nextEpoch !== prevEpoch) state.setProjectOpenEpoch?.(nextEpoch);
          if (typeof shell.openEpoch === 'number' && Number.isFinite(shell.openEpoch)) {
            if (state.setActiveHydrationEpoch) state.setActiveHydrationEpoch(shell.openEpoch);
            else if (state.hydrationProgress && state.hydrationProgress.epoch < shell.openEpoch) {
              useAppStore.setState({ hydrationProgress: null });
            }
          }
        } finally {
          syncingShellEpochStores.delete(useAppStore);
        }
        const effectiveStoreEpoch =
          typeof useAppStore.getState().projectOpenEpoch === 'number'
            ? useAppStore.getState().projectOpenEpoch
            : shell.openEpoch;
        read.hydrate(shell.meta);
        const { needsSceneGraphRefresh } = applyShellCreativeAndSceneGraph(useAppStore, shell);
        const storedChapters = chaptersFromStoredRecords(shell.storedChapters);
        const afterShell = useAppStore.getState();
        if (!afterShell.chaptersMetaPending) {
          afterShell.setNovelChapters?.(storedChapters, { persist: false });
        }
        if (hydrate) {
          await afterShell.restoreProjectTabs?.(projectPath);
          if (!read.isCurrent()) return;
        }
        useAppStore.setState({
          projectWordCount: typeof shell.initialWordCount === 'number' ? shell.initialWordCount : 0,
          projectDocumentHydrated: true,
        });
        void useAppStore.getState().refreshStaleChapters?.(projectPath, { notifyColdStart: true });
        scheduleStage2AChapterReconcile(
          useAppStore,
          projectPath,
          effectiveStoreEpoch,
          shell.openEpoch,
          storedChapters,
          needsSceneGraphRefresh,
        );
        return;
      }
    }

    if (!desktop?.project?.loadProjectDocument) {
      if (hydrate && read.isCurrent()) {
        useAppStore.setState({ projectDocumentHydrated: true });
        void useAppStore.getState().refreshWordCount?.();
      }
      return;
    }

    // Fallback path (no openProjectShell): ensure any previous project's watch binding
    // is released before invoking project:load-document(projectPath), preventing
    // cross-project sender binding rejection when switching projects without openProjectShell.
    const lifecycle = getShellLifecycle(useAppStore);
    if (lifecycle.lastWatchedPath && !sameProjectPath(lifecycle.lastWatchedPath, projectPath)) {
      await enqueueShellTransition(lifecycle, async () => {
        if (lifecycle.lastWatchedPath && !sameProjectPath(lifecycle.lastWatchedPath, projectPath)) {
          await unwatchActiveProjectLocked(lifecycle);
        }
      });
      if (!read.isCurrent()) return;
    }

    const doc = await desktop.project.loadProjectDocument(projectPath);
    const current = useAppStore.getState();
    if (!read.isCurrent()) return;
    if (doc) {
      read.hydrate(doc.meta);
      current.loadCreativeFields?.(doc as any);
    }
    await current.refreshSceneGraph?.();
    if (!read.isCurrent()) return;
    const storedChapters = chaptersFromProjectDocument(doc);
    const chapters = await deriveChaptersFromDisk(projectPath, storedChapters);
    const latest = useAppStore.getState();
    if (!read.isCurrent()) return;
    if (!latest.chaptersMetaPending) {
      const { chapters: guardedChapters, hasDirtyChapterTab } = applyDirtyTabsGuardToChapters(
        projectPath,
        chapters as NovelChapterWithOverrides[],
        (latest.novelChapters as NovelChapterWithOverrides[] | undefined) ?? storedChapters,
        latest.openFiles ?? [],
      );
      latest.setNovelChapters?.(guardedChapters, {
        persist:
          !options?.forceFullReload &&
          !hasDirtyChapterTab &&
          JSON.stringify(guardedChapters) !== JSON.stringify(storedChapters),
      });
    }
    if (!hydrate) return;
    await latest.restoreProjectTabs?.(projectPath);
    if (!read.isCurrent()) return;
    useAppStore.setState({ projectDocumentHydrated: true });
    void useAppStore.getState().refreshStaleChapters?.(projectPath, { notifyColdStart: true });
    latest.refreshWordCount?.();
  } catch {
    if (hydrate && read.isCurrent()) {
      useAppStore.setState({ projectDocumentHydrated: true });
    }
  }
}

export function installProjectSubscription(useAppStore: AppStoreApi) {
  if (installedStores.has(useAppStore)) return;
  installedStores.add(useAppStore);

  registerProjectWatchReleaseHandler(useAppStore.getState, (expectedProjectPath, options) =>
    releaseWorkspaceProjectWatch(useAppStore, expectedProjectPath, options),
  );

  registerSilentEpochSyncWrapper(useAppStore.getState, (fn) => {
    syncingShellEpochStores.add(useAppStore);
    try {
      fn();
    } finally {
      syncingShellEpochStores.delete(useAppStore);
    }
  });

  registerWorktreeReloadHandler(async (projectPath: string) => {
    clearSharedShellFlight(useAppStore, projectPath);
    await refreshProjectDocument(useAppStore, projectPath, {
      hydrate: false,
      forceFullReload: true,
    });
  });

  let prevProject: ProjectMeta | null = useAppStore.getState().currentProject ?? null;
  let prevOpenEpoch: number =
    typeof useAppStore.getState().projectOpenEpoch === 'number'
      ? useAppStore.getState().projectOpenEpoch
      : 0;
  let reopenSeq = 0;

  useAppStore.subscribe((state) => {
    const project: ProjectMeta | null = state.currentProject ?? null;
    const openEpoch =
      typeof state.projectOpenEpoch === 'number' ? state.projectOpenEpoch : prevOpenEpoch;
    const prev = prevProject;
    const epochChanged = openEpoch !== prevOpenEpoch;
    prevProject = project;
    prevOpenEpoch = openEpoch;

    if (syncingShellEpochStores.has(useAppStore)) return;
    if (project === prev && !epochChanged) return;

    const isSwitch = !sameProjectPath(project?.path ?? null, prev?.path ?? null);
    const isSamePathReopen = !isSwitch && project !== null && epochChanged;
    if (!isSwitch && !isSamePathReopen) return;

    if (isSamePathReopen) {
      const capturedReopenSeq = ++reopenSeq;
      clearSharedShellFlight(useAppStore, project.path);
      const isSandbox = isShowcaseSandboxProject(project);
      runProjectResets({
        reason: 'reopen',
        previousProjectPath: project.path ?? null,
        nextProjectPath: project.path ?? null,
        previousIsSandbox: isSandbox,
        nextIsSandbox: isSandbox,
        openEpoch,
      });
      useAppStore.setState({
        chapterCandidate: null,
        chapterCandidateStatus: 'idle',
        chapterCandidateError: null,
        hydrationProgress: null,
        activeHydrationEpoch: null,
      } as any);

      state.loadBgTasks?.();

      if (project.path) {
        const reopenPath = project.path;
        claimShellTarget(getShellLifecycle(useAppStore), reopenPath);
        const desktop = getAsyncShellBridge();
        const hasDocBridge =
          typeof desktop?.project?.openProjectShell === 'function' ||
          typeof desktop?.project?.loadProjectDocument === 'function';
        if (hasDocBridge) {
          void (async () => {
            await refreshProjectDocument(useAppStore, reopenPath, {
              hydrate: true,
              forceFullReload: true,
            });
            if (reopenSeq !== capturedReopenSeq) return;
            const after = useAppStore.getState();
            if (!sameProjectPath(after.currentProject?.path, reopenPath)) return;
            if (Array.isArray(after.openFiles) && after.openFiles.length > 0) {
              await after.reloadAllOpenFilesForWorktree?.(reopenPath);
              if (reopenSeq !== capturedReopenSeq) return;
            }
            if (!sameProjectPath(useAppStore.getState().currentProject?.path, reopenPath)) return;
            await useAppStore.getState().loadProjectWritingRulesConfig?.(reopenPath);
          })();
        } else {
          void state.refreshWordCount?.();
        }
      }
      return;
    }

    reopenSeq += 1;
    clearSharedShellFlight(useAppStore, prev?.path ?? undefined);

    if (!project && prev) {
      const prevIsSandbox = isShowcaseSandboxProject(prev);
      runProjectResets({
        reason: prevIsSandbox ? 'sandbox-exit' : 'close',
        previousProjectPath: prev.path ?? null,
        nextProjectPath: null,
        previousIsSandbox: prevIsSandbox,
        nextIsSandbox: false,
        openEpoch,
      });
      useAppStore.setState({
        chapterCandidate: null,
        chapterCandidateStatus: 'idle',
        chapterCandidateError: null,
        hydrationProgress: null,
        activeHydrationEpoch: null,
      } as any);
      if (prev.path) {
        void releaseWorkspaceProjectWatch(useAppStore, prev.path);
      }
      return;
    }

    if (project && project !== prev) {
      const prevIsSandbox = isShowcaseSandboxProject(prev);
      const nextIsSandbox = isShowcaseSandboxProject(project);
      runProjectResets({
        reason: nextIsSandbox ? 'sandbox-enter' : prevIsSandbox ? 'sandbox-exit' : 'switch',
        previousProjectPath: prev?.path ?? null,
        nextProjectPath: project.path ?? null,
        previousIsSandbox: prevIsSandbox,
        nextIsSandbox,
        openEpoch,
      });
      useAppStore.setState({
        chapterCandidate: null,
        chapterCandidateStatus: 'idle',
        chapterCandidateError: null,
        projectDocumentHydrated: false,
        hydrationProgress: null,
        activeHydrationEpoch: null,
      } as any);
      if (!isShowcaseSandboxProject(project)) state.addRecentProject(project);
      state.loadBgTasks();

      if (project.path) {
        claimShellTarget(getShellLifecycle(useAppStore), project.path);
        void refreshProjectDocument(useAppStore, project.path);
      }
    }
  });
}
