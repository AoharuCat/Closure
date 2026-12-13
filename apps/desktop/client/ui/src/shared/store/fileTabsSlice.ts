import type { StateCreator } from 'zustand';
import { flushPendingEditorContent } from './editorContentFlush';
import { documentBufferRegistry } from './documentBufferRegistry';
import { sameProjectPath } from './projectRunBusy';
import { registerProjectReset } from './resetRegistry';
import {
  loadProjectSession,
  persistProjectSession,
  type ProjectSessionSnapshot,
} from './workspaceSession';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../../features/tour/sandboxGuard';

let tabIdCounter = 0;

export type FileTabKind = 'text' | 'image' | 'docx';

/**
 * Pending jump-to-position request on a tab (C1.2 CR-004：lint issue 点击定位).
 * Consumed exactly once by whichever editor mounts for the tab (Tiptap /
 * CodeEditor), then cleared via `clearFileReveal`. Transient — deliberately
 * excluded from the session snapshot.
 *
 * - line：1-based 源文本行（lint span 语义，码点列）。
 * - column：1-based 码点列（可选，行内光标偏移）。
 * - text：命中原串（可选）——编辑器优先按文本精确定位（markdown 渲染块结构与源文本行
 *   非一一对应，文本匹配比行号换算可靠）；缺省/未命中降级到行号近似（滚动到段落）。
 */
export type FileRevealRequest = {
  line: number;
  column?: number;
  text?: string;
  /** Exact UTF-16 offsets in textarea.value: CRLF normalized to LF, leading BOM retained. */
  sourceRange?: { start: number; end: number };
};

export type FileTab = {
  id: string;
  path: string;
  name: string;
  content: string;
  savedContent: string;
  kind?: FileTabKind;
  /** True when restored as an inactive background tab whose body has not been read from disk yet. */
  unloaded?: boolean;
  /** True when opened for a file absent on disk; first save uses CAS expected=null to create it. */
  diskAbsent?: boolean;
  /** For image tabs: data URL (`data:image/png;base64,...`) used for rendering. */
  dataUrl?: string;
  /**
   * Set when the file changed on disk outside the editor while this tab has
   * unsaved edits ('changed'), or was deleted on disk ('deleted'). Drives the
   * conflict banner. Cleared on reload or when the user keeps their version.
   */
  externalState?: 'changed' | 'deleted';
  /** Transient identity of the latest conflict; a previous save cannot acknowledge it. */
  externalChangeId?: string;
  /** One explicit Keep mine action; transient and consumed only by its acknowledged save. */
  externalOverwriteId?: string;
  /** Pending one-shot reveal (jump to line) — see {@link FileRevealRequest}. */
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
  /** Path of a file waiting on a "save before close?" confirmation. */
  pendingCloseConfirm: string | null;
  /** Bulk close operation waiting on dirty-file confirmation. */
  pendingBulkClose: PendingBulkClose | null;
  /**
   * 打开（或复用）文件标签。`activate` 缺省 true = 激活该标签并切到文件视图（既有行为）；
   * `activate:false`（W11a，design §16.2）= 只把文件放进 `openFiles`（自动保存 / 脏标记 /
   * 外部改动横幅 / 关闭确认沿用同一套，照常进会话快照），不动 `mainView` / `activeFilePath`
   * ——供页面自带列表（写作章节列、设定文档列）在页内详情区编辑。
   */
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
  /** Force-close the given file and any open files nested under it (used after a
   *  file/dir is deleted on disk, so no "ghost" tab can re-create it). */
  closeFilesUnder: (pathOrDir: string) => void;
  /** Close `path` if clean, otherwise set `pendingCloseConfirm` for UI to handle. */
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
  saveFile: (path: string, options?: { acceptExternalChange: true }) => Promise<boolean>;
  saveAllOpenFiles: () => Promise<{ failed: string[]; stillDirty?: string[] }>;
  reloadFile: (path: string) => Promise<void>;
  reconcileExternalFile: (
    path: string,
    diskContent: string | null,
    expectedSavedContent: string,
  ) => void;
  /** Flag a tab as changed/deleted on disk while it had unsaved edits. */
  markExternalChange: (path: string, kind: 'changed' | 'deleted') => void;
  /** Dismiss the external-change banner, keeping the in-editor (unsaved) version. */
  keepLocalVersion: (path: string, afterConfirmedSave?: boolean) => void;
  /** Clear a pending one-shot reveal after the editor consumed it (CR-004). */
  clearFileReveal: (path: string) => void;
  hasDirtyFiles: () => boolean;
  togglePinTab: (path: string) => void;
  reorderTabs: (fromIndex: number, toIndex: number) => void;
};

