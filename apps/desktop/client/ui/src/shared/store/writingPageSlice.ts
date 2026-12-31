/**
 * 「写作」页 slice（task 09-13-writing-page-ui W3/W5）。
 *
 * W3 落观察链指针：`selectedChainSessionId`（显式选择优先——W6 多会话条 chip 切换的
 * 写入面；缺省解析 = 项目锚，见 features/writing/chainTimelineView.resolveObservedChainSession）。
 *
 * W5 落相位状态机（design §1.3）：`writingPhase` 主区双相位（run=时间线 / review=审阅）。
 * 相位是**页内态非路由**——放 store 使页间切换不丢（「selectedChainSessionId + 相位态放
 * store」）。驱动拓扑（行为契约，实施在 WritingPage effect）：
 * - **自动进审阅** = 三条件：观察链 paused + 该链 = 当前观察链 + 用户在写作页（页挂载即
 *   在页）。上升沿触发（running→paused 或 回页挂载时已 paused）——「手动收起审阅后链仍
 *   paused」不反复强切（手动优先语义）。
 * - **回运行相位** = 下降沿自动（链离 paused：resume 续跑事件到达 / 终态——aborted/error
 *   终态不进审阅，终态产物区是 W6 面）或用户手动收起（ReviewTopBar「收起审阅」钮）。
 * - ReviewPendingNotice 跳转可显式写 'review'（选链 + 进审阅一次性接线）。
 *
 * 项目切换：指针是纯观察面（不持数据——chainRunBySession/chainTimelineBySession 数据面
 * 由各自模块管理，挂起键跨项目存活是既定策略），切项目清指针 + 相位回 run 缺省解析即可。
 *
 * W11a（design §16.2，PRD R13.7）：页内打开稿件——`writingChapterId`（当前在页内打开的章，
 * openWriting / 章节列写入）+ `writingView` 主区分段切换（manuscript=稿件编辑 / run=写作
 * 运行：时间线与审阅相位）。进审阅永远胜出：`setWritingPhase('review')` 同时把视图切到 run
 * （上升沿自动进审阅、ReviewPendingNotice 跳转、摘要条「进审阅」钮三处入口天然一致）；
 * 选章回到稿件视图。两者都是页内态，切项目清空。
 */
import type { StateCreator } from 'zustand';
import { registerProjectReset } from './resetRegistry';
import type { ActivePage } from './types';
import type { MainView } from './panelsSlice';
import type { ChapterCheckpointProfile, SourceRef } from '@closure/shared-contracts';
import type { IncompleteChapterOutput } from '@closure/shared-contracts/contracts/chapter-review-presentation';

export type { ChapterCheckpointProfile };

/** Detached renderer selection, never a source witness or execution grant. */
export type ManuscriptInspectionTarget = {
  projectId: string;
  projectPath: string;
  sessionId: string;
  runId: string;
  chapterId: string;
  originalRequestId?: string;
  sourceObservations?: SourceRef[];
  revision?: number;
  snapshotHash?: string;
  at?: number;
} & (
  | { kind: 'native-result'; entryId: string; callId: string }
  | { kind: 'paused'; revision?: number; snapshotHash?: string }
);
export type ManuscriptInspectionOrigin = {
  projectEpoch: number;
  sessionId: string;
  activePage: ActivePage;
  mainView: MainView;
  agentPanelOpen: boolean;
  agentExpanded: boolean;
  restoreFocus: () => void;
  isCurrent: () => boolean;
  dispose: () => void;
  /** Set only by a validated explicit return; local layout restoration is not execution authority. */
  returnRequested?: boolean;
  acceptedRequest?: number;
  returnRequest?: number;
  returnIsCurrent?: () => boolean;
};
export type ManuscriptInspectionSelection = {
  target: ManuscriptInspectionTarget;
  content: string;
  origin: ManuscriptInspectionOrigin;
  incompleteOutput?: IncompleteChapterOutput;
};
export type SavedManuscriptReturn = {
  target: Pick<ManuscriptInspectionTarget, 'projectId' | 'projectPath' | 'sessionId' | 'chapterId'>;
  origin: ManuscriptInspectionOrigin;
};

/** 主区双相位（design §1.3：run=运行时间线 / review=审阅相位——终稿手改与暂停卡）。 */
export type WritingPagePhase = 'run' | 'review';

/** W11a：主区分段视图（manuscript=页内稿件编辑 / run=写作运行——相位区）。 */
export type WritingPageView = 'manuscript' | 'run';

