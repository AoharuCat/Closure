import type { StateCreator } from 'zustand';
import type {
  ChapterDerivationStatusEntry,
  ReExtractChapterResult,
  StaleChapterNoticeItem,
  WorkbenchDraftRef,
} from '@closure/shared-contracts';
import { chapterDerivationStatus, reExtractChapter } from '../api/agent';
import { flushPendingEditorContent } from './editorContentFlush';
import { registerProjectReset } from './resetRegistry';
import { normalizePath } from '../utils/paths';
import { useToastStore } from './toastStore';
import {
  normalizeProjectPathForCompare,
  parseChainBusyError,
  sameProjectPath,
  showChainRunBusyToast,
  showRunBusyToast,
} from './projectRunBusy';
import { translate } from '../i18n/useI18n';
import type { ActivePage } from './types';
import { getDesktopBridge, getDesktopNamespace, hasDesktopMethod } from '../api/callDesktop';

/** 2A Layer 2: per-chapter leave-prompt cooldown window (10 minutes). */
export const STALE_LEAVE_PROMPT_COOLDOWN_MS = 10 * 60 * 1000;

export type StaleLeavePromptRequest = {
  chapterId: string;
  chapterTitle: string;
  projectPath: string;
  onProceed: () => void;
  /** Non-empty when a prior "Sync & leave" attempt failed so the modal stays open for retry. */
  syncError?: string | null;
};

// ─────────────────────────────────────────────────────────────────────────────
// 09-13 子3 W6（design §6.3 / 子1 交接项 O1）：章卡衍生状态 slice。
// 2026-11-23 2A 三层防遗忘闭环扩展：
// - 层 1：staleChapters + chapterDerivationByChapter 驱动写作页工具栏显式一键同步；
// - 层 2：guardStaleChapterLeave + staleLeavePromptCooldownByChapter（10 分钟冷却）+
//   pendingStaleLeavePrompt（由 StaleChapterLeaveDialog 经 modalStackStore 渲染）；
// - 层 3：refreshStaleChapters(projectPath, { notifyColdStart: true }) 冷重启右下角显著 Toast
//   （每项目运行期至多弹一次，排除 00000 示范书沙盒，支持一键同步 / 前往查看）。
// ─────────────────────────────────────────────────────────────────────────────

