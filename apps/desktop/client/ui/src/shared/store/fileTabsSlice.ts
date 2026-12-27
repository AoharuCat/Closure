import type { StateCreator } from 'zustand';
import {
  casConflictTabPatch,
  clearCasFields,
  isChapterMarkdownPath,
  patchTabAfterProvenance,
  runTabCasSave,
  type ChapterCasConflictResponse,
} from './chapterCasSaveHelper';
import { flushPendingEditorContent } from './editorContentFlush';
import { documentBufferRegistry } from './documentBufferRegistry';
import { canonicalProjectPath, stripPathPrefix } from './canonicalProjectPath';
import { sameProjectPath } from './projectRunBusy';
import { registerProjectReset } from './resetRegistry';
import {
  loadProjectSession,
  persistProjectSession,
  type ProjectSessionSnapshot,
} from './workspaceSession';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../features/tour/sandboxGuard';
import { callDesktop, callDesktopOptional, hasDesktopMethod } from '../api/callDesktop';

let tabIdCounter = 0;

export type FileTabKind = 'text' | 'image' | 'docx';

export type FileRevealRequest = {
  line: number;
  column?: number;
  text?: string;
  sourceRange?: { start: number; end: number };
};

export type FileTab = {
  id: string;
  path: string;
  name: string;
  content: string;
  savedContent: string;
  kind?: FileTabKind;
  unloaded?: boolean;
  diskAbsent?: boolean;
  dataUrl?: string;
  externalState?: 'changed' | 'deleted';
  externalChangeId?: string;
  externalOverwriteId?: string;
  casContentHash?: string;
  casBaseContent?: string;
  casConflict?: ChapterCasConflictResponse;
  casError?: 'locked' | 'failed';
  reveal?: FileRevealRequest;
  selectionStart?: number;
  selectionEnd?: number;
  scrollTop?: number;
};

export type RecentlyClosedTab = {
  path: string;
  name: string;
  kind: FileTabKind;
};

const RECENTLY_CLOSED_LIMIT = 10;
const tabPathKey = (p: string) => canonicalProjectPath(p.replace(/^(?:\.[\\/])+/, ''));
const sameTabPath = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && tabPathKey(a) === tabPathKey(b));

export type PendingBulkClose = {
  dirtyPaths: string[];
  action: 'all' | 'other' | 'right';
  keepPath?: string;
};

export type FileTabsSlice = {
  openFiles: FileTab[];
  activeFilePath: string | null;
  recentlyClosed: RecentlyClosedTab[];
  pinnedPaths: Set<string>;
  pendingCloseConfirm: string | null;
  pendingBulkClose: PendingBulkClose | null;
  openFile: (
    path: string,
    name: string,
    content: string,
    options?: {
      kind?: FileTabKind;
      dataUrl?: string;
      reveal?: FileRevealRequest;
      activate?: boolean;
      diskAbsent?: boolean;
    },
  ) => void;
  closeFile: (path: string) => void;
  closeFilesUnder: (pathOrDir: string) => void;
  requestCloseFile: (path: string) => void;
  cancelCloseConfirm: () => void;
  closeOtherFiles: (keepPath: string) => void;
  closeFilesToRight: (anchorPath: string) => void;
  closeAllFiles: () => void;
  confirmBulkClose: (save: boolean) => Promise<void>;
  cancelBulkClose: () => void;
  reopenLastClosedFile: () => Promise<void>;
  cycleActiveFile: (direction: 1 | -1) => void;
  updateFileContent: (path: string, content: string) => void;
  updateFileViewport: (
    path: string,
    viewport: { selectionStart?: number; selectionEnd?: number; scrollTop?: number },
  ) => void;
  renameOpenFile: (oldPath: string, newPath: string, newName: string) => void;
  restoreProjectTabs: (projectPath: string) => Promise<void>;
  ensureFileTabLoaded: (path: string) => Promise<void>;
  discardUnsavedTabEdits: () => void;
  reloadAllOpenFilesForWorktree: (projectPath: string) => Promise<void>;
  saveFile: (
    path: string,
    options?: { acceptExternalChange?: true; forceOverwrite?: boolean },
  ) => Promise<boolean>;
  applyCasMerge: (
    path: string,
    mergedText: string,
    expectedDiskHash: string,
    diskContent: string,
  ) => Promise<boolean>;
  setTabCasConflict: (path: string, conflict: ChapterCasConflictResponse | undefined) => void;
  applyTabProvenanceUpdate: (path: string, writtenContent: string, contentHash: string) => void;
  saveAllOpenFiles: () => Promise<{ failed: string[]; stillDirty?: string[] }>;
  reloadFile: (path: string) => Promise<void>;
  reconcileExternalFile: (
    path: string,
    diskContent: string | null,
    expectedSavedContent: string,
  ) => void;
  markExternalChange: (path: string, kind: 'changed' | 'deleted') => void;
  keepLocalVersion: (path: string, afterConfirmedSave?: boolean) => void;
  clearFileReveal: (path: string) => void;
  hasDirtyFiles: () => boolean;
  togglePinTab: (path: string) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
};

function rememberClosedTab(prev: RecentlyClosedTab[], tab: FileTab): RecentlyClosedTab[] {
  if (tab.kind === 'image') return prev;
  const filtered = prev.filter((t) => !sameTabPath(t.path, tab.path));
  const next: RecentlyClosedTab[] = [
    { path: tab.path, name: tab.name, kind: tab.kind ?? 'text' },
    ...filtered,
  ];
  return next.slice(0, RECENTLY_CLOSED_LIMIT);
}
const rememberClosedTabs = (prev: RecentlyClosedTab[], tabs: FileTab[]) =>
  tabs.reduce(rememberClosedTab, prev);