/** Wave #28-B：右导演工作台三叶签（纯内存态，不写 localStorage）。 */
export type DirectorWorkbenchTab = 'live' | 'reference' | 'postwrite';

export type WritingPageSlice = {
  manuscriptInspection: ManuscriptInspectionSelection | null;
  savedManuscriptReturn: SavedManuscriptReturn | null;
  rememberSavedManuscriptReturn: (selection: SavedManuscriptReturn) => void;
  manuscriptInspectionEpoch: number;
  manuscriptInspectionRequest: number;
  requestManuscriptInspection: () => number;
  showManuscriptInspection: (selection: ManuscriptInspectionSelection, request: number) => void;
  clearManuscriptInspection: () => void;
  /** 写作页观察链 session（null = 缺省解析：项目锚链）。 */
  selectedChainSessionId: string | null;
  setSelectedChainSessionId: (sessionId: string | null) => void;
  /** W5：主区相位（页内态——页间切换不丢；缺省 run）。 */
  writingPhase: WritingPagePhase;
  /** 置 'review' 时视图同步切到 run（审阅胜出）。 */
  setWritingPhase: (phase: WritingPagePhase) => void;
  /** W11a：页内打开的章（null = 未选章）。 */
  writingChapterId: string | null;
  /** W11a：主区分段视图（缺省 run——未选章时沿用运行相位 / 空态引导）。 */
  writingView: WritingPageView;
  setWritingView: (view: WritingPageView) => void;
  /** W11a：选中章并切到稿件视图（稿件加载由 openWriting 负责）。 */
  selectWritingChapter: (chapterId: string) => void;
  /** Single-source launcher dialog for native `start_batch` flow. */
  batchWritingDialogOpen: boolean;
  setBatchWritingDialogOpen: (open: boolean) => void;
  /** Wave #28-B：无损专注模式（A）——仅作用于派生态，永不改写持久化面板偏好。 */
  writingFocusMode: boolean;
  setWritingFocusMode: (enabled: boolean) => void;
  toggleWritingFocusMode: () => void;
  /** 专注期内按 Ctrl+Shift+A 或点 WorkbenchRail 临时展开工作台（null = 跟随专注模式收起）。 */
  focusModeWorkbenchOverride: boolean | null;
  setFocusModeWorkbenchOverride: (override: boolean | null) => void;
  /** 导演工作台当前叶签。 */
  directorTab: DirectorWorkbenchTab;
  setDirectorTab: (tab: DirectorWorkbenchTab) => void;
  /** 用户显式开关偏好（与容器宽度 autoParked 正交）。 */
  directorUserOpen: boolean;
  setDirectorUserOpen: (open: boolean) => void;
  chaptersUserOpen: boolean;
  setChaptersUserOpen: (open: boolean) => void;
  /** Tier 1 / Tier 2 浮层导演台显隐态。 */
  directorOverlayOpen: boolean;
  setDirectorOverlayOpen: (open: boolean) => void;
  /** Tier 1 / 自动泊停时的左侧章节栏浮层显隐态（与 chaptersUserOpen 正交）。 */
  chaptersOverlayOpen: boolean;
  setChaptersOverlayOpen: (open: boolean) => void;
  /** Tier 1 互斥：展开导演台浮层时临时折叠全局工作台至 WorkbenchRail（不写持久化偏好）。 */
  tier1WorkbenchYielded: boolean;
  setTier1WorkbenchYielded: (yielded: boolean) => void;
  /** 导演台 36px 聚焦条触发全局工作台输入框聚焦的单调序号。 */
  workbenchFocusSeq: number;
  requestWorkbenchInputFocus: () => void;
  /** 单章写章默认检查点档位（全自动 / 终稿确认 / 简报+终稿双确认）。 */
  chapterCheckpointProfile: ChapterCheckpointProfile;
  setChapterCheckpointProfile: (profile: ChapterCheckpointProfile) => void;
};