export type ChapterDerivationSlice = {
  /** chapterId → 衍生状态行（最新一次全量查询结果；章卡 stale 徽标 / 按钮态数据源）。 */
  chapterDerivationByChapter: Record<string, ChapterDerivationStatusEntry>;
  /** chapterId → 重提取在途（busy 守卫 + 按钮态；键缺席 = false）。 */
  chapterReExtracting: Record<string, boolean>;
  /** 2A：当前项目持久化待同步 stale 章节清单（来自 closure:list-stale-chapters）。 */
  staleChapters: StaleChapterNoticeItem[];
  /** 2A：当前正在同步衍生状态的章节 ID 集合（与 chapterReExtracting 同步维护）。 */
  syncingStaleChapterIds: string[];
  /** 2A 层 2：按 chapterId 记录的「稍后再说」冷却截止时间戳（ms，项目级重置）。 */
  staleLeavePromptCooldownByChapter: Record<string, number>;
  /** 2A 层 3：本次应用运行内已弹出过冷重启通知的项目路径映射（跨项目去重不刷屏）。 */
  staleColdStartNotifiedProjects: Record<string, boolean>;
  /** 2A 层 2：当前挂起的离页/切章确认提示载荷（项目切换重置清空）。 */
  pendingStaleLeavePrompt: StaleLeavePromptRequest | null;
  /** Native archive receipts for the current project; draft content stays in the host. */
  chapterStorySyncDraftByChapter: Record<string, WorkbenchDraftRef>;
  /** Unarchived legacy replies, by project. Renderer memory only; never an executable queue. */
  chapterUnarchivedStorySyncByProject: Record<
    string,
    readonly { chapterId: string; originSessionId?: string; result: ReExtractChapterResult }[]
  >;
  /** 全量查询（projectPath 取 currentProject；无项目 = 清空态）。 */
  loadChapterDerivationStatus: () => Promise<void>;
  /** 2A：刷新当前项目持久化 stale 章节清单；notifyColdStart=true 时在首开项目弹出右下角显著 Toast。 */
  refreshStaleChapters: (
    projectPath?: string,
    options?: { notifyColdStart?: boolean },
  ) => Promise<StaleChapterNoticeItem[]>;
  /** 2A 层 3：按顺序同步当前项目所有待同步 stale 章节。 */
  syncAllStaleChapters: () => Promise<void>;
  /** 2A 层 2：判断该章是否仍在 10 分钟离页提示冷却期内。 */
  isStaleLeavePromptInCooldown: (chapterId: string, now?: number) => boolean;
  /** 2A 层 2：记录该章的 10 分钟离页提示冷却截止时间戳。 */
  recordStaleLeavePromptCooldown: (chapterId: string, now?: number) => void;
  /** 2A 层 2：清除该章冷却（如同步完成后重新生效保护）。 */
  clearStaleLeavePromptCooldown: (chapterId: string) => void;
  /**
   * 2A 层 2：离开写作页或切换章节前守卫。
   * - 未命中 stale / 正在同步 / 在 10 分钟冷却期内 / 非写作页打开章：直接同步执行 onProceed() 并返回 true；
   * - 命中未同步改动且不在冷却期：写入 pendingStaleLeavePrompt 弹出确认框并返回 false。
   */
  guardStaleChapterLeave: (
    onProceed: () => void,
    options?: {
      targetChapterId?: string | null;
      targetPage?: ActivePage;
      targetMainView?: 'page' | 'files';
    },
  ) => boolean;
  /** 2A 层 2：处理离页提示框的选择（'sync' 立即同步并离开 / 'later' 记 10 分钟冷却并离开 / 'cancel' 留在本章）。 */
  resolveStaleLeavePrompt: (decision: 'sync' | 'later' | 'cancel') => Promise<void>;
  /** 链外重提取该章提取段（busy 单飞守卫；结果分流见文件头）。 */
  reExtractChapterDerivation: (chapterId: string) => Promise<void>;
};

type Deps = ChapterDerivationSlice & {
  currentProject: { path?: string; projectId?: string; isSandboxShowcase?: boolean } | null;
  resolvedLocale: string;
  activePage?: ActivePage;
  mainView?: 'page' | 'files';
  writingChapterId?: string | null;
  novelChapters?: ReadonlyArray<{
    id: string;
    title?: string;
    sections?: ReadonlyArray<{ contentFile?: string }>;
  }>;
  openFiles?: ReadonlyArray<{
    path: string;
    kind?: string;
    unloaded?: boolean;
    content?: string;
    savedContent?: string;
  }>;
  saveFile?: (path: string) => Promise<boolean>;
  setActivePage?: (page: ActivePage) => void;
  selectWritingChapter?: (chapterId: string) => void;
  /** Actual view association captured at request time, never inferred from an archive stub. */
  agentSessionId?: string | null;
  /** busy 拒绝 toast 的一键跳转（project_run_active 占用者会话——projectRunBusy 单源）。 */
  switchAgentSession: (sessionId: string) => Promise<void>;
};

function localeOf(get: () => Deps): string {
  return get().resolvedLocale ?? 'zh-CN';
}

function isSandboxShowcaseProject(project: Deps['currentProject']): boolean {
  return Boolean(project?.isSandboxShowcase || project?.projectId === '00000');
}