const dropFromRecentlyClosed = (prev: RecentlyClosedTab[], path: string) =>
  prev.filter((t) => !sameTabPath(t.path, path));

function buildSessionSnapshot(state: FileTabsSlice): ProjectSessionSnapshot {
  const openPathSet = new Set(state.openFiles.map((file) => file.path));
  return {
    version: 1,
    activeFilePath:
      state.activeFilePath && openPathSet.has(state.activeFilePath) ? state.activeFilePath : null,
    pinnedPaths: [...state.pinnedPaths].filter((path) => openPathSet.has(path)),
    openFiles: state.openFiles.map((file) => ({
      path: file.path,
      name: file.name,
      kind: file.kind ?? 'text',
      selectionStart: file.selectionStart,
      selectionEnd: file.selectionEnd,
      scrollTop: file.scrollTop,
    })),
  };
}

const persistProjectTabs = (s: FileTabsSlice & { currentProject?: { path?: string } | null }) => {
  if (s.currentProject?.path) persistProjectSession(s.currentProject.path, buildSessionSnapshot(s));
};
const hasViewportChange = (
  f: FileTab,
  v: { selectionStart?: number; selectionEnd?: number; scrollTop?: number },
) =>
  (v.selectionStart !== undefined && f.selectionStart !== v.selectionStart) ||
  (v.selectionEnd !== undefined && f.selectionEnd !== v.selectionEnd) ||
  (v.scrollTop !== undefined && f.scrollTop !== v.scrollTop);