export const createWritingPageSlice: StateCreator<WritingPageSlice, [], [], WritingPageSlice> = (
  set,
  get,
) => {
  const forgetInspection = () => {
    get().manuscriptInspection?.origin.dispose();
    get().savedManuscriptReturn?.origin.dispose();
  };
  registerProjectReset(() => {
    forgetInspection();
    set((state) => ({
      selectedChainSessionId: null,
      writingPhase: 'run',
      writingChapterId: null,
      writingView: 'run',
      batchWritingDialogOpen: false,
      writingFocusMode: false,
      focusModeWorkbenchOverride: null,
      directorTab: 'reference',
      directorUserOpen: true,
      chaptersUserOpen: true,
      directorOverlayOpen: false,
      chaptersOverlayOpen: false,
      tier1WorkbenchYielded: false,
      workbenchFocusSeq: 0,
      chapterCheckpointProfile: 'autonomous',
      manuscriptInspection: null,
      savedManuscriptReturn: null,
      manuscriptInspectionEpoch: state.manuscriptInspectionEpoch + 1,
      manuscriptInspectionRequest: state.manuscriptInspectionRequest + 1,
    }));
  });
  return {
    manuscriptInspection: null,
    savedManuscriptReturn: null,
    rememberSavedManuscriptReturn: (selection) => {
      forgetInspection();
      set({ savedManuscriptReturn: selection });
    },
    manuscriptInspectionEpoch: 0,
    manuscriptInspectionRequest: 0,
    requestManuscriptInspection: () => {
      const request = get().manuscriptInspectionRequest + 1;
      set({ manuscriptInspectionRequest: request });
      return request;
    },
    showManuscriptInspection: (selection, request) => {
      if (
        get().manuscriptInspectionRequest !== request ||
        get().manuscriptInspectionEpoch !== selection.origin.projectEpoch
      )
        return;
      forgetInspection();
      set({ manuscriptInspection: selection, savedManuscriptReturn: null });
    },
    clearManuscriptInspection: () => {
      forgetInspection();
      set((state) => ({
        manuscriptInspection: null,
        savedManuscriptReturn: null,
        manuscriptInspectionRequest: state.manuscriptInspectionRequest + 1,
      }));
    },
    selectedChainSessionId: null,
    setSelectedChainSessionId: (sessionId) => set({ selectedChainSessionId: sessionId }),
    writingPhase: 'run',
    setWritingPhase: (phase) =>
      set(
        phase === 'review' ? { writingPhase: phase, writingView: 'run' } : { writingPhase: phase },
      ),
    writingChapterId: null,
    writingView: 'run',
    setWritingView: (view) => {
      forgetInspection();
      set((state) => ({
        writingView: view,
        manuscriptInspection: null,
        savedManuscriptReturn: null,
        manuscriptInspectionRequest: state.manuscriptInspectionRequest + 1,
      }));
    },
    selectWritingChapter: (chapterId) => {
      forgetInspection();
      set((state) => ({
        writingChapterId: chapterId,
        writingView: 'manuscript',
        manuscriptInspection: null,
        savedManuscriptReturn: null,
        manuscriptInspectionRequest: state.manuscriptInspectionRequest + 1,
      }));
    },
    batchWritingDialogOpen: false,
    setBatchWritingDialogOpen: (open) => set({ batchWritingDialogOpen: open }),
    writingFocusMode: false,
    setWritingFocusMode: (enabled) =>
      set({
        writingFocusMode: enabled,
        focusModeWorkbenchOverride: null,
        ...(enabled ? { directorOverlayOpen: false, chaptersOverlayOpen: false } : {}),
      }),
    toggleWritingFocusMode: () =>
      set((state) => {
        const next = !state.writingFocusMode;
        return {
          writingFocusMode: next,
          focusModeWorkbenchOverride: null,
          ...(next ? { directorOverlayOpen: false, chaptersOverlayOpen: false } : {}),
        };
      }),
    focusModeWorkbenchOverride: null,
    setFocusModeWorkbenchOverride: (override) => set({ focusModeWorkbenchOverride: override }),
    directorTab: 'reference',
    setDirectorTab: (tab) => set({ directorTab: tab }),
    directorUserOpen: true,
    setDirectorUserOpen: (open) => set({ directorUserOpen: open }),
    chaptersUserOpen: true,
    setChaptersUserOpen: (open) => set({ chaptersUserOpen: open }),
    directorOverlayOpen: false,
    setDirectorOverlayOpen: (open) => set({ directorOverlayOpen: open }),
    chaptersOverlayOpen: false,
    setChaptersOverlayOpen: (open) => set({ chaptersOverlayOpen: open }),
    tier1WorkbenchYielded: false,
    setTier1WorkbenchYielded: (yielded) => set({ tier1WorkbenchYielded: yielded }),
    workbenchFocusSeq: 0,
    requestWorkbenchInputFocus: () =>
      set((state) => ({ workbenchFocusSeq: state.workbenchFocusSeq + 1 })),
    chapterCheckpointProfile: 'autonomous',
    setChapterCheckpointProfile: (profile) => set({ chapterCheckpointProfile: profile }),
  };
};