function rememberClosedTab(prev: RecentlyClosedTab[], tab: FileTab): RecentlyClosedTab[] {
  if (tab.kind === 'image') return prev;
  const filtered = prev.filter((t) => t.path !== tab.path);
  const next: RecentlyClosedTab[] = [
    { path: tab.path, name: tab.name, kind: tab.kind ?? 'text' },
    ...filtered,
  ];
  return next.slice(0, RECENTLY_CLOSED_LIMIT);
}

const rememberClosedTabs = (prev: RecentlyClosedTab[], tabs: FileTab[]) =>
  tabs.reduce(rememberClosedTab, prev);

function dropFromRecentlyClosed(prev: RecentlyClosedTab[], path: string): RecentlyClosedTab[] {
  return prev.filter((t) => t.path !== path);
}

function buildSessionSnapshot(state: FileTabsSlice): ProjectSessionSnapshot {
  const openPathSet = new Set(state.openFiles.map((file) => file.path));
  return {
    version: 1,
    // W11a：只有页内打开（activate:false）的文件时 activeFilePath 为 null——如实记 null，
    // 重开项目时不因这些「后台」标签把作者从页面切到文件视图。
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

function persistProjectTabs(
  state: FileTabsSlice & { currentProject?: { path?: string } | null },
): void {
  const projectPath = state.currentProject?.path;
  if (!projectPath) return;
  persistProjectSession(projectPath, buildSessionSnapshot(state));
}

function hasViewportChange(
  file: FileTab,
  viewport: { selectionStart?: number; selectionEnd?: number; scrollTop?: number },
): boolean {
  return (
    (viewport.selectionStart !== undefined && file.selectionStart !== viewport.selectionStart) ||
    (viewport.selectionEnd !== undefined && file.selectionEnd !== viewport.selectionEnd) ||
    (viewport.scrollTop !== undefined && file.scrollTop !== viewport.scrollTop)
  );
}

const VIEWPORT_PERSIST_THROTTLE_MS = 250;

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
  const persistViewport = () => {
    const now = Date.now();
    const elapsed = now - lastViewportPersistAt;
    if (viewportPersistTimer === null && elapsed >= VIEWPORT_PERSIST_THROTTLE_MS) {
      lastViewportPersistAt = now;
      persistProjectTabs(get() as any);
      return;
    }
    if (viewportPersistTimer !== null) return;
    const targetPath = (get() as { currentProject?: { path?: string } | null }).currentProject
      ?.path;
    viewportPersistTimer = setTimeout(
      () => {
        viewportPersistTimer = null;
        if (
          (get() as { currentProject?: { path?: string } | null }).currentProject?.path !==
          targetPath
        )
          return;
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
    options?: { acceptExternalChange: true },
  ): Promise<'saved' | 'still-dirty' | 'failed'> => {
    if (isSandboxShowcaseMeta((get() as { currentProject?: unknown }).currentProject)) {
      notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
      return 'failed';
    }
    flushPendingEditorContent();
    const file = get().openFiles.find((f) => f.path === path);
    if (!file || documentBufferRegistry.getMeta(path)?.chunkMeta?.eof === false) return 'failed'; // Fail-Closed: block partial-chunk truncation
    if (file.kind === 'image' || file.unloaded) return 'saved';
    const tabId = file.id;
    const contentToSave = file.content;
    try {
      const expected =
        file.externalOverwriteId || options?.acceptExternalChange
          ? await window.closureDesktop?.fs?.readFile(file.path)
          : file.diskAbsent === true
            ? null
            : file.savedContent;
      if (expected === undefined || !get().openFiles.some((f) => f.id === tabId && f.path === path))
        return 'failed';
      const ok = await window.closureDesktop?.fs?.writeFile(file.path, contentToSave, expected);
      if (ok !== true) return 'failed';
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.id === tabId && f.path === path
            ? {
                ...f,
                savedContent: contentToSave,
                ...(f.diskAbsent ? { diskAbsent: false } : {}),
                ...(f.externalOverwriteId === file.externalOverwriteId
                  ? { externalOverwriteId: undefined }
                  : {}),
                ...(options?.acceptExternalChange &&
                f.externalChangeId === file.externalChangeId &&
                f.externalState === file.externalState &&
                f.content === contentToSave
                  ? { externalState: undefined }
                  : {}),
              }
            : f,
        ),
      }));
      const current = get().openFiles.find((f) => f.id === tabId && f.path === path);
      if (!current) return 'failed';
      if (/(?:^|[\\/])chapters[\\/].+\.md$/i.test(path)) {
        void (
          get() as unknown as { refreshStaleChapters?: () => Promise<unknown> }
        ).refreshStaleChapters?.();
      }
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
      if (activate && get().activeFilePath !== path) flushPendingEditorContent();
      const state = get();
      // W11a：activate:false 不切视图、不换激活标签（页内编辑）；缺省行为不变。
      const activation = activate ? { activeFilePath: path, mainView: 'files' } : {};
      const existing = state.openFiles.find((f) => f.path === path);
      if (existing) {
        const hydrateLazyWithProvided = existing.unloaded && content.length > 0;
        const shouldUpdateTabs = Boolean(options?.reveal || hydrateLazyWithProvided);
        (set as any)({
          ...activation,
          recentlyClosed: dropFromRecentlyClosed(state.recentlyClosed, path),
          // CR-004：已开 tab 重开也可携带 reveal（重复点击同一 issue 再定位）——更新 tab 上的
          // pending reveal（编辑器消费后 clearFileReveal 清除；无 reveal 时不覆盖既有状态）。
          ...(shouldUpdateTabs
            ? {
                openFiles: state.openFiles.map((f) =>
                  f.path === path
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
        if (existing.unloaded && !hydrateLazyWithProvided) {
          void get().ensureFileTabLoaded(path);
        }
        return;
      }
      // Keep the on-disk text verbatim. A markdownToHtml→htmlToMarkdown round-trip
      // would silently reformat the user's manuscript (indentation, list markers,
      // emphasis tokens, line breaks) and falsely mark the tab dirty on open.
      // TiptapEditor converts markdown→HTML for display on its own.
      const tab: FileTab = {
        id: `tab-${++tabIdCounter}`,
        path,
        name,
        content,
        savedContent: content,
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
      const idx = state.openFiles.findIndex((f) => f.path === path);
      if (idx === -1) return;
      const closing = state.openFiles[idx];
      const next = state.openFiles.filter((f) => f.path !== path);
      let nextActive = state.activeFilePath;
      if (state.activeFilePath === path) {
        if (next.length === 0) {
          nextActive = null;
        } else if (idx >= next.length) {
          nextActive = next[next.length - 1].path;
        } else {
          nextActive = next[idx].path;
        }
      }
      set({
        openFiles: next,
        activeFilePath: nextActive,
        recentlyClosed: rememberClosedTab(state.recentlyClosed, closing),
        pendingCloseConfirm: state.pendingCloseConfirm === path ? null : state.pendingCloseConfirm,
      });
      persist();
    },

    requestCloseFile: (path) => {
      flushPendingEditorContent();
      const state = get();
      const tab = state.openFiles.find((f) => f.path === path);
      if (!tab) return;
      if (tab.kind === 'text' && tab.content !== tab.savedContent) {
        set({ pendingCloseConfirm: path });
      } else {
        get().closeFile(path);
      }
    },

    cancelCloseConfirm: () => {
      set({ pendingCloseConfirm: null });
    },

    closeOtherFiles: (keepPath) => {
      flushPendingEditorContent();
      const state = get();
      const closing = state.openFiles.filter((f) => f.path !== keepPath);
      const dirty = closing.filter((f) => f.kind === 'text' && f.content !== f.savedContent);
      if (dirty.length > 0) {
        set({
          pendingBulkClose: { dirtyPaths: dirty.map((f) => f.path), action: 'other', keepPath },
        });
        return;
      }
      const keep = state.openFiles.find((f) => f.path === keepPath);
      if (!keep) return;
      set({
        openFiles: [keep],
        activeFilePath: keepPath,
        recentlyClosed: rememberClosedTabs(state.recentlyClosed, closing),
      });
      persist();
    },

    closeFilesToRight: (anchorPath) => {
      flushPendingEditorContent();
      const state = get();
      const idx = state.openFiles.findIndex((f) => f.path === anchorPath);
      if (idx === -1) return;
      const remaining = state.openFiles.slice(0, idx + 1);
      const closing = state.openFiles.slice(idx + 1);
      const dirty = closing.filter((f) => f.kind === 'text' && f.content !== f.savedContent);
      if (dirty.length > 0) {
        set({
          pendingBulkClose: {
            dirtyPaths: dirty.map((f) => f.path),
            action: 'right',
            keepPath: anchorPath,
          },
        });
        return;
      }
      const nextActive =
        state.activeFilePath && !remaining.some((f) => f.path === state.activeFilePath)
          ? anchorPath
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
        const keep = state.openFiles.find((f) => f.path === bulk.keepPath);
        if (keep) {
          const closing = state.openFiles.filter((f) => f.path !== bulk.keepPath);
          set({
            openFiles: [keep],
            activeFilePath: bulk.keepPath,
            recentlyClosed: rememberClosedTabs(state.recentlyClosed, closing),
          });
          persist();
        }
      } else if (bulk.action === 'right' && bulk.keepPath) {
        const idx = state.openFiles.findIndex((f) => f.path === bulk.keepPath);
        if (idx !== -1) {
          const remaining = state.openFiles.slice(0, idx + 1);
          const nextActive =
            state.activeFilePath && !remaining.some((f) => f.path === state.activeFilePath)
              ? bulk.keepPath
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
      const content = await window.closureDesktop?.fs?.readFile(last.path);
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
          f.path === path ? { ...f, content, unloaded: undefined } : f,
        ),
      }));
    },

    updateFileViewport: (path, viewport) => {
      const state = get();
      const current = state.openFiles.find((f) => f.path === path);
      if (!current || !hasViewportChange(current, viewport)) return;
      const patch: Partial<Pick<FileTab, 'selectionStart' | 'selectionEnd' | 'scrollTop'>> = {};
      if (viewport.selectionStart !== undefined) patch.selectionStart = viewport.selectionStart;
      if (viewport.selectionEnd !== undefined) patch.selectionEnd = viewport.selectionEnd;
      if (viewport.scrollTop !== undefined) patch.scrollTop = viewport.scrollTop;
      set({ openFiles: state.openFiles.map((f) => (f.path === path ? { ...f, ...patch } : f)) });
      persistViewport();
    },

    renameOpenFile: (oldPath, newPath, newName) => {
      const state = get();
      const splitFilePath: string | null = (state as any).splitFilePath ?? null;
      // Match either the renamed entry itself, or — when a *directory* is renamed —
      // any open file nested under it. A bare `===` check would leave tabs for
      // `dir/a.md` pointing at the old path after `dir` is renamed, so their next
      // save would write to a path that no longer exists.
      const oldPrefix = oldPath.endsWith('/') ? oldPath : `${oldPath}/`;
      const rebase = (p: string): string | null => {
        if (p === oldPath) return newPath;
        if (p.startsWith(oldPrefix)) return newPath + p.slice(oldPath.length);
        return null;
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
          // Only the directly renamed file gets the new display name; nested files
          // keep their own name (only their path prefix changed).
          return f.path === oldPath ? { ...f, path: np, name: newName } : { ...f, path: np };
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
          const raw = await window.closureDesktop?.fs?.readFile(saved.path);
          if (!isCurrentRestoreScope()) return false;
          if (typeof raw !== 'string') {
            missingPathSet.add(saved.path);
            return true;
          }
          loadedContentByPath.set(saved.path, raw);
          return true;
        }
        if (saved.kind === 'docx') {
          const html = await window.closureDesktop?.fs?.docxToHtml?.(saved.path);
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
      const liveByPath = new Map(liveState.openFiles.map((f) => [f.path, f]));
      const merged: FileTab[] = [];
      const placedPaths = new Set<string>();
      for (const saved of candidates) {
        if (missingPathSet.has(saved.path)) continue;
        const existing = liveByPath.get(saved.path);
        if (existing) {
          merged.push(existing);
          placedPaths.add(existing.path);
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
        placedPaths.add(saved.path);
      }
      for (const existing of liveState.openFiles) {
        if (!placedPaths.has(existing.path)) {
          merged.push(existing);
          placedPaths.add(existing.path);
        }
      }

      const pinnedPaths = new Set(
        [...liveState.pinnedPaths, ...snapshot.pinnedPaths].filter((p) => placedPaths.has(p)),
      );
      const userHasActiveTab = Boolean(
        liveState.activeFilePath &&
          liveState.openFiles.some((f) => f.path === liveState.activeFilePath),
      );
      const savedActiveRestored =
        snapshot.activeFilePath !== null && placedPaths.has(snapshot.activeFilePath);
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
      const existingFlight = inFlightTabLoads.get(path);
      if (existingFlight) return existingFlight;

      const tab = get().openFiles.find((f) => f.path === path);
      if (!tab || !tab.unloaded) return;

      const capturedTabId = tab.id;
      const capturedProjectPath = (get() as any).currentProject?.path;
      const flightRef: { current?: Promise<void> } = {};
      const flight = (async () => {
        try {
          if (tab.kind === 'docx') {
            const html = await window.closureDesktop?.fs?.docxToHtml?.(path);
            if ((get() as any).currentProject?.path !== capturedProjectPath) return;
            const content = typeof html === 'string' ? html : '';
            set((s) => ({
              openFiles: s.openFiles.map((f) =>
                f.id === capturedTabId && f.path === path && f.unloaded
                  ? { ...f, content, savedContent: content, unloaded: undefined }
                  : f,
              ),
            }));
            return;
          }
          const raw = await window.closureDesktop?.fs?.readFile?.(path);
          if ((get() as any).currentProject?.path !== capturedProjectPath) return;
          if (typeof raw !== 'string') {
            if (
              get().openFiles.some((f) => f.id === capturedTabId && f.path === path && f.unloaded)
            ) {
              get().closeFile(path);
            }
            return;
          }
          set((s) => ({
            openFiles: s.openFiles.map((f) =>
              f.id === capturedTabId && f.path === path && f.unloaded
                ? { ...f, content: raw, savedContent: raw, unloaded: undefined }
                : f,
            ),
          }));
        } catch {
          // Leave tab unloaded so a subsequent retry can re-attempt disk read
        } finally {
          if (inFlightTabLoads.get(path) === flightRef.current) {
            inFlightTabLoads.delete(path);
          }
        }
      })();
      flightRef.current = flight;
      inFlightTabLoads.set(path, flight);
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
                externalState: undefined,
                externalChangeId: undefined,
                externalOverwriteId: undefined,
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
          if (typeof window.closureDesktop?.fs?.pathExists === 'function') {
            try {
              const exists = await window.closureDesktop.fs.pathExists(tab.path);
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
            const html = await window.closureDesktop?.fs?.docxToHtml?.(tab.path);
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
                        externalState: undefined,
                        externalChangeId: undefined,
                        externalOverwriteId: undefined,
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
        if (typeof window.closureDesktop?.fs?.readFile !== 'function') {
          continue;
        }
        try {
          const raw = await window.closureDesktop.fs.readFile(tab.path);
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
                      unloaded: undefined,
                      ...(f.diskAbsent ? { diskAbsent: false } : {}),
                      externalState: undefined,
                      externalChangeId: undefined,
                      externalOverwriteId: undefined,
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
      const state = get();
      const prefix = pathOrDir.endsWith('/') ? pathOrDir : `${pathOrDir}/`;
      // Close the file itself and anything nested under it (directory delete).
      // Force-close regardless of dirty state — the file is gone from disk, so a
      // "save before close?" prompt would only let the user re-create it.
      const toClose = state.openFiles.filter(
        (f) => f.path === pathOrDir || f.path.startsWith(prefix),
      );
      if (toClose.length === 0) return;
      for (const tab of toClose) {
        get().closeFile(tab.path);
      }
    },

    saveFile: async (path, options) => (await saveFileWithOutcome(path, options)) === 'saved',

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
      const tab = get().openFiles.find((f) => f.path === path);
      if (!tab || tab.kind !== 'text') return;
      const capturedEpoch = projectEpoch;
      const capturedProjectPath = getCurrentProjectPath();
      const capturedTabId = tab.id;
      const reqSeq = ++reloadReqSeq;
      latestReloadSeqByTabId.set(capturedTabId, reqSeq);
      try {
        const raw = await window.closureDesktop?.fs?.readFile(path);
        if (typeof raw !== 'string') return;
        if (
          capturedEpoch !== projectEpoch ||
          latestReloadSeqByTabId.get(capturedTabId) !== reqSeq ||
          !sameProjectPath(getCurrentProjectPath(), capturedProjectPath) ||
          !get().openFiles.some((f) => f.id === capturedTabId && f.path === path)
        )
          return;
        set((s) => ({
          openFiles: s.openFiles.map((f) =>
            f.id === capturedTabId && f.path === path
              ? {
                  ...f,
                  content: raw,
                  savedContent: raw,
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
      set((state) => ({
        openFiles: state.openFiles.map((file) => {
          if (file.path !== path || file.kind !== 'text') return file;
          if (diskContent === null) {
            if (file.unloaded) return file.diskAbsent ? file : { ...file, diskAbsent: true };
            const changedSinceRead = file.savedContent !== expectedSavedContent;
            const isDirty = file.content !== file.savedContent;
            if (changedSinceRead || isDirty) {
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
          if (file.unloaded) {
            return {
              ...file,
              content: diskContent,
              savedContent: diskContent,
              unloaded: undefined,
              ...(file.diskAbsent ? { diskAbsent: false } : {}),
              externalState: undefined,
            };
          }
          if (diskContent === file.savedContent && !file.diskAbsent) return file;
          const changedSinceRead = file.savedContent !== expectedSavedContent;
          const isDirty = file.content !== file.savedContent;
          if (changedSinceRead || isDirty) {
            return {
              ...file,
              ...(file.diskAbsent ? { diskAbsent: false } : {}),
              externalState: 'changed',
              externalChangeId: crypto.randomUUID(),
              externalOverwriteId: undefined,
            };
          }
          return {
            ...file,
            content: diskContent,
            savedContent: diskContent,
            ...(file.diskAbsent ? { diskAbsent: false } : {}),
            externalState: undefined,
          };
        }),
      }));
      persist();
    },

    markExternalChange: (path, kind) => {
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === path
            ? {
                ...f,
                externalState: kind,
                externalChangeId: crypto.randomUUID(),
                externalOverwriteId: undefined,
              }
            : f,
        ),
      }));
    },

    keepLocalVersion: (path, afterConfirmedSave = false) => {
      // Dismiss the banner but keep the user's unsaved buffer (last-write-wins on next save).
      set((s) => ({
        openFiles: s.openFiles.map((f) =>
          f.path === path
            ? {
                ...f,
                externalState: undefined,
                externalOverwriteId: afterConfirmedSave ? undefined : crypto.randomUUID(),
              }
            : f,
        ),
      }));
    },

    clearFileReveal: (path) => {
      const state = get();
      const tab = state.openFiles.find((f) => f.path === path);
      if (!tab || !tab.reveal) return;
      // 不 persist——reveal 是一次性请求，本就不入会话快照。
      set({
        openFiles: state.openFiles.map((f) => (f.path === path ? { ...f, reveal: undefined } : f)),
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
      const next = new Set(state.pinnedPaths);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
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
      // Preserve the pinned-first invariant that togglePinTab maintains: a drag
      // must not interleave pinned and unpinned tabs. Re-sort so all pinned tabs
      // stay ahead of unpinned ones while keeping the new relative order within
      // each group.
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