const VIEWPORT_PERSIST_THROTTLE_MS = 250;
const CLEARED_EXT = {
  externalState: undefined,
  externalChangeId: undefined,
  externalOverwriteId: undefined,
} as const;
export const createFileTabsSlice: StateCreator<FileTabsSlice, [], [], FileTabsSlice> = (
  set,
  get,
  store,
) => {
  let viewportPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let lastViewportPersistAt = 0;
  let projectEpoch = 0;
  let restoreTabsReqSeq = 0;
  let reloadReqSeq = 0;
  const latestReloadSeqByTabId = new Map<string, number>();
  const getCurrentProjectPath = () =>
    (get() as { currentProject?: { path?: string } | null }).currentProject?.path;
  const clearViewportPersistTimer = () => {
    if (viewportPersistTimer !== null) {
      clearTimeout(viewportPersistTimer);
      viewportPersistTimer = null;
    }
  };
  const persist = () => {
    clearViewportPersistTimer();
    lastViewportPersistAt = 0;
    persistProjectTabs(get() as any);
  };
  const patchTab = (path: string, up: (f: FileTab) => FileTab) =>
    set((s) => ({ openFiles: s.openFiles.map((f) => (sameTabPath(f.path, path) ? up(f) : f)) }));
  const persistViewport = () => {
    const now = Date.now();
    const elapsed = now - lastViewportPersistAt;
    if (viewportPersistTimer === null && elapsed >= VIEWPORT_PERSIST_THROTTLE_MS) {
      lastViewportPersistAt = now;
      persistProjectTabs(get() as any);
      return;
    }
    if (viewportPersistTimer !== null) return;
    const targetPath = getCurrentProjectPath();
    viewportPersistTimer = setTimeout(
      () => {
        viewportPersistTimer = null;
        if (getCurrentProjectPath() !== targetPath) return;
        lastViewportPersistAt = Date.now();
        persistProjectTabs(get() as any);
      },
      Math.max(0, VIEWPORT_PERSIST_THROTTLE_MS - elapsed),
    );
  };
  const inFlightTabLoads = new Map<string, Promise<void>>();
  let restoringTabs = false;
  const saveFileWithOutcome = async (
    path: string,
    options?: { acceptExternalChange?: true; forceOverwrite?: boolean },
  ): Promise<'saved' | 'still-dirty' | 'failed'> => {
    if (isSandboxShowcaseMeta((get() as { currentProject?: unknown }).currentProject)) {
      notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
      return 'failed';
    }
    flushPendingEditorContent();
    const file = get().openFiles.find((f) => sameTabPath(f.path, path));
    if (!file || documentBufferRegistry.getMeta(file.path)?.chunkMeta?.eof === false)
      return 'failed';
    if (file.kind === 'image' || file.unloaded) return 'saved';
    const tabId = file.id;
    const targetPath = file.path;
    const contentToSave = file.content;
    const casRes = await runTabCasSave({
      file,
      projectPath: getCurrentProjectPath() ?? '',
      contentToSave,
      options,
      getOpenFiles: () => get().openFiles,
      updateTab: (up) =>
        set((s) => ({
          openFiles: s.openFiles.map((f) => (f.id === tabId && f.path === targetPath ? up(f) : f)),
        })),
      refreshStaleChapters: (get() as unknown as { refreshStaleChapters?: () => Promise<unknown> })
        .refreshStaleChapters,
    });
    if (casRes !== 'unhandled') return casRes;
    try {
      const expected =
        file.externalOverwriteId || options?.acceptExternalChange
          ? await callDesktopOptional('fs', 'readFile', file.path)
          : file.diskAbsent === true
            ? null
            : file.savedContent;
      if (
        expected === undefined ||
        !get().openFiles.some((f) => f.id === tabId && f.path === targetPath)
      )
        return 'failed';
      const ok = await callDesktopOptional('fs', 'writeFile', file.path, contentToSave, expected);
      if (ok !== true) return 'failed';
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.id === tabId && f.path === targetPath
            ? {
                ...f,
                savedContent: contentToSave,
                casBaseContent: contentToSave,
                ...clearCasFields(),
                ...(f.diskAbsent ? { diskAbsent: false } : {}),
                ...(f.externalOverwriteId === file.externalOverwriteId
                  ? { externalOverwriteId: undefined }
                  : {}),
                ...((options?.acceptExternalChange || options?.forceOverwrite) &&
                f.externalChangeId === file.externalChangeId &&
                f.externalState === file.externalState &&
                f.content === contentToSave
                  ? { externalState: undefined }
                  : {}),
              }
            : f,
        ),
      }));
      const current = get().openFiles.find((f) => f.id === tabId && f.path === targetPath);
      if (!current) return 'failed';
      if (isChapterMarkdownPath(targetPath))
        void (
          get() as unknown as { refreshStaleChapters?: () => Promise<unknown> }
        ).refreshStaleChapters?.();
      return current.content === current.savedContent ? 'saved' : 'still-dirty';
    } catch {
      return 'failed';
    }
  };
  // Drop every open tab on project switch so prior-project paths cannot bleed across.
  registerProjectReset(() => {
    projectEpoch += 1;
    restoreTabsReqSeq += 1;
    reloadReqSeq += 1;
    latestReloadSeqByTabId.clear();
    clearViewportPersistTimer();
    lastViewportPersistAt = 0;
    inFlightTabLoads.clear();
    documentBufferRegistry.clear();
    set({
      openFiles: [],
      activeFilePath: null,
      recentlyClosed: [],
      pinnedPaths: new Set(),
      pendingCloseConfirm: null,
      pendingBulkClose: null,
    });
  });
  let prevActivePath: string | null = null;
  store.subscribe((state) => {
    const s = state as FileTabsSlice & {
      mainView?: 'files' | 'page';
      activePage?: string;
      writingChapterId?: string | null;
      splitDirection?: string;
      splitFilePath?: string | null;
      currentProject?: { path?: string } | null;
      novelChapters?: Array<{ id: string; sections?: Array<{ contentFile?: string }> }>;
    };
    const prev = prevActivePath;
    prevActivePath = s.activeFilePath;
    if (restoringTabs) return;
    if (
      s.activeFilePath &&
      (s.mainView === 'files' || (prev !== null && s.activeFilePath !== prev))
    ) {
      const activeTab = s.openFiles.find((f) => f.path === s.activeFilePath);
      if (activeTab?.unloaded) {
        void get().ensureFileTabLoaded(s.activeFilePath);
      }
    }
    if (
      s.mainView === 'files' &&
      s.splitDirection &&
      s.splitDirection !== 'none' &&
      s.splitFilePath
    ) {
      const splitTab = s.openFiles.find((f) => f.path === s.splitFilePath);
      if (splitTab?.unloaded) {
        void get().ensureFileTabLoaded(s.splitFilePath);
      }
    }
    if (
      s.mainView === 'page' &&
      s.activePage === 'writing' &&
      s.writingChapterId &&
      s.currentProject?.path
    ) {
      const ch = s.novelChapters?.find((item) => item.id === s.writingChapterId);
      const rel = ch?.sections?.find((sec) => sec.contentFile)?.contentFile;
      if (rel) {
        const cleanRoot = s.currentProject.path.replace(/\\/g, '/').replace(/\/+$/, '');
        const fullPath = `${cleanRoot}/${rel.replace(/^\/+/, '')}`;
        const chapterTab = s.openFiles.find((f) => f.path.replace(/\\/g, '/') === fullPath);
        if (chapterTab?.unloaded) {
          void get().ensureFileTabLoaded(chapterTab.path);
        }
      }
    }
  });
  return {
    openFiles: [],
    activeFilePath: null,
    recentlyClosed: [],
    pinnedPaths: new Set(),
    pendingCloseConfirm: null,
    pendingBulkClose: null,
    openFile: (path, name, content, options) => {
      const activate = options?.activate !== false;
      const state = get();
      const existing = state.openFiles.find((f) => sameTabPath(f.path, path));
      const targetPath = existing ? existing.path : path;
      if (activate && !sameTabPath(get().activeFilePath, targetPath)) flushPendingEditorContent();
      const activation = activate ? { activeFilePath: targetPath, mainView: 'files' } : {};
      if (existing) {
        const hydrateLazyWithProvided = existing.unloaded && content.length > 0;
        const shouldUpdateTabs = Boolean(options?.reveal || hydrateLazyWithProvided);
        (set as any)({
          ...activation,
          recentlyClosed: dropFromRecentlyClosed(state.recentlyClosed, targetPath),
          ...(shouldUpdateTabs
            ? {
                openFiles: state.openFiles.map((f) =>
                  sameTabPath(f.path, targetPath)
                    ? {
                        ...f,
                        ...(options?.reveal ? { reveal: options.reveal } : {}),
                        ...(hydrateLazyWithProvided
                          ? { content, savedContent: content, unloaded: undefined }
                          : {}),
                      }
                    : f,
                ),
              }
            : {}),
        });
        persist();
        if (existing.unloaded && !hydrateLazyWithProvided)
          void get().ensureFileTabLoaded(targetPath);
        return;
      }
      // Keep the on-disk text verbatim.
      const tab: FileTab = {
        id: `tab-${++tabIdCounter}`,
        path,
        name,
        content,
        savedContent: content,
        casBaseContent: content,
        kind: options?.kind ?? 'text',
        dataUrl: options?.dataUrl,
        reveal: options?.reveal,
        ...(options?.diskAbsent ? { diskAbsent: true } : {}),
      };
      (set as any)({
        openFiles: [...state.openFiles, tab],
        ...activation,
        recentlyClosed: dropFromRecentlyClosed(state.recentlyClosed, path),
      });
      persist();
    },
    closeFile: (path) => {
      const state = get();
      const idx = state.openFiles.findIndex((f) => sameTabPath(f.path, path));
      if (idx === -1) return;
      const closing = state.openFiles[idx];
      const next = state.openFiles.filter((f) => !sameTabPath(f.path, path));
      let nextActive = state.activeFilePath;
      if (sameTabPath(state.activeFilePath, path)) {
        nextActive =
          next.length === 0
            ? null
            : idx >= next.length
              ? next[next.length - 1].path
              : next[idx].path;
      }
      set({
        openFiles: next,
        activeFilePath: nextActive,
        recentlyClosed: rememberClosedTab(state.recentlyClosed, closing),
        pendingCloseConfirm: sameTabPath(state.pendingCloseConfirm, path)
          ? null
          : state.pendingCloseConfirm,
      });
      persist();
    },
    requestCloseFile: (path) => {
      flushPendingEditorContent();
      const tab = get().openFiles.find((f) => sameTabPath(f.path, path));
      if (!tab) return;
      if (tab.kind === 'text' && tab.content !== tab.savedContent)
        set({ pendingCloseConfirm: tab.path });
      else get().closeFile(tab.path);
    },
    cancelCloseConfirm: () => {
      set({ pendingCloseConfirm: null });
    },
    closeOtherFiles: (keepPath) => {
      flushPendingEditorContent();
      const state = get();
      const keep = state.openFiles.find((f) => sameTabPath(f.path, keepPath));
      if (!keep) return;
      const closing = state.openFiles.filter((f) => !sameTabPath(f.path, keep.path));
      const dirty = closing.filter((f) => f.kind === 'text' && f.content !== f.savedContent);
      if (dirty.length > 0) {
        set({
          pendingBulkClose: {
            dirtyPaths: dirty.map((f) => f.path),
            action: 'other',
            keepPath: keep.path,
          },
        });
        return;
      }
      set({
        openFiles: [keep],
        activeFilePath: keep.path,
        recentlyClosed: rememberClosedTabs(state.recentlyClosed, closing),
      });
      persist();
    },
    closeFilesToRight: (anchorPath) => {
      flushPendingEditorContent();
      const state = get();
      const idx = state.openFiles.findIndex((f) => sameTabPath(f.path, anchorPath));
      if (idx === -1) return;
      const targetAnchor = state.openFiles[idx].path;
      const remaining = state.openFiles.slice(0, idx + 1);
      const closing = state.openFiles.slice(idx + 1);
      const dirty = closing.filter((f) => f.kind === 'text' && f.content !== f.savedContent);
      if (dirty.length > 0) {
        set({
          pendingBulkClose: {
            dirtyPaths: dirty.map((f) => f.path),
            action: 'right',
            keepPath: targetAnchor,
          },
        });
        return;
      }
      const nextActive =
        state.activeFilePath && !remaining.some((f) => sameTabPath(f.path, state.activeFilePath))
          ? targetAnchor
          : state.activeFilePath;
      set({
        openFiles: remaining,
        activeFilePath: nextActive,
        recentlyClosed: rememberClosedTabs(state.recentlyClosed, closing),
      });
      persist();
    },
    closeAllFiles: () => {
      flushPendingEditorContent();
      const state = get();
      const dirty = state.openFiles.filter(
        (f) => f.kind === 'text' && f.content !== f.savedContent,
      );
      if (dirty.length > 0) {
        set({ pendingBulkClose: { dirtyPaths: dirty.map((f) => f.path), action: 'all' } });
        return;
      }
      set({
        openFiles: [],
        activeFilePath: null,
        recentlyClosed: rememberClosedTabs(state.recentlyClosed, state.openFiles),
      });
      persist();
    },
    async confirmBulkClose(save) {
      const bulk = get().pendingBulkClose;
      if (!bulk) return;
      if (save) {
        let remaining = bulk.dirtyPaths;
        for (let round = 0; round < 4 && remaining.length > 0; round++) {
          const res = await Promise.all(
            remaining.map(async (p) => ({ p, o: await saveFileWithOutcome(p) })),
          );
          if (get().pendingBulkClose !== bulk || res.some((r) => r.o === 'failed')) return;
          remaining = res.filter((r) => r.o === 'still-dirty').map((r) => r.p);
        }
        if (remaining.length > 0) return;
      }
      set({ pendingBulkClose: null });
      // Re-execute the close operation (now all dirty files are saved or discardable)
      const state = get();
      if (bulk.action === 'all') {
        set({
          openFiles: [],
          activeFilePath: null,
          recentlyClosed: rememberClosedTabs(state.recentlyClosed, state.openFiles),
        });
        persist();
      } else if (bulk.action === 'other' && bulk.keepPath) {
        const keep = state.openFiles.find((f) => sameTabPath(f.path, bulk.keepPath));
        if (keep) {
          set({
            openFiles: [keep],
            activeFilePath: keep.path,
            recentlyClosed: rememberClosedTabs(
              state.recentlyClosed,
              state.openFiles.filter((f) => !sameTabPath(f.path, keep.path)),
            ),
          });
          persist();
        }
      } else if (bulk.action === 'right' && bulk.keepPath) {
        const idx = state.openFiles.findIndex((f) => sameTabPath(f.path, bulk.keepPath));
        if (idx !== -1) {
          const remaining = state.openFiles.slice(0, idx + 1);
          const nextActive =
            state.activeFilePath &&
            !remaining.some((f) => sameTabPath(f.path, state.activeFilePath))
              ? state.openFiles[idx].path
              : state.activeFilePath;
          set({
            openFiles: remaining,
            activeFilePath: nextActive,
            recentlyClosed: rememberClosedTabs(
              state.recentlyClosed,
              state.openFiles.slice(idx + 1),
            ),
          });
          persist();
        }
      }
    },
    cancelBulkClose: () => set({ pendingBulkClose: null }),
    reopenLastClosedFile: async () => {
      const state = get();
      const last = state.recentlyClosed[0];
      if (!last) return;
      const rest = state.recentlyClosed.slice(1);
      if (last.kind === 'image' || last.kind === 'docx') {
        set({ recentlyClosed: rest });
        return;
      }
      const originProjectPath = (state as { currentProject?: { path?: string } | null })
        .currentProject?.path;
      const originEpoch = projectEpoch;
      const content = await callDesktopOptional('fs', 'readFile', last.path);
      const currentProjectPath = (get() as { currentProject?: { path?: string } | null })
        .currentProject?.path;
      if (projectEpoch !== originEpoch || !sameProjectPath(currentProjectPath, originProjectPath))
        return;
      if (content === null || content === undefined) {
        set((s) => ({ recentlyClosed: dropFromRecentlyClosed(s.recentlyClosed, last.path) }));
        return;
      }
      get().openFile(last.path, last.name, content, { kind: 'text' });
      set((s) => ({ recentlyClosed: dropFromRecentlyClosed(s.recentlyClosed, last.path) }));
    },
    cycleActiveFile: (direction) => {
      flushPendingEditorContent();
      const state = get();
      if (state.openFiles.length < 2) return;
      const idx = state.activeFilePath
        ? state.openFiles.findIndex((f) => f.path === state.activeFilePath)
        : 0;
      const nextIdx = (idx + direction + state.openFiles.length) % state.openFiles.length;
      set({ activeFilePath: state.openFiles[nextIdx].path });
      persist();
    },
    updateFileContent: (path, content) => {
      if (isSandboxShowcaseMeta((get() as { currentProject?: unknown }).currentProject)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          sameTabPath(f.path, path) ? { ...f, content, unloaded: undefined } : f,
        ),
      }));
    },
    updateFileViewport: (path, viewport) => {
      const state = get();
      const current = state.openFiles.find((f) => sameTabPath(f.path, path));
      if (!current || !hasViewportChange(current, viewport)) return;
      const patch: Partial<Pick<FileTab, 'selectionStart' | 'selectionEnd' | 'scrollTop'>> = {};
      if (viewport.selectionStart !== undefined) patch.selectionStart = viewport.selectionStart;
      if (viewport.selectionEnd !== undefined) patch.selectionEnd = viewport.selectionEnd;
      if (viewport.scrollTop !== undefined) patch.scrollTop = viewport.scrollTop;
      set({
        openFiles: state.openFiles.map((f) => (sameTabPath(f.path, path) ? { ...f, ...patch } : f)),
      });
      persistViewport();
    },
    renameOpenFile: (oldPath, newPath, newName) => {
      const state = get();
      const splitFilePath: string | null = (state as any).splitFilePath ?? null;
      const stripLead = (p: string) => p.replace(/^(?:\.[\\/])+/, '');
      const rebase = (p: string): string | null => {
        const rest = stripPathPrefix(stripLead(p), stripLead(oldPath));
        if (rest === null) return null;
        return rest === '' ? newPath : `${newPath.replace(/\\/g, '/').replace(/\/+$/, '')}/${rest}`;
      };
      const affected = state.openFiles.some((f) => rebase(f.path) !== null);
      if (!affected && (splitFilePath === null || rebase(splitFilePath) === null)) return;
      const nextPinned = new Set(state.pinnedPaths);
      for (const p of state.pinnedPaths) {
        const np = rebase(p);
        if (np !== null) {
          nextPinned.delete(p);
          nextPinned.add(np);
        }
      }
      const nextActive = state.activeFilePath
        ? (rebase(state.activeFilePath) ?? state.activeFilePath)
        : state.activeFilePath;
      const nextSplit = splitFilePath ? (rebase(splitFilePath) ?? splitFilePath) : splitFilePath;
      (set as any)({
        openFiles: state.openFiles.map((f) => {
          const np = rebase(f.path);
          if (np === null) return f;
          return sameTabPath(f.path, oldPath)
            ? { ...f, path: np, name: newName }
            : { ...f, path: np };
        }),
        activeFilePath: nextActive,
        splitFilePath: nextSplit,
        pinnedPaths: nextPinned,
      });
      persist();
    },
    restoreProjectTabs: async (projectPath) => {
      const capturedEpoch = projectEpoch;
      const reqSeq = ++restoreTabsReqSeq;
      const isCurrentRestoreScope = () =>
        capturedEpoch === projectEpoch &&
        reqSeq === restoreTabsReqSeq &&
        sameProjectPath(getCurrentProjectPath(), projectPath);
      if (!isCurrentRestoreScope()) return;
      const curPath = getCurrentProjectPath();
      const snapshot =
        loadProjectSession(projectPath) ??
        (curPath && curPath !== projectPath ? loadProjectSession(curPath) : null);
      if (!snapshot || snapshot.openFiles.length === 0) return;
      const candidates = snapshot.openFiles.filter((saved) => saved.kind !== 'image');
      if (candidates.length === 0) return;
      // Only immediately read the single active visible tab; inactive tabs mount unloaded and read on demand.
      const eagerPathSet = new Set<string>();
      const loadedContentByPath = new Map<string, string>();
      const missingPathSet = new Set<string>();
      const loadSingleCandidate = async (saved: (typeof candidates)[number]): Promise<boolean> => {
        eagerPathSet.add(saved.path);
        if (saved.kind === 'text') {
          const raw = await callDesktopOptional('fs', 'readFile', saved.path);
          if (!isCurrentRestoreScope()) return false;
          if (typeof raw !== 'string') {
            missingPathSet.add(saved.path);
            return true;
          }
          loadedContentByPath.set(saved.path, raw);
          return true;
        }
        if (saved.kind === 'docx') {
          const html = await callDesktopOptional('fs', 'docxToHtml', saved.path);
          if (!isCurrentRestoreScope()) return false;
          loadedContentByPath.set(saved.path, typeof html === 'string' ? html : '');
          return true;
        }
        return true;
      };
      if (snapshot.activeFilePath !== null) {
        const activeSaved = candidates.find((c) => c.path === snapshot.activeFilePath);
        if (activeSaved && !(await loadSingleCandidate(activeSaved))) return;
        if (!activeSaved || missingPathSet.has(activeSaved.path)) {
          const fallback = candidates.find((c) => !missingPathSet.has(c.path));
          if (fallback && !(await loadSingleCandidate(fallback))) return;
        }
      }
      if (!isCurrentRestoreScope()) return;
      const liveState = get() as FileTabsSlice & { mainView?: 'files' | 'page' };
      const liveByPath = new Map(liveState.openFiles.map((f) => [tabPathKey(f.path), f]));
      const merged: FileTab[] = [];
      const placedPaths = new Set<string>();
      for (const saved of candidates) {
        if (missingPathSet.has(saved.path)) continue;
        const existing = liveByPath.get(tabPathKey(saved.path));
        if (existing) {
          merged.push(existing);
          placedPaths.add(tabPathKey(existing.path));
          continue;
        }
        const isLoaded = eagerPathSet.has(saved.path);
        const content = isLoaded ? (loadedContentByPath.get(saved.path) ?? '') : '';
        merged.push({
          id: `tab-${++tabIdCounter}`,
          path: saved.path,
          name: saved.name,
          content,
          savedContent: content,
          kind: saved.kind,
          ...(isLoaded ? {} : { unloaded: true }),
          selectionStart: saved.selectionStart,
          selectionEnd: saved.selectionEnd,
          scrollTop: saved.scrollTop,
        });
        placedPaths.add(tabPathKey(saved.path));
      }
      for (const existing of liveState.openFiles) {
        if (!placedPaths.has(tabPathKey(existing.path))) {
          merged.push(existing);
          placedPaths.add(tabPathKey(existing.path));
        }
      }
      const pinnedPaths = new Set(
        [...liveState.pinnedPaths, ...snapshot.pinnedPaths].filter((p) =>
          placedPaths.has(tabPathKey(p)),
        ),
      );
      const userHasActiveTab = Boolean(
        liveState.activeFilePath &&
          liveState.openFiles.some((f) => sameTabPath(f.path, liveState.activeFilePath)),
      );
      const savedActiveRestored =
        snapshot.activeFilePath !== null && placedPaths.has(tabPathKey(snapshot.activeFilePath));
      const activeFilePath = userHasActiveTab
        ? liveState.activeFilePath
        : savedActiveRestored
          ? snapshot.activeFilePath
          : (merged[0]?.path ?? null);
      restoringTabs = true;
      try {
        (set as any)({
          openFiles: merged,
          activeFilePath,
          pinnedPaths,
          // 若用户在恢复期已手动打开并激活新标签则保留当前视图；无激活标签或未能恢复时留在页面视图。
          mainView: userHasActiveTab
            ? liveState.mainView
            : savedActiveRestored
              ? 'files'
              : liveState.mainView,
        });
      } finally {
        restoringTabs = false;
      }
      persist();
    },

    ensureFileTabLoaded: async (path) => {
      const tab = get().openFiles.find((f) => sameTabPath(f.path, path));
      if (!tab || !tab.unloaded) return;
      const targetPath = tab.path;
      const existingFlight = inFlightTabLoads.get(targetPath);
      if (existingFlight) return existingFlight;

      const capturedTabId = tab.id;
      const capturedProjectPath = (get() as any).currentProject?.path;
      const flightRef: { current?: Promise<void> } = {};
      const flight = (async () => {
        try {
          if (tab.kind === 'docx') {
            const html = await callDesktopOptional('fs', 'docxToHtml', targetPath);
            if ((get() as any).currentProject?.path !== capturedProjectPath) return;
            const content = typeof html === 'string' ? html : '';
            set((s) => ({
              openFiles: s.openFiles.map((f) =>
                f.id === capturedTabId && f.path === targetPath && f.unloaded
                  ? { ...f, content, savedContent: content, unloaded: undefined }
                  : f,
              ),
            }));
            return;
          }
          const raw = await callDesktopOptional('fs', 'readFile', targetPath);
          if ((get() as any).currentProject?.path !== capturedProjectPath) return;
          if (typeof raw !== 'string') {
            if (
              get().openFiles.some(
                (f) => f.id === capturedTabId && f.path === targetPath && f.unloaded,
              )
            ) {
              get().closeFile(targetPath);
            }
            return;
          }
          set((s) => ({
            openFiles: s.openFiles.map((f) =>
              f.id === capturedTabId && f.path === targetPath && f.unloaded
                ? {
                    ...f,
                    content: raw,
                    savedContent: raw,
                    casBaseContent: raw,
                    ...clearCasFields(),
                    unloaded: undefined,
                  }
                : f,
            ),
          }));
        } catch {
          // Leave tab unloaded so a subsequent retry can re-attempt disk read
        } finally {
          if (inFlightTabLoads.get(targetPath) === flightRef.current) {
            inFlightTabLoads.delete(targetPath);
          }
        }
      })();
      flightRef.current = flight;
      inFlightTabLoads.set(targetPath, flight);
      return flight;
    },

    discardUnsavedTabEdits: () => {
      flushPendingEditorContent();
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.kind === 'text' && !f.unloaded
            ? {
                ...f,
                content: f.savedContent,
                casBaseContent: f.savedContent,
                ...clearCasFields(),
                ...CLEARED_EXT,
              }
            : f,
        ),
        pendingCloseConfirm: null,
        pendingBulkClose: null,
      }));
    },

    reloadAllOpenFilesForWorktree: async (projectPath) => {
      const isCurrent = () => (get() as any).currentProject?.path === projectPath;
      if (!isCurrent()) return;
      inFlightTabLoads.clear();
      const tabsSnapshot = [...get().openFiles];
      for (const tab of tabsSnapshot) {
        if (!isCurrent()) return;
        if (tab.kind === 'image') continue;
        if (tab.unloaded) {
          if (hasDesktopMethod('fs', 'pathExists')) {
            try {
              const exists = await callDesktop('fs', 'pathExists', tab.path);
              if (!isCurrent()) return;
              if (exists === false) get().closeFile(tab.path);
            } catch {
              // Keep unloaded tab on transient probe errors
            }
          }
          continue;
        }
        if (tab.kind === 'docx') {
          try {
            const html = await callDesktopOptional('fs', 'docxToHtml', tab.path);
            if (!isCurrent()) return;
            if (html == null) {
              get().closeFile(tab.path);
            } else {
              set((s) => ({
                openFiles: s.openFiles.map((f) =>
                  f.id === tab.id && f.path === tab.path
                    ? {
                        ...f,
                        content: html,
                        savedContent: html,
                        unloaded: undefined,
                        ...CLEARED_EXT,
                      }
                    : f,
                ),
              }));
            }
          } catch {
            // Ignore transient docx reload error
          }
          continue;
        }
        if (!hasDesktopMethod('fs', 'readFile')) {
          continue;
        }
        try {
          const raw = await callDesktop('fs', 'readFile', tab.path);
          if (!isCurrent()) return;
          if (raw === null) {
            get().closeFile(tab.path);
          } else if (typeof raw === 'string') {
            set((s) => ({
              openFiles: s.openFiles.map((f) =>
                f.id === tab.id && f.path === tab.path
                  ? {
                      ...f,
                      content: raw,
                      savedContent: raw,
                      casBaseContent: raw,
                      ...clearCasFields(),
                      unloaded: undefined,
                      ...(f.diskAbsent ? { diskAbsent: false } : {}),
                      ...CLEARED_EXT,
                    }
                  : f,
              ),
            }));
          }
        } catch {
          // Ignore transient read error
        }
      }
    },

    closeFilesUnder: (pathOrDir) => {
      const key = tabPathKey(pathOrDir);
      const prefix = key.endsWith('/') ? key : `${key}/`;
      const toClose = get().openFiles.filter((f) => {
        const fk = tabPathKey(f.path);
        return fk === key || fk.startsWith(prefix);
      });
      for (const tab of toClose) get().closeFile(tab.path);
    },

    saveFile: async (path, options) => (await saveFileWithOutcome(path, options)) === 'saved',
    applyCasMerge: async (path, mergedText, expectedDiskHash, diskContent) => {
      flushPendingEditorContent();
      const tab = get().openFiles.find((f) => sameTabPath(f.path, path));
      if (!tab) return false;
      patchTab(tab.path, (f) =>
        f.id === tab.id
          ? {
              ...f,
              content: mergedText,
              casContentHash: expectedDiskHash,
              casBaseContent: diskContent,
            }
          : f,
      );
      return (await saveFileWithOutcome(tab.path, { acceptExternalChange: true })) === 'saved';
    },
    setTabCasConflict: (path, conflict) =>
      patchTab(path, (f) =>
        conflict
          ? { ...f, ...casConflictTabPatch(conflict) }
          : { ...f, casConflict: undefined, casError: undefined },
      ),
    applyTabProvenanceUpdate: (path, writtenContent, contentHash) =>
      patchTab(path, (f) => patchTabAfterProvenance(f, writtenContent, contentHash)),

    saveAllOpenFiles: async () => {
      flushPendingEditorContent();
      const dirty = get().openFiles.filter(
        (f) => f.kind === 'text' && !f.unloaded && f.content !== f.savedContent,
      );
      const results = await Promise.all(
        dirty.map(async (f) => ({ path: f.path, outcome: await saveFileWithOutcome(f.path) })),
      );
      const failed = results.filter((r) => r.outcome === 'failed').map((r) => r.path);
      const stillDirty = results.filter((r) => r.outcome === 'still-dirty').map((r) => r.path);
      return stillDirty.length > 0 ? { failed, stillDirty } : { failed };
    },

    async reloadFile(path) {
      const tab = get().openFiles.find((f) => sameTabPath(f.path, path));
      if (!tab || tab.kind !== 'text') return;
      const targetPath = tab.path;
      const capturedEpoch = projectEpoch;
      const capturedProjectPath = getCurrentProjectPath();
      const capturedTabId = tab.id;
      const reqSeq = ++reloadReqSeq;
      latestReloadSeqByTabId.set(capturedTabId, reqSeq);
      try {
        const raw = await callDesktopOptional('fs', 'readFile', targetPath);
        if (typeof raw !== 'string') return;
        if (
          capturedEpoch !== projectEpoch ||
          latestReloadSeqByTabId.get(capturedTabId) !== reqSeq ||
          !sameProjectPath(getCurrentProjectPath(), capturedProjectPath) ||
          !get().openFiles.some((f) => f.id === capturedTabId && f.path === targetPath)
        )
          return;
        set((s) => ({
          openFiles: s.openFiles.map((f) =>
            f.id === capturedTabId && f.path === targetPath
              ? {
                  ...f,
                  content: raw,
                  savedContent: raw,
                  casBaseContent: raw,
                  ...clearCasFields(),
                  unloaded: undefined,
                  ...(f.diskAbsent ? { diskAbsent: false } : {}),
                  externalState: undefined,
                  externalOverwriteId: undefined,
                }
              : f,
          ),
        }));
      } catch {
        /* ignore read errors */
      } finally {
        if (latestReloadSeqByTabId.get(capturedTabId) === reqSeq)
          latestReloadSeqByTabId.delete(capturedTabId);
      }
    },

    reconcileExternalFile: (path, diskContent, expectedSavedContent) => {
      flushPendingEditorContent();
      const syncDisk = (file: FileTab, text: string): FileTab => ({
        ...file,
        content: text,
        savedContent: text,
        casBaseContent: text,
        ...clearCasFields(),
        unloaded: undefined,
        ...(file.diskAbsent ? { diskAbsent: false } : {}),
        externalState: undefined,
      });
      set((state) => ({
        openFiles: state.openFiles.map((file) => {
          if (!sameTabPath(file.path, path) || file.kind !== 'text') return file;
          if (diskContent === null) {
            if (file.unloaded) return file.diskAbsent ? file : { ...file, diskAbsent: true };
            if (file.savedContent !== expectedSavedContent || file.content !== file.savedContent) {
              return {
                ...file,
                externalState: 'deleted',
                externalChangeId: crypto.randomUUID(),
                externalOverwriteId: undefined,
              };
            }
            return file.diskAbsent
              ? file
              : { ...file, diskAbsent: true, externalOverwriteId: undefined };
          }
          if (file.unloaded) return syncDisk(file, diskContent);
          if (diskContent === file.savedContent && !file.diskAbsent) return file;
          if (file.savedContent !== expectedSavedContent || file.content !== file.savedContent) {
            return {
              ...file,
              ...(file.diskAbsent ? { diskAbsent: false } : {}),
              externalState: 'changed',
              externalChangeId: crypto.randomUUID(),
              externalOverwriteId: undefined,
            };
          }
          return syncDisk(file, diskContent);
        }),
      }));
      persist();
    },

    markExternalChange: (path, kind) =>
      patchTab(path, (f) => ({
        ...f,
        externalState: kind,
        externalChangeId: crypto.randomUUID(),
        externalOverwriteId: undefined,
      })),
    keepLocalVersion: (path, afterConfirmedSave = false) =>
      patchTab(path, (f) => ({
        ...f,
        externalState: undefined,
        externalOverwriteId: afterConfirmedSave ? undefined : crypto.randomUUID(),
      })),

    clearFileReveal: (path) => {
      const state = get();
      const tab = state.openFiles.find((f) => sameTabPath(f.path, path));
      if (!tab || !tab.reveal) return;
      set({
        openFiles: state.openFiles.map((f) =>
          sameTabPath(f.path, path) ? { ...f, reveal: undefined } : f,
        ),
      });
    },

    hasDirtyFiles: () => {
      // Include keystrokes still sitting in a mounted editor's debounce buffer.
      flushPendingEditorContent();
      return get().openFiles.some(
        (f) => f.kind === 'text' && !f.unloaded && f.content !== f.savedContent,
      );
    },

    togglePinTab: (path) => {
      const state = get();
      const key = state.openFiles.find((f) => sameTabPath(f.path, path))?.path ?? path;
      const next = new Set(state.pinnedPaths);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      // Sort: pinned tabs first, preserve relative order within each group
      const pinned = state.openFiles.filter((f) => next.has(f.path));
      const unpinned = state.openFiles.filter((f) => !next.has(f.path));
      set({ pinnedPaths: next, openFiles: [...pinned, ...unpinned] });
      persist();
    },

    reorderTabs: (fromIndex, toIndex) => {
      const state = get();
      if (fromIndex === toIndex) return;
      const files = [...state.openFiles];
      const moved = files[fromIndex];
      if (!moved) return;
      const [removed] = files.splice(fromIndex, 1);
      files.splice(toIndex, 0, removed);
      // Keep pinned tabs ahead of unpinned ones.
      if (state.pinnedPaths.size > 0) {
        const pinned = files.filter((f) => state.pinnedPaths.has(f.path));
        const unpinned = files.filter((f) => !state.pinnedPaths.has(f.path));
        set({ openFiles: [...pinned, ...unpinned] });
        persist();
        return;
      }
      set({ openFiles: files });
      persist();
    },
  };
};