export const createChapterDerivationSlice: StateCreator<Deps, [], [], ChapterDerivationSlice> = (
  set,
  get,
) => {
  let projectEpoch = 0;
  let statusReqSeq = 0;
  let staleListReqSeq = 0;

  const isCurrentProjectScope = (capturedEpoch: number, projectPath: string): boolean =>
    capturedEpoch === projectEpoch && sameProjectPath(get().currentProject?.path, projectPath);

  registerProjectReset(() => {
    projectEpoch += 1;
    statusReqSeq += 1;
    staleListReqSeq += 1;
    set({
      chapterDerivationByChapter: {},
      chapterReExtracting: {},
      staleChapters: [],
      syncingStaleChapterIds: [],
      staleLeavePromptCooldownByChapter: {},
      pendingStaleLeavePrompt: null,
      chapterStorySyncDraftByChapter: {},
    });
  });

  const applyStatusRows = (rows: ChapterDerivationStatusEntry[]): void => {
    const next: Record<string, ChapterDerivationStatusEntry> = {};
    for (const row of rows) {
      if (row && typeof row.chapterId === 'string') next[row.chapterId] = row;
    }
    set({ chapterDerivationByChapter: next });
  };

  const setBusy = (chapterId: string, value: boolean): void => {
    set((s) => {
      if (value) {
        const nextReExtracting =
          s.chapterReExtracting[chapterId] === true
            ? s.chapterReExtracting
            : { ...s.chapterReExtracting, [chapterId]: true };
        const nextSyncing = s.syncingStaleChapterIds.includes(chapterId)
          ? s.syncingStaleChapterIds
          : [...s.syncingStaleChapterIds, chapterId];
        if (nextReExtracting === s.chapterReExtracting && nextSyncing === s.syncingStaleChapterIds)
          return s;
        return { chapterReExtracting: nextReExtracting, syncingStaleChapterIds: nextSyncing };
      }
      const hasReExtracting = chapterId in s.chapterReExtracting;
      const hasSyncing = s.syncingStaleChapterIds.includes(chapterId);
      if (!hasReExtracting && !hasSyncing) return s;
      const nextReExtracting = { ...s.chapterReExtracting };
      delete nextReExtracting[chapterId];
      return {
        chapterReExtracting: nextReExtracting,
        syncingStaleChapterIds: s.syncingStaleChapterIds.filter((id) => id !== chapterId),
      };
    });
  };

  const refreshStaleList = async (
    explicitProjectPath?: string,
    options?: { notifyColdStart?: boolean },
  ): Promise<StaleChapterNoticeItem[]> => {
    const project = get().currentProject;
    const projectPath = explicitProjectPath ?? project?.path;
    if (!projectPath || isSandboxShowcaseProject(project)) {
      if (!explicitProjectPath || sameProjectPath(project?.path, projectPath)) {
        set({ staleChapters: [] });
      }
      return [];
    }
    const listFn =
      typeof window !== 'undefined' ? getDesktopNamespace('chapter')?.listStaleChapters : undefined;
    if (typeof listFn !== 'function') {
      return get().staleChapters;
    }
    const capturedEpoch = projectEpoch;
    const reqSeq = ++staleListReqSeq;
    try {
      const raw = await listFn(projectPath);
      if (reqSeq !== staleListReqSeq || !isCurrentProjectScope(capturedEpoch, projectPath)) {
        return [];
      }
      const items = Array.isArray(raw)
        ? raw.filter((item): item is StaleChapterNoticeItem =>
            Boolean(item && typeof item.chapterId === 'string'),
          )
        : [];
      set({ staleChapters: items });

      if (
        options?.notifyColdStart &&
        items.length > 0 &&
        !isSandboxShowcaseProject(get().currentProject)
      ) {
        const projectKey = normalizeProjectPathForCompare(projectPath);
        if (projectKey && !get().staleColdStartNotifiedProjects[projectKey]) {
          set((s) => ({
            staleColdStartNotifiedProjects: {
              ...s.staleColdStartNotifiedProjects,
              [projectKey]: true,
            },
          }));
          const locale = localeOf(get);
          const first = items[0]!;
          const firstTitle =
            first.title?.trim() ||
            get()
              .novelChapters?.find((ch) => ch.id === first.chapterId)
              ?.title?.trim() ||
            first.chapterId;
          const message =
            items.length === 1
              ? translate(locale, 'writing.staleToast.singleMessage', { title: firstTitle })
              : translate(locale, 'writing.staleToast.multiMessage', {
                  count: items.length,
                  title: firstTitle,
                });
          useToastStore.getState().showToast(
            message,
            'warning',
            15000,
            {
              label: translate(locale, 'writing.staleToast.syncNow'),
              onClick: () => {
                void get().syncAllStaleChapters();
              },
            },
            {
              label: translate(locale, 'writing.staleToast.viewChapter'),
              onClick: () => {
                const latest = get();
                if (!sameProjectPath(latest.currentProject?.path, projectPath)) return;
                latest.selectWritingChapter?.(first.chapterId);
                latest.setActivePage?.('writing');
              },
            },
          );
        }
      }
      return items;
    } catch {
      return [];
    }
  };

  /** 查询（stale 守卫：await 期间切项目或被新查询覆盖时丢弃——不灌新项目章卡态）。失败静默清空（best-effort 查询面）。 */
  const queryStatus = async (): Promise<void> => {
    const project = get().currentProject;
    const projectPath = project?.path;
    const capturedEpoch = projectEpoch;
    const reqSeq = ++statusReqSeq;
    if (!projectPath) {
      applyStatusRows([]);
      set({ staleChapters: [] });
      return;
    }
    const isCurrentStatusReq = () =>
      reqSeq === statusReqSeq && isCurrentProjectScope(capturedEpoch, projectPath);
    try {
      const fetchStatus =
        typeof window !== 'undefined' &&
        hasDesktopMethod('chapter', 'chapterDerivationStatus')
          ? (input: Parameters<typeof chapterDerivationStatus>[0]) =>
              getDesktopBridge()!.chapter.chapterDerivationStatus(input)
          : chapterDerivationStatus;
      const result = await fetchStatus({ projectPath });
      if (!isCurrentStatusReq()) return; // stale resolve 丢弃
      applyStatusRows(Array.isArray(result?.chapters) ? result.chapters : []);
    } catch {
      if (!isCurrentStatusReq()) return;
      applyStatusRows([]);
    }
    if (isCurrentStatusReq()) {
      await refreshStaleList(projectPath);
    }
  };

  const findDirtyChapterTabTarget = (projectPath: string, chapterId: string): string | null => {
    const state = get();
    if (!Array.isArray(state.openFiles) || typeof state.saveFile !== 'function') return null;
    const chapter = state.novelChapters?.find((ch) => ch.id === chapterId);
    const rel =
      chapter?.sections?.find((s) => s.contentFile)?.contentFile ??
      `chapters/${chapterId.replace(/\.md$/i, '')}.md`;
    const normTarget = normalizeProjectPathForCompare(
      `${normalizePath(projectPath).replace(/\/+$/, '')}/${rel.replace(/\\/g, '/').replace(/^\/+/, '')}`,
    );
    const tab = state.openFiles.find((f) => normalizeProjectPathForCompare(f.path) === normTarget);
    if (!tab || tab.kind === 'image' || tab.unloaded || tab.content === tab.savedContent)
      return null;
    return normTarget;
  };

  const saveDirtyChapterTab = async (
    normTarget: string,
    isStillCurrent?: () => boolean,
  ): Promise<boolean> => {
    const findTab = () =>
      get().openFiles?.find((f) => normalizeProjectPathForCompare(f.path) === normTarget);
    let tab = findTab();
    for (let attempt = 0; attempt < 4 && tab && tab.content !== tab.savedContent; attempt++) {
      if (isStillCurrent && !isStillCurrent()) return false;
      const beforeSaved = tab.savedContent;
      const ok = await get().saveFile!(tab.path);
      if (isStillCurrent && !isStillCurrent()) return false;
      tab = findTab();
      if (!ok && (!tab || tab.savedContent === beforeSaved)) return false;
    }
    tab = findTab();
    return !tab || tab.content === tab.savedContent;
  };

  const runReExtract = async (
    chapterId: string,
  ): Promise<{ ok: boolean; errorMessage?: string }> => {
    if (get().chapterReExtracting[chapterId] === true) return { ok: false }; // busy 单飞守卫
    const project = get().currentProject;
    const projectPath = project?.path;
    if (!projectPath) return { ok: false };
    const capturedEpoch = projectEpoch;
    const originSessionId = get().agentSessionId ?? undefined;
    const isCurrentRun = () => isCurrentProjectScope(capturedEpoch, projectPath);
    setBusy(chapterId, true);
    try {
      flushPendingEditorContent();
      const dirtyTarget = findDirtyChapterTabTarget(projectPath, chapterId);
      if (dirtyTarget) {
        const flushed = await saveDirtyChapterTab(dirtyTarget, isCurrentRun);
        if (!isCurrentRun()) return { ok: false };
        if (!flushed) {
          const errorMessage = translate(localeOf(get), 'writing.staleLeave.syncFailed');
          useToastStore.getState().showToast(errorMessage, 'error', 7000);
          return { ok: false, errorMessage };
        }
      }
      const invokeReExtract =
        typeof window !== 'undefined' &&
        hasDesktopMethod('chapter', 'reExtractChapter')
          ? (input: Parameters<typeof reExtractChapter>[0]) =>
              getDesktopBridge()!.chapter.reExtractChapter(input)
          : reExtractChapter;
      const result = await invokeReExtract({ projectPath, chapterId });
      // Legacy producers have no archive ingress. Retain their complete reply even
      // if the author switched projects while it was in flight; never claim saved.
      const unarchived =
        !result.storySyncDraft &&
        ((result.storySyncReview?.patches.length ?? 0) > 0 ||
          result.archiveRecovery !== undefined ||
          (!result.ok && result.storySync !== undefined));
      if (unarchived)
        set((state) => {
          const key = normalizeProjectPathForCompare(projectPath);
          return {
            chapterUnarchivedStorySyncByProject: {
              ...state.chapterUnarchivedStorySyncByProject,
              [key]: [
                ...(state.chapterUnarchivedStorySyncByProject[key] ?? []),
                { chapterId, ...(originSessionId ? { originSessionId } : {}), result },
              ],
            },
          };
        });
      // await 期间切项目或同路径重开：结果不灌新项目，且 finally 仅在同一项目代次下清理单飞锁。
      if (!isCurrentRun()) return { ok: false };
      if (!result.ok) {
        const locale = localeOf(get);
        const busy = parseChainBusyError([result.reason ?? '']);
        const errorMessage = translate(locale, 'writing.derivation.failed', {
          reason: result.reason ?? 'unknown',
        });
        if (busy) {
          if (busy.kind === 'chain_run_active') showChainRunBusyToast(locale);
          else {
            showRunBusyToast({
              heldBySessionId: busy.heldBySessionId,
              projectPath: busy.projectPath,
              locale,
              onJump: (sid) => {
                void get().switchAgentSession(sid);
              },
            });
          }
        } else {
          useToastStore.getState().showToast(errorMessage, 'error', 7000);
        }
        return { ok: false, errorMessage };
      }
      const locale = localeOf(get);
      const nativeDraft = result.storySyncDraft;
      if (nativeDraft) {
        set((state) => ({
          chapterStorySyncDraftByChapter: {
            ...state.chapterStorySyncDraftByChapter,
            [chapterId]: nativeDraft,
          },
        }));
        useToastStore
          .getState()
          .showToast(translate(locale, 'workbench.storySyncDraftSaved'), 'info', 7000);
      } else if (unarchived) {
        useToastStore
          .getState()
          .showToast(translate(locale, 'workbench.storySyncDraftUnavailable'), 'warning', 7000);
      } else if (result.storySyncLanded && result.storySyncLanded.fields.length > 0) {
        useToastStore.getState().showToast(
          translate(locale, 'writing.derivation.landed', {
            fields: result.storySyncLanded.fields.join('、'),
          }),
          'success',
          6000,
        );
      } else {
        useToastStore
          .getState()
          .showToast(translate(locale, 'writing.derivation.done'), 'success', 5000);
      }
      // 同步成功后立刻清除该章待同步标记、冷却与列表条目，再向后端重拉权威状态。
      set((s) => {
        const nextCooldown = { ...s.staleLeavePromptCooldownByChapter };
        delete nextCooldown[chapterId];
        const prevEntry = s.chapterDerivationByChapter[chapterId];
        const nextByChapter = prevEntry
          ? {
              ...s.chapterDerivationByChapter,
              [chapterId]: {
                ...prevEntry,
                synopsisStale: false,
                stale: !prevEntry.summaryPresent,
              },
            }
          : s.chapterDerivationByChapter;
        return {
          chapterDerivationByChapter: nextByChapter,
          staleLeavePromptCooldownByChapter: nextCooldown,
          staleChapters: s.staleChapters.filter((item) => item.chapterId !== chapterId),
        };
      });
      await queryStatus();
      return { ok: true };
    } catch (err) {
      if (!isCurrentRun()) return { ok: false };
      const msg = err instanceof Error ? err.message : String(err);
      const errorMessage = translate(localeOf(get), 'writing.derivation.failed', { reason: msg });
      useToastStore.getState().showToast(errorMessage, 'error', 7000);
      return { ok: false, errorMessage };
    } finally {
      if (isCurrentRun()) {
        setBusy(chapterId, false);
      }
    }
  };

  return {
    chapterDerivationByChapter: {},
    chapterReExtracting: {},
    staleChapters: [],
    syncingStaleChapterIds: [],
    staleLeavePromptCooldownByChapter: {},
    staleColdStartNotifiedProjects: {},
    pendingStaleLeavePrompt: null,
    chapterStorySyncDraftByChapter: {},
    chapterUnarchivedStorySyncByProject: {},

    loadChapterDerivationStatus: () => queryStatus(),

    refreshStaleChapters: (projectPath, options) => refreshStaleList(projectPath, options),

    async syncAllStaleChapters() {
      const projectPath = get().currentProject?.path;
      if (!projectPath || isSandboxShowcaseProject(get().currentProject)) return;
      flushPendingEditorContent();
      const capturedEpoch = projectEpoch;
      const targets = get().staleChapters.map((item) => item.chapterId);
      for (const chapterId of targets) {
        if (
          capturedEpoch !== projectEpoch ||
          !sameProjectPath(get().currentProject?.path, projectPath)
        ) {
          return;
        }
        await runReExtract(chapterId);
      }
      if (
        capturedEpoch === projectEpoch &&
        sameProjectPath(get().currentProject?.path, projectPath)
      ) {
        await refreshStaleList(projectPath);
      }
    },

    isStaleLeavePromptInCooldown(chapterId, now = Date.now()) {
      const expiresAt = get().staleLeavePromptCooldownByChapter[chapterId];
      return typeof expiresAt === 'number' && now < expiresAt;
    },

    recordStaleLeavePromptCooldown(chapterId, now = Date.now()) {
      set((s) => ({
        staleLeavePromptCooldownByChapter: {
          ...s.staleLeavePromptCooldownByChapter,
          [chapterId]: now + STALE_LEAVE_PROMPT_COOLDOWN_MS,
        },
      }));
    },

    clearStaleLeavePromptCooldown(chapterId) {
      set((s) => {
        if (!(chapterId in s.staleLeavePromptCooldownByChapter)) return s;
        const next = { ...s.staleLeavePromptCooldownByChapter };
        delete next[chapterId];
        return { staleLeavePromptCooldownByChapter: next };
      });
    },

    guardStaleChapterLeave(onProceed, options) {
      const state = get();
      const project = state.currentProject;
      const projectPath = project?.path;
      const activeChapterId = state.writingChapterId;
      if (!projectPath || isSandboxShowcaseProject(project) || !activeChapterId) {
        onProceed();
        return true;
      }
      const onWritingPage = state.activePage === 'writing' && (state.mainView ?? 'page') === 'page';
      if (!onWritingPage) {
        onProceed();
        return true;
      }
      if (
        options?.targetMainView !== 'files' &&
        options?.targetChapterId !== undefined &&
        options.targetChapterId === activeChapterId
      ) {
        onProceed();
        return true;
      }
      if (
        options?.targetPage === 'writing' &&
        options?.targetMainView !== 'files' &&
        options?.targetChapterId === undefined
      ) {
        onProceed();
        return true;
      }
      const isSyncing =
        state.chapterReExtracting[activeChapterId] === true ||
        state.syncingStaleChapterIds.includes(activeChapterId);
      if (isSyncing) {
        onProceed();
        return true;
      }
      const derivation = state.chapterDerivationByChapter[activeChapterId];
      const staleItem = state.staleChapters.find((item) => item.chapterId === activeChapterId);
      const isStale = Boolean(staleItem || derivation?.stale || derivation?.synopsisStale);
      if (!isStale || state.isStaleLeavePromptInCooldown(activeChapterId)) {
        onProceed();
        return true;
      }
      const chapterTitle =
        staleItem?.title?.trim() ||
        state.novelChapters?.find((ch) => ch.id === activeChapterId)?.title?.trim() ||
        activeChapterId;
      set({
        pendingStaleLeavePrompt: {
          chapterId: activeChapterId,
          chapterTitle,
          projectPath,
          onProceed,
        },
      });
      return false;
    },

    async resolveStaleLeavePrompt(decision) {
      const prompt = get().pendingStaleLeavePrompt;
      if (!prompt) return;
      if (decision === 'cancel') {
        set({ pendingStaleLeavePrompt: null });
        return;
      }
      if (decision === 'later') {
        get().recordStaleLeavePromptCooldown(prompt.chapterId);
        set({ pendingStaleLeavePrompt: null });
        prompt.onProceed();
        return;
      }
      // decision === 'sync': sync the stale chapter first, then leave on success.
      // On failure, stay in the confirmation modal with an inline error so the author can retry or choose "Leave later".
      const capturedEpoch = projectEpoch;
      if (prompt.syncError) {
        set((s) =>
          s.pendingStaleLeavePrompt === prompt
            ? { pendingStaleLeavePrompt: { ...prompt, syncError: null } }
            : s,
        );
      }
      const outcome = await runReExtract(prompt.chapterId);
      if (
        capturedEpoch !== projectEpoch ||
        !sameProjectPath(get().currentProject?.path, prompt.projectPath)
      ) {
        return;
      }
      if (outcome.ok) {
        if (get().pendingStaleLeavePrompt?.chapterId === prompt.chapterId) {
          set({ pendingStaleLeavePrompt: null });
        }
        prompt.onProceed();
        return;
      }
      const fallbackError = translate(localeOf(get), 'writing.staleLeave.syncFailed');
      set((s) => {
        if (
          !s.pendingStaleLeavePrompt ||
          s.pendingStaleLeavePrompt.chapterId !== prompt.chapterId
        ) {
          return s;
        }
        return {
          pendingStaleLeavePrompt: {
            ...s.pendingStaleLeavePrompt,
            syncError: outcome.errorMessage ?? fallbackError,
          },
        };
      });
    },

    async reExtractChapterDerivation(chapterId) {
      await runReExtract(chapterId);
    },
  };
};
