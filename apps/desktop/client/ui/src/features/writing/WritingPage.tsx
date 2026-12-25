import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../shared/store/storage';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizePath } from '../../shared/utils/paths';
import { isCaseInsensitivePathPlatform } from '../../shared/store/canonicalProjectPath';
import { documentBufferRegistry } from '../../shared/store/documentBufferRegistry';
import {
  extractDocumentHeadingsAsync,
  WORKER_OFFLOAD_MIN_CHARS,
} from '../../workers/documentWorkerClient';
import { formatShortcut, matchesKeyCode } from '../../shared/platform/macosShortcuts';
import {
  buildChapterIndexMap,
  buildPlaceholderChapterPathMap,
  chapterManuscriptPath,
  collectOpenChapterH1Titles,
  isManuscriptLoading,
  openWriting,
} from '../editor/openWriting';
import './writingWave4Sync.css';
import { EmbeddedFileEditor, openFileInTab } from '../editor/EmbeddedFileEditor';
import { extractHeadings, type HeadingEntry } from '../editor/DocOutline';
import { EmptyState } from '../../shared/components/EmptyState';
import {
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  PresenceBadge,
  Spinner,
  Tab,
  TabList,
  Tooltip,
} from '../../shared/components/fluent';
import { StatusIndicator, type StatusIndicatorStatus } from '../../shared/components/feedback';
import { TavernScriptButtonsMenu } from '../tavern-compat/TavernScriptButtonsMenu';
import { useToastStore } from '../../shared/store/toastStore';
import { PanelEmpty, PanelLoading } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import {
  WritingChapterSidebar,
  type ChapterChainDot,
  type ChapterDerivationView,
} from './WritingChapterSidebar';
// 09-13 子3 W4（design §5.2 / D-g 切分）：chapter_candidate（链产物终稿 envelope）落盘审阅
// 挂写作页——对话栏不渲染全尺寸卡（轻量提示跳转此处）。组件 home 不迁（全 app 通用
// field_patch 审阅面），props sessionId 按链会话键控。W6 迁位：挂载点进 ChainOutcome 槽
//（终态产物区顶部；链在跑窗口由 ChainOutcome --pending 槽承接，行为不变）。
// 09-13 子3 W3（design §1.2/§3）：运行摘要条 + 运行时间线（观察链数据面只读消费）。
import { ChainRunMetaBar, ChainTimelineFeed } from './ChainTimeline';
import { modelChipView, resolveObservedChainSession } from './chainTimelineView';
// 09-13 子3 W5（design §1.3/§4）：审阅相位（相位状态机 effect + ReviewPhaseView 容器）。
// 09-13 子3 W6（design §1.2/§6）：多会话条（chip 切观察）+ 终态产物区（三态卡钉时间线底部）。
import { ChainSessionBar } from './ChainSessionBar';
import { ChainOutcome } from './ChainOutcome';
import { SourceUpdatesWorkspace } from '../source-updates/SourceUpdatesWorkspace';
import { WritingManuscriptInspection } from './WritingManuscriptInspection';
import { returnFromManuscriptInspection } from './manuscriptInspection';
import { WritingPausedRun } from './WritingPausedRun';
import {
  ContentRatingBadge,
  EnhancedGoalStripList,
  EnhancedRuntimeErrorBanner,
  deriveEnhancedGoalState,
  findChapterSourceRating,
  isChapterEnhancedGoalFamily,
  selectInlineEnhancedGoals,
  useDismissedEnhancedGoalIds,
  useProjectPersistedChapterRatings,
  type FallbackPersistedRatingItem,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import {
  computeChapterPositionMap,
  useChapterAlignedReference,
  type ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import { WritingReferenceDrawer } from './referenceDrawer/WritingReferenceDrawer';
import { ChapterRuleCapsuleBar, shouldWarnOnInternalChapterCopy } from './ChapterRuleCapsuleBar';
import { AuditRescueDrawer } from './AuditRescueDrawer';
import type { WritingAuxDrawerMode } from './WritingAuxDrawerHeader';

const LazyChapterReviewDrawerPane = lazy(() => import('./ChapterReviewDrawerPane'));
import {
  extractLeadingMarkdownH1,
  isPlaceholderChapterTitle,
  resolveChapterDisplayTitle,
} from './chapterDisplayTitle';
import { useTourStore } from '../tour/tourStore';
import { TOUR_STEPS } from '../tour/tourSteps';
import {
  WritingCocreationFooterSlot,
  WritingCocreationToolbarSlot,
} from '../cocreation/WritingCocreationSlot';

export type { ChapterChainDot, ChapterDerivationView };

const EMPTY_HEADINGS: HeadingEntry[] = [];

function mapChainStatusToIndicator(status: string): StatusIndicatorStatus {
  if (status === 'running') return 'running';
  if (status === 'paused') return 'warning';
  if (status === 'completed') return 'success';
  if (status === 'error') return 'error';
  return 'idle';
}

const WritingOutlinePopover = memo(function WritingOutlinePopover({
  manuscriptPath,
  manuscriptAreaRef,
  effectiveView,
  outlineLabel,
  outlineTooltip,
  outlineEmpty,
  navAria,
}: {
  manuscriptPath: string;
  manuscriptAreaRef: RefObject<HTMLDivElement | null>;
  effectiveView: 'manuscript' | 'run';
  outlineLabel: string;
  outlineTooltip: string;
  outlineEmpty: string;
  navAria: string;
}) {
  const [outlineOpen, setOutlineOpen] = useState(false);

  const openContent = useAppStore((s) =>
    outlineOpen ? s.openFiles.find((f) => f.path === manuscriptPath)?.content : undefined,
  );
  const effectiveOutlineText = outlineOpen
    ? (documentBufferRegistry.getText(manuscriptPath) ?? openContent)
    : undefined;
  const [asyncHeadings, setAsyncHeadings] = useState<HeadingEntry[]>(EMPTY_HEADINGS);

  useEffect(() => {
    setOutlineOpen(false);
  }, [manuscriptPath, effectiveView]);

  const useWorkerHeadings = Boolean(
    outlineOpen &&
      effectiveOutlineText !== undefined &&
      effectiveOutlineText.length >= WORKER_OFFLOAD_MIN_CHARS,
  );
  const syncHeadings = useMemo(
    () =>
      !useWorkerHeadings && outlineOpen && effectiveOutlineText !== undefined
        ? extractHeadings(effectiveOutlineText)
        : EMPTY_HEADINGS,
    [useWorkerHeadings, outlineOpen, effectiveOutlineText],
  );
  useEffect(() => {
    if (!useWorkerHeadings || effectiveOutlineText === undefined) return;
    let cancelled = false;
    void extractDocumentHeadingsAsync(effectiveOutlineText).then((items) => {
      if (!cancelled) setAsyncHeadings(items as HeadingEntry[]);
    });
    return () => {
      cancelled = true;
    };
  }, [useWorkerHeadings, effectiveOutlineText]);
  const headings = useWorkerHeadings ? asyncHeadings : syncHeadings;

  const jumpToHeading = useCallback(
    (entry: HeadingEntry) => {
      const area = manuscriptAreaRef.current;
      if (!area) return;
      const richHeadings = area.querySelectorAll(
        '.ProseMirror h1, .ProseMirror h2, .ProseMirror h3, .ProseMirror h4, .ProseMirror h5, .ProseMirror h6',
      );
      const richTarget = richHeadings[entry.index];
      if (richTarget) {
        richTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      const textarea = area.querySelector(
        'textarea.code-editor-textarea',
      ) as HTMLTextAreaElement | null;
      const content = useAppStore
        .getState()
        .openFiles.find((f) => f.path === manuscriptPath)?.content;
      if (textarea && content !== undefined) {
        const lines = content.split('\n');
        let offset = 0;
        for (let i = 0; i < Math.min(entry.line, lines.length); i++) {
          offset += lines[i].length + 1;
        }
        textarea.focus();
        textarea.setSelectionRange(offset, offset);
      }
    },
    [manuscriptAreaRef, manuscriptPath],
  );

  return (
    <Popover
      open={outlineOpen}
      positioning="below-end"
      onOpenChange={(_, data) => setOutlineOpen(data.open)}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="bulletList" width={14} height={14} />}
          aria-label={outlineLabel}
          title={outlineTooltip}
          data-testid="writing-header-outline-btn"
        />
      </PopoverTrigger>
      <PopoverSurface className="writing-header-outline-popover" aria-label={outlineTooltip}>
        {headings.length === 0 ? (
          <p className="writing-header-outline-empty">{outlineEmpty}</p>
        ) : (
          <nav className="writing-header-outline-list" aria-label={navAria}>
            {headings.map((h) => (
              <Button
                appearance="transparent"
                size="small"
                key={`${h.line}-${h.index}`}
                type="button"
                className="doc-outline-item"
                style={{ paddingLeft: `${(h.level - 1) * 0.6 + 0.4}rem` }}
                onClick={() => {
                  jumpToHeading(h);
                  setOutlineOpen(false);
                }}
              >
                {h.text}
              </Button>
            ))}
          </nav>
        )}
      </PopoverSurface>
    </Popover>
  );
});

const EMPTY_H1_MAP: Record<string, string> = {};

type WritingChainHostProps = {
  observedChainId: string | null;
  projectPath: string;
  chapterTitle: string | null;
  resolvedLocale: string;
  writingEnhancedError: boolean;
  writingEnhancedGoalsCount: number;
  hasPausedChapterEnhancedGoal: boolean;
  onRetryEnhanced: () => void;
  enhancedGoalsNode: ReactNode;
  createFirstChapterButton: ReactNode;
  emptyStateNode: ReactNode;
};

const WritingChainHost = memo(function WritingChainHost({
  observedChainId,
  chapterTitle,
  resolvedLocale,
  writingEnhancedError,
  writingEnhancedGoalsCount,
  hasPausedChapterEnhancedGoal,
  onRetryEnhanced,
  enhancedGoalsNode,
  createFirstChapterButton,
  emptyStateNode,
}: WritingChainHostProps) {
  const run = useAppStore((s) =>
    observedChainId !== null ? s.chainRunBySession[observedChainId] : undefined,
  );
  const timeline = useAppStore((s) =>
    observedChainId !== null ? s.chainTimelineBySession[observedChainId] : undefined,
  );
  const observedSessionActiveModel = useAppStore((s) =>
    observedChainId !== null ? s.activeModelBySession?.[observedChainId] : undefined,
  );
  const modelConfig = useAppStore(
    (s) => s.modelConfig as import('@closure/shared-contracts').ModelConfig | undefined,
  );
  const modelChip = modelChipView(
    run,
    run
      ? run.status === 'completed'
        ? { modelConfig }
        : { sessionActiveModel: observedSessionActiveModel, modelConfig }
      : undefined,
  );

  return (
    <>
      {/* W6：多会话条（chip 列表 = chainRunBySession × sessionProjectPaths 项目过滤；无 chip 不渲染）。 */}
      <ChainSessionBar observedChainId={observedChainId} />
      {observedChainId !== null ? createFirstChapterButton : null}
      {/* W3：运行摘要条（无观察链不渲染——无物可汇总，空态卡承载引导）。 */}
      {observedChainId !== null ? (
        <ChainRunMetaBar
          run={run}
          timeline={timeline}
          chapterTitle={chapterTitle}
          modelChip={modelChip}
          enterReview={null}
        />
      ) : null}
      {/* W5：主区双相位——审阅相位（暂停卡随 pauseKind 切换）/ 运行相位（时间线；无链空态卡）。 */}
      <div className="writing-phase" data-writing-phase="run">
        <div className="enhanced-writing-run-stack">
          {writingEnhancedError ? (
            <div className="enhanced-goal-strip-stack enhanced-goal-strip-stack--writing-run">
              <EnhancedRuntimeErrorBanner locale={resolvedLocale} onRetry={onRetryEnhanced} />
            </div>
          ) : null}
          {enhancedGoalsNode}
          {observedChainId !== null && run !== undefined ? (
            <>
              <ChainTimelineFeed timeline={timeline} run={run} />
              <WritingPausedRun
                sessionId={observedChainId}
                run={run}
                suppressedByEnhancedGoal={hasPausedChapterEnhancedGoal}
              />
              <ChainOutcome sessionId={observedChainId} run={run} timeline={timeline} />
            </>
          ) : writingEnhancedGoalsCount === 0 ? (
            emptyStateNode
          ) : null}
        </div>
      </div>
    </>
  );
});

export function WritingPage() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const creatingFirstChapter = useAppStore((s) => s.creatingFirstChapter);
  const createFirstNovelChapter = useAppStore((s) => s.createFirstNovelChapter);
  // W3：仅订阅标量观察链 ID / 状态 / 暂停章 ID，高频 chainRunBySession/chainTimelineBySession
  // 隔离在 WritingChainHost 内，避免流式帧连坐重绘整个写作页与左侧章列表。
  const currentProjectPathForChain = currentProject?.path ?? null;
  const observedChainId = useAppStore((s) =>
    currentProjectPathForChain
      ? resolveObservedChainSession({
          selectedChainSessionId: s.selectedChainSessionId,
          chainRunBySession: s.chainRunBySession,
          chainRunAnchorByProject: s.chainRunAnchorByProject,
          projectPath: currentProjectPathForChain,
        })
      : null,
  );
  const observedRunStatus = useAppStore((s) =>
    observedChainId !== null ? s.chainRunBySession[observedChainId]?.status : undefined,
  );
  const pausedChapterId = useChapterReviewStore((s) =>
    observedChainId !== null ? s.pausedReviewBySession[observedChainId]?.chapterId : undefined,
  );
  // F5（§7.5 空态上下文）：大纲卷数（零章态「已规划 N 卷」的真数据源）+ 空态动作所需 actions。
  const creativeFields = useAppStore((s) => s.creativeFields);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const presetDraft = useAppStore((s) => s.presetDraft);
  // W6 + 2A：章卡衍生状态面（slice 查询/重提取；本页只读消费 + 挂载期/切章/手改保存/chapter:changed 触发拉取）。
  const chapterDerivationByChapter = useAppStore((s) => s.chapterDerivationByChapter);
  const chapterReExtracting = useAppStore((s) => s.chapterReExtracting);
  const staleChapters = useAppStore((s) => s.staleChapters);
  const loadChapterDerivationStatus = useAppStore((s) => s.loadChapterDerivationStatus);
  const reExtractChapterDerivation = useAppStore((s) => s.reExtractChapterDerivation);
  const sourceUpdatesMode = useSourceUpdatesStore((s) => s.sourceUpdatesMode);
  const showSourceUpdates = useSourceUpdatesStore((s) => s.showSourceUpdates);
  const chapterStorySyncDrafts = useAppStore((s) => s.chapterStorySyncDraftByChapter);
  const openWorkbenchDraft = useAppStore((s) => s.openWorkbenchDraft);
  // W11a（design §16.2）：页内稿件——当前打开章 + 主区分段视图（页内态，writingPageSlice）。
  const writingChapterId = useAppStore((s) => s.writingChapterId);
  const writingView = useAppStore((s) => s.writingView);
  const setWritingView = useAppStore((s) => s.setWritingView);
  const requestFind = useAppStore((s) => s.requestFind);
  const atlasHostTarget = useAppStore((s) => s.atlasHostTarget);
  const clearAtlasHostTarget = useAppStore((s) => s.clearAtlasHostTarget);
  const { t } = useI18n(resolvedLocale);
  const inspection = useAppStore((state) => state.manuscriptInspection);
  const savedReturn = useAppStore((state) => state.savedManuscriptReturn);
  const tourActive = useTourStore((s) => s.active);
  const tourStepIndex = useTourStore((s) => s.stepIndex);

  const chapterIndexMap = useMemo(() => buildChapterIndexMap(novelChapters), [novelChapters]);
  const placeholderChapterByPath = useMemo(
    () =>
      buildPlaceholderChapterPathMap(
        novelChapters,
        currentProject?.path,
        isPlaceholderChapterTitle,
      ),
    [novelChapters, currentProject?.path],
  );
  const openChapterEntry =
    writingChapterId !== null ? chapterIndexMap.get(writingChapterId) : undefined;
  const openChapter = openChapterEntry?.chapter;
  const openChapterOrder = openChapterEntry ? openChapterEntry.index + 1 : 1;
  const manuscriptPath = chapterManuscriptPath(openChapter, currentProject?.path);
  const manuscriptLoaded = useAppStore((s) =>
    manuscriptPath !== null ? s.openFiles.some((f) => f.path === manuscriptPath) : false,
  );
  const manuscriptDirty = useAppStore((s) => {
    if (manuscriptPath === null) return false;
    const f = s.openFiles.find((item) => item.path === manuscriptPath);
    return Boolean(f && f.kind !== 'image' && f.kind !== 'docx' && f.content !== f.savedContent);
  });
  const manuscriptSavedContent = useAppStore((s) =>
    manuscriptPath !== null
      ? s.openFiles.find((f) => f.path === manuscriptPath)?.savedContent
      : undefined,
  );
  const foldCaseForProject = currentProject?.path
    ? isCaseInsensitivePathPlatform(currentProject.path)
    : false;
  const h1TitlesByChapterId = useAppStore(
    useShallow((s) =>
      placeholderChapterByPath.size === 0
        ? EMPTY_H1_MAP
        : collectOpenChapterH1Titles(
            s.openFiles,
            placeholderChapterByPath,
            foldCaseForProject,
            'content',
            extractLeadingMarkdownH1,
            isPlaceholderChapterTitle,
          ),
    ),
  );
  const savedH1TitlesByChapterId = useAppStore(
    useShallow((s) =>
      placeholderChapterByPath.size === 0
        ? EMPTY_H1_MAP
        : collectOpenChapterH1Titles(
            s.openFiles,
            placeholderChapterByPath,
            foldCaseForProject,
            'savedContent',
            extractLeadingMarkdownH1,
            isPlaceholderChapterTitle,
          ),
    ),
  );
  const manuscriptAreaRef = useRef<HTMLDivElement>(null);
  // 零章时没有稿件可编辑——只保留运行视图（分段切换不渲染）。
  const effectiveView = novelChapters.length > 0 ? writingView : 'run';

  // Wave 8B: consume reverse navigation from Atlas -> Writing page (by chapterId or chapterOrdinal)
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'writing' || !currentProject) return;
    if (normalizePath(atlasHostTarget.projectPath) !== normalizePath(currentProject.path)) return;
    const { chapterId: targetChapterId, chapterOrdinal: targetOrdinal } = atlasHostTarget.target;
    clearAtlasHostTarget(atlasHostTarget.requestId);
    if (novelChapters.length === 0) return;
    const matched =
      (targetChapterId ? chapterIndexMap.get(targetChapterId)?.chapter : undefined) ??
      (typeof targetOrdinal === 'number'
        ? novelChapters.find(
            (c) => c.sortOrder + 1 === targetOrdinal || c.sortOrder === targetOrdinal,
          )
        : undefined);
    if (matched) {
      void openWriting(matched);
    }
  }, [atlasHostTarget, clearAtlasHostTarget, currentProject, novelChapters, chapterIndexMap]);

  // 选中章的稿件不在 openFiles（作者在文件视图里关了它 / 切页期间读盘未落）→ 补装一次。
  // 每个路径只自动补装一次（读盘失败不反复重试）；稿件在场即复位，之后再被关闭可再补装。
  const manuscriptLoadAttemptRef = useRef<string | null>(null);
  const sandboxChapterSeededPathRef = useRef<string | null>(null);
  useEffect(() => {
    const isSandbox = Boolean(
      (currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
    );
    const projPath = currentProject?.path ?? null;
    if (!isSandbox || !projPath || novelChapters.length === 0 || inspection) return;
    if (sandboxChapterSeededPathRef.current === projPath) return;
    if (writingChapterId !== null) {
      sandboxChapterSeededPathRef.current = projPath;
      return;
    }
    const ch03 =
      novelChapters.find(
        (c) => c.id === 'ch03' || c.id === 'ch-03' || /旧钟楼|停摆指针/.test(c.title ?? ''),
      ) ?? novelChapters[0];
    if (ch03) {
      sandboxChapterSeededPathRef.current = projPath;
      void openWriting(ch03);
    }
  }, [currentProject, novelChapters, writingChapterId, inspection]);
  useEffect(() => {
    if (inspection) return;
    if (manuscriptLoaded) {
      manuscriptLoadAttemptRef.current = null;
      return;
    }
    if (effectiveView !== 'manuscript' || manuscriptPath === null || openChapter === undefined)
      return;
    if (manuscriptLoadAttemptRef.current === manuscriptPath || isManuscriptLoading(manuscriptPath))
      return;
    manuscriptLoadAttemptRef.current = manuscriptPath;
    void openWriting(openChapter);
  }, [effectiveView, manuscriptPath, manuscriptLoaded, openChapter, inspection]);

  const observedPaused = observedRunStatus === 'paused';
  const isSandboxProject = Boolean(
    (currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
  );
  useEffect(() => {
    if (!currentProject?.path || isSandboxProject || inspection) return;
    const entries = Object.entries(savedH1TitlesByChapterId);
    if (entries.length === 0) return;
    const updateMeta = useAppStore.getState().updateChapterDistributionMeta;
    if (typeof updateMeta !== 'function') return;
    for (const [chapterId, h1Title] of entries) {
      updateMeta(chapterId, { title: h1Title });
    }
  }, [currentProject?.path, isSandboxProject, inspection, savedH1TitlesByChapterId]);
  const enhancedChainScope =
    currentProject && observedChainId !== null && !inspection
      ? { kind: 'session' as const, projectPath: currentProject.path, sessionId: observedChainId }
      : null;
  const enhancedProjectScope =
    currentProject && !inspection && !isSandboxProject
      ? { kind: 'session' as const, projectPath: currentProject.path, sessionId: '*' }
      : null;
  const enhancedChainRuntime = useEnhancedGenerationRuntime(enhancedChainScope);
  const enhancedProjectRuntime = useEnhancedGenerationRuntime(enhancedProjectScope);
  const dismissedEnhancedIds = useDismissedEnhancedGoalIds(currentProject?.path);
  const writingEnhancedGoals = useMemo(
    () =>
      selectInlineEnhancedGoals(
        [
          ...enhancedChainRuntime.goals,
          ...enhancedProjectRuntime.goals.filter((item) =>
            isChapterEnhancedGoalFamily(item.goal.family),
          ),
        ],
        dismissedEnhancedIds,
      ),
    [enhancedChainRuntime.goals, enhancedProjectRuntime.goals, dismissedEnhancedIds],
  );
  const manuscriptEnhancedGoals = writingEnhancedGoals;
  const hasPausedChapterEnhancedGoal = useMemo(
    () =>
      writingEnhancedGoals.some((item) => {
        if (!isChapterEnhancedGoalFamily(item.goal.family)) return false;
        const state = deriveEnhancedGoalState(item.goal, item.busy);
        return state.isPaused || state.canContinueOriginalWorkflow;
      }),
    [writingEnhancedGoals],
  );
  const writingEnhancedError =
    enhancedChainRuntime.status === 'error' || enhancedProjectRuntime.status === 'error';
  const persistedChapterRatings = useProjectPersistedChapterRatings(
    currentProject?.path,
    novelChapters,
    !inspection,
  );
  const openChapterRating = useMemo(() => {
    if (!openChapter) return null;
    for (const item of writingEnhancedGoals) {
      const match = findChapterSourceRating(item.ratings, openChapter.id);
      if (match) return match;
    }
    return null;
  }, [writingEnhancedGoals, openChapter]);
  const openChapterPersistedRating = openChapter
    ? (persistedChapterRatings[openChapter.id] ?? null)
    : null;
  const fallbackOpenChapterRatings = useMemo<FallbackPersistedRatingItem[]>(() => {
    if (!openChapter || !openChapterPersistedRating) return [];
    const stale = chapterDerivationByChapter[openChapter.id]?.stale === true;
    return [
      {
        id: openChapter.id,
        tag: openChapterPersistedRating,
        sourceDomain: 'chapter-file',
        isStale: stale,
      },
    ];
  }, [openChapter, openChapterPersistedRating, chapterDerivationByChapter]);

  // W6：衍生状态拉取时机 = 挂载（进页面）+ 章列变化 + 切章（writingChapterId）+ 切项目（projectPath）
  // + 手工编辑保存（同路径 savedContent 变化）+ chapter:changed 工具事件通知。无项目跳过。
  const derivationProjectPath = currentProject?.path;
  useEffect(() => {
    if (derivationProjectPath === undefined || inspection || savedReturn) return;
    void loadChapterDerivationStatus();
  }, [
    derivationProjectPath,
    novelChapters,
    writingChapterId,
    loadChapterDerivationStatus,
    inspection,
    savedReturn,
  ]);

  const savedContentBaselineRef = useRef<{ path: string | null; savedContent: string | undefined }>(
    {
      path: null,
      savedContent: undefined,
    },
  );
  useEffect(() => {
    const prev = savedContentBaselineRef.current;
    savedContentBaselineRef.current = {
      path: manuscriptPath,
      savedContent: manuscriptSavedContent,
    };
    if (derivationProjectPath === undefined || inspection || savedReturn) return;
    if (
      manuscriptPath !== null &&
      prev.path === manuscriptPath &&
      prev.savedContent !== undefined &&
      manuscriptSavedContent !== undefined &&
      prev.savedContent !== manuscriptSavedContent
    ) {
      void loadChapterDerivationStatus();
    }
  }, [
    derivationProjectPath,
    manuscriptPath,
    manuscriptSavedContent,
    loadChapterDerivationStatus,
    inspection,
    savedReturn,
  ]);

  useEffect(() => {
    if (derivationProjectPath === undefined || typeof window === 'undefined') return;
    const expectedProj = normalizePath(derivationProjectPath);
    const onToolEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ type?: unknown; projectPath?: unknown }>).detail;
      if (!detail || detail.type !== 'chapter:changed') return;
      if (
        typeof detail.projectPath === 'string' &&
        normalizePath(detail.projectPath) !== expectedProj
      )
        return;
      void loadChapterDerivationStatus();
    };
    window.addEventListener('closure:tool-event', onToolEvent);
    return () => window.removeEventListener('closure:tool-event', onToolEvent);
  }, [derivationProjectPath, loadChapterDerivationStatus]);

  const staleChapterIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of staleChapters ?? []) set.add(item.chapterId);
    return set;
  }, [staleChapters]);
  const openChapterDerivation =
    openChapter !== undefined ? chapterDerivationByChapter[openChapter.id] : undefined;
  const openChapterReExtracting =
    openChapter !== undefined ? chapterReExtracting?.[openChapter.id] === true : false;
  const openChapterInStaleList =
    openChapter !== undefined ? staleChapterIdSet.has(openChapter.id) : false;
  // 区分「正文改动后记忆待同步」与「已同步但尚未生成章节摘要」，避免 2A 同步清零 derivationStale 后按钮与 aria-label 仍残留待同步文案。
  const openChapterHasStaleEdits = Boolean(
    openChapterInStaleList ||
      (openChapterDerivation &&
        (openChapterDerivation.synopsisStale ||
          (openChapterDerivation.stale && openChapterDerivation.summaryPresent))),
  );
  const openChapterSummaryMissing = Boolean(
    !openChapterHasStaleEdits && openChapterDerivation && !openChapterDerivation.summaryPresent,
  );
  const openChapterNeedsReExtract = openChapterHasStaleEdits || openChapterSummaryMissing;
  const openChapterReExtractLabel = openChapterReExtracting
    ? t('writing.header.reExtractBusy')
    : openChapterHasStaleEdits
      ? t('writing.header.reExtractNeeded')
      : t('writing.header.reExtractSummaryMissing');
  const openChapterReExtractTooltip = openChapterHasStaleEdits
    ? t('writing.header.reExtractTooltip')
    : t('writing.header.reExtractSummaryMissingTooltip');

  const handleReExtractOpenChapter = useCallback(async () => {
    if (!openChapter || useAppStore.getState().chapterReExtracting?.[openChapter.id] === true)
      return;
    flushPendingEditorContent();
    if (manuscriptPath) {
      const file = useAppStore.getState().openFiles.find((f) => f.path === manuscriptPath);
      if (file && file.content !== file.savedContent) {
        try {
          await useAppStore.getState().saveFile(manuscriptPath);
        } catch {
          // Continue to re-extract so the user receives explicit error feedback if backend fails
        }
      }
    }
    await reExtractChapterDerivation(openChapter.id);
  }, [openChapter, manuscriptPath, reExtractChapterDerivation]);

  // Unified right auxiliary drawer (Reference Alt+R | Audit Rescue | Full-Chapter Review)
  const [activeRightDrawer, setActiveRightDrawer] = useState<'closed' | WritingAuxDrawerMode>(() =>
    readTypedStorage(STORAGE_KEYS.writingReferenceDrawerOpen) === 'true' ? 'reference' : 'closed',
  );
  const [copyGuardNotice, setCopyGuardNotice] = useState<string | null>(null);

  const persistRefDrawerOpen = useCallback((isOpen: boolean) => {
    writeTypedStorage(STORAGE_KEYS.writingReferenceDrawerOpen, String(isOpen));
  }, []);

  const setRightDrawer = useCallback(
    (next: 'closed' | WritingAuxDrawerMode) => {
      setActiveRightDrawer(next);
      persistRefDrawerOpen(next === 'reference');
    },
    [persistRefDrawerOpen],
  );

  useEffect(() => {
    const isSandbox = Boolean(
      (currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase,
    );
    if (!isSandbox || !tourActive) return;
    const stepId = TOUR_STEPS[tourStepIndex]?.id;
    if (stepId === 'writing-k1-drawer') {
      setActiveRightDrawer('reference');
    } else if (stepId === 'workbench-director') {
      setActiveRightDrawer('closed');
    }
  }, [currentProject, tourActive, tourStepIndex]);

  const toggleRefDrawer = useCallback(() => {
    setActiveRightDrawer((prev) => {
      const next = prev === 'closed' ? 'reference' : 'closed';
      persistRefDrawerOpen(next === 'reference');
      return next;
    });
  }, [persistRefDrawerOpen]);

  const alignedReference = useChapterAlignedReference({
    activeChapter: (openChapter as ExtendedNovelChapterMeta | undefined) ?? null,
    manuscriptPath,
    enabled: Boolean(currentProject) && !inspection && !savedReturn,
  });

  const chapterPositionMap = useMemo(
    () =>
      computeChapterPositionMap(
        novelChapters as ExtendedNovelChapterMeta[],
        alignedReference.writingRules.bookDistributionProfile,
      ),
    [novelChapters, alignedReference.writingRules.bookDistributionProfile],
  );

  useEffect(() => {
    setCopyGuardNotice(null);
  }, [openChapter?.id]);

  useEffect(() => {
    if (!currentProject || inspection || novelChapters.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && matchesKeyCode(e, 'R')) {
        e.preventDefault();
        toggleRefDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentProject, inspection, novelChapters.length, toggleRefDrawer]);

  const handleManuscriptCopyCapture = useCallback(() => {
    if (
      shouldWarnOnInternalChapterCopy(
        alignedReference.chapterInfo,
        alignedReference.writingRules.bookDistributionProfile,
      )
    ) {
      const msg = t('chapterRuleCapsule.copyInternalGuardNotice', {
        displayNumber: alignedReference.chapterInfo?.displayNumber ?? '',
      });
      setCopyGuardNotice(msg);
    }
  }, [alignedReference.chapterInfo, alignedReference.writingRules.bookDistributionProfile, t]);

  const formatUnnamedChapter = useCallback((id: string) => t('novelChapter.unnamed', { id }), [t]);
  const resolvedChapterTitlesById = useMemo(() => {
    const out: Record<string, string> = {};
    for (const ch of novelChapters) {
      const h1 = h1TitlesByChapterId[ch.id];
      out[ch.id] = resolveChapterDisplayTitle(ch, h1 ? `# ${h1}` : undefined, formatUnnamedChapter);
    }
    return out;
  }, [novelChapters, h1TitlesByChapterId, formatUnnamedChapter]);
  const openChapterDisplayTitle = openChapter
    ? (resolvedChapterTitlesById[openChapter.id] ??
      (openChapter.title || formatUnnamedChapter(openChapter.id)))
    : '';
  const effectiveOpenChapter = useMemo(() => {
    if (!openChapter) return undefined;
    if (!openChapterDisplayTitle || openChapter.title === openChapterDisplayTitle) {
      return openChapter as ExtendedNovelChapterMeta;
    }
    return {
      ...(openChapter as ExtendedNovelChapterMeta),
      title: openChapterDisplayTitle,
    };
  }, [openChapter, openChapterDisplayTitle]);
  const handleOpenChapter = useCallback((ch: NovelChapterMeta) => {
    const guard = useAppStore.getState().guardStaleChapterLeave;
    if (typeof guard === 'function') {
      guard(
        () => {
          void openWriting(ch);
        },
        { targetChapterId: ch.id },
      );
    } else {
      void openWriting(ch);
    }
  }, []);
  const handleShowChapterSources = useCallback(
    (chapterId: string) => {
      showSourceUpdates('detail', chapterId);
    },
    [showSourceUpdates],
  );
  const handleShowBatchSources = useCallback(() => {
    showSourceUpdates('batch', writingChapterId ?? undefined);
  }, [showSourceUpdates, writingChapterId]);
  const batchSyncTooltip = t('writing.header.batchSyncTooltip');

  // 无 currentProject 守卫：工作区常开项目，此分支只防持久化 activePage 等边角路径。
  if (!currentProject) {
    return (
      <div className="writing-page writing-page--guarded">
        {/* W7a：共享 EmptyState（未开项目 = 真空态，保留星芒）。 */}
        <EmptyState
          className="writing-empty"
          data-writing-guard="no-project"
          iconName="edit"
          title={t('writing.noProject.title')}
          description={t('writing.noProject.body')}
        />
      </div>
    );
  }

  if (inspection)
    return (
      <div className="writing-page">
        {inspection.target.projectId === currentProject.projectId &&
        inspection.target.projectPath === currentProject.path ? (
          <WritingManuscriptInspection selection={inspection} />
        ) : (
          <PanelEmpty decorated={false} title={t('workbench.manuscript.failure.identity')} />
        )}
      </div>
    );

  // F5（§7.5 零章态）：outline V2 phases 数（unknown seam 守卫读取——大纲缺/坏形态归 0，文案
  // 走「先立大纲」如实行，不造卷数）。
  const outlinePhases = (creativeFields as { outline?: { phases?: unknown } }).outline?.phases;
  const outlineVolumeCount = Array.isArray(outlinePhases) ? outlinePhases.length : 0;

  // 章名派生（leader 路径 pause 后可判；stub 链/运行中 → null → fallback「写章链」）。
  let chapterTitle: string | null = null;
  if (observedChainId !== null && pausedChapterId !== undefined) {
    const chapter = chapterIndexMap.get(pausedChapterId)?.chapter;
    if (chapter) {
      chapterTitle = t('writing.run.chapter', {
        n: Number.isFinite(chapter.sortOrder) ? chapter.sortOrder + 1 : chapter.id,
        title:
          resolvedChapterTitlesById[chapter.id] ??
          (chapter.title || t('novelChapter.unnamed', { id: chapter.id })),
      });
    }
  }

  const createFirstChapterButton =
    novelChapters.length === 0 ? (
      <Button
        appearance="secondary"
        disabled={creatingFirstChapter}
        onClick={() => {
          void createFirstNovelChapter().then((result) => {
            if (result.error) useToastStore.getState().showToast(t(result.error), 'error');
          });
        }}
      >
        {t('novelChapter.createFirstChapter')}
      </Button>
    ) : null;

  return (
    <div className="writing-page closure-detail-host" data-tour-target="tour-writing-stage">
      <div
        className="writing-preserved"
        hidden={sourceUpdatesMode === 'batch'}
        inert={sourceUpdatesMode === 'batch' || undefined}
      >
        {/* F5 CR-1（§7.5「空章节列收起」）：零章态整列收起不渲染——空列（标题+空文案+提示）
          对主区引导卡是死重（该态引导卡承载引导，flex 布局主区自然占满）；有章节时列照常。 */}
        {novelChapters.length > 0 ? (
          <WritingChapterSidebar
            projectPath={currentProject.path}
            novelChapters={novelChapters}
            chapterPositionMap={chapterPositionMap}
            writingChapterId={writingChapterId}
            chapterDerivationByChapter={chapterDerivationByChapter}
            chapterStorySyncDrafts={chapterStorySyncDrafts}
            observedPaused={observedPaused}
            pausedChapterId={pausedChapterId}
            chaptersTitle={t('writing.chapters.title')}
            chaptersHint={t('writing.chapters.hint')}
            staleLabel={t('writing.chapters.staleBadge')}
            storySyncDraftLabel={t('workbench.drafts.openSaved')}
            sourcesLabel={t('sourceUpdates.details')}
            batchSyncTooltip={batchSyncTooltip}
            batchSourcesTitle={t('sourceUpdates.title')}
            resolvedTitlesById={resolvedChapterTitlesById}
            formatUnnamedChapter={formatUnnamedChapter}
            onOpenChapter={handleOpenChapter}
            onOpenStorySyncDraft={openWorkbenchDraft}
            onShowChapterSources={handleShowChapterSources}
            onShowBatchSources={handleShowBatchSources}
          />
        ) : null}
        <div className="writing-main" data-writing-view={effectiveView}>
          {/* W11a（design §16.2）：主区分段切换「稿件 / 写作运行」（Win11 SegmentedControl 同款）。
            有观察链时「写作运行」带静态状态点（同屏循环动画预算归时间线运行节点）；进审阅
            （上升沿 / 进审阅钮 / 通知跳转）由 setWritingPhase('review') 统一切回运行视图。
            零章不渲染（无稿件可编辑）。 */}
          {novelChapters.length > 0 ? (
            <div className="writing-viewbar">
              <TabList
                className="writing-viewtabs"
                size="small"
                selectedValue={effectiveView}
                aria-label={t('writing.view.label')}
                onTabSelect={(_, data) => setWritingView(data.value as 'manuscript' | 'run')}
              >
                <Tab value="manuscript" data-writing-view-tab="manuscript">
                  {t('writing.view.manuscript')}
                </Tab>
                <Tab value="run" data-writing-view-tab="run">
                  <span className="writing-viewtab-label">{t('writing.view.run')}</span>
                  {observedChainId !== null && observedRunStatus !== undefined ? (
                    <StatusIndicator
                      status={mapChainStatusToIndicator(observedRunStatus)}
                      static
                      className="writing-viewtab-dot"
                      data-writing-run-dot={observedRunStatus}
                      role="img"
                      aria-label={t(`writing.run.status.${observedRunStatus}`)}
                    />
                  ) : manuscriptEnhancedGoals.length > 0 ? (
                    <StatusIndicator
                      status={hasPausedChapterEnhancedGoal ? 'warning' : 'running'}
                      static
                      className="writing-viewtab-dot"
                      data-writing-run-dot={hasPausedChapterEnhancedGoal ? 'paused' : 'running'}
                      role="img"
                      aria-label={t(
                        hasPausedChapterEnhancedGoal
                          ? 'writing.run.status.paused'
                          : 'writing.run.status.running',
                      )}
                    />
                  ) : null}
                </Tab>
              </TabList>
              {effectiveView === 'manuscript' && openChapter !== undefined ? (
                <div className="writing-header-chapter" data-testid="writing-header-chapter">
                  <span className="writing-header-chapter-title" title={openChapterDisplayTitle}>
                    {openChapterDisplayTitle}
                  </span>
                  {manuscriptDirty ? (
                    <span
                      className="closure-embedded-editor__dirty"
                      data-embedded-dirty
                      role="img"
                      aria-label={t('fileEditor.unsavedDot')}
                      title={t('fileEditor.unsavedDot')}
                    />
                  ) : null}
                </div>
              ) : null}
              {(openChapterRating || openChapterPersistedRating) && (
                <ContentRatingBadge
                  rating={openChapterRating}
                  persistedTag={openChapterPersistedRating}
                  isStale={openChapterDerivation?.stale === true}
                  density="header"
                  locale={resolvedLocale}
                />
              )}
              <div className="writing-viewbar-actions">
                {effectiveView === 'manuscript' &&
                openChapter !== undefined &&
                manuscriptLoaded &&
                manuscriptPath !== null ? (
                  <>
                    <Tooltip
                      label={t('writing.header.findTooltip', {
                        shortcut: formatShortcut({ mod: true, key: 'F' }),
                      })}
                    >
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<FluentIcon name="search" width={14} height={14} />}
                        aria-label={t('writing.header.find')}
                        data-testid="writing-header-find-btn"
                        onClick={() => requestFind('find')}
                      />
                    </Tooltip>
                    <WritingOutlinePopover
                      manuscriptPath={manuscriptPath}
                      manuscriptAreaRef={manuscriptAreaRef}
                      effectiveView={effectiveView}
                      outlineLabel={t('writing.header.outline')}
                      outlineTooltip={t('writing.header.outlineTooltip')}
                      outlineEmpty={t('writing.header.outlineEmpty')}
                      navAria={t('writing.docOutline.navAria')}
                    />
                    <Tooltip label={t('fileEditor.openInTab')}>
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<FluentIcon name="openInNew" width={14} height={14} />}
                        data-embedded-open-in-tab
                        aria-label={t('fileEditor.openInTab')}
                        onClick={() => {
                          const guard = useAppStore.getState().guardStaleChapterLeave;
                          if (typeof guard === 'function') {
                            guard(() => openFileInTab(manuscriptPath), { targetMainView: 'files' });
                          } else {
                            openFileInTab(manuscriptPath);
                          }
                        }}
                      />
                    </Tooltip>
                  </>
                ) : null}
                <Tooltip
                  label={t('writingReferenceDrawer.toggleTooltip', {
                    shortcut: formatShortcut({ alt: true, key: 'R' }),
                  })}
                >
                  <Button
                    className="writing-viewbar-toggle"
                    appearance={activeRightDrawer !== 'closed' ? 'primary' : 'subtle'}
                    size="small"
                    aria-pressed={activeRightDrawer !== 'closed'}
                    aria-label={t('writingReferenceDrawer.toggleButton')}
                    data-testid="toggle-reference-drawer-btn"
                    onClick={toggleRefDrawer}
                  >
                    <FluentIcon name="sidebar" width={14} height={14} />
                    <span className="writing-viewbar-btn-label">
                      {t('writingReferenceDrawer.toggleButton')}
                    </span>
                  </Button>
                </Tooltip>
                {openChapter !== undefined &&
                (openChapterNeedsReExtract || openChapterReExtracting) ? (
                  <Tooltip label={openChapterReExtractTooltip}>
                    <Button
                      className="writing-reextract-btn"
                      appearance={
                        openChapterHasStaleEdits && !openChapterReExtracting ? 'primary' : 'subtle'
                      }
                      size="small"
                      disabled={openChapterReExtracting}
                      aria-busy={openChapterReExtracting}
                      aria-label={openChapterReExtractLabel}
                      data-testid="writing-reextract-chapter-btn"
                      onClick={() => {
                        void handleReExtractOpenChapter();
                      }}
                    >
                      {openChapterReExtracting ? (
                        <Spinner size="extra-tiny" aria-hidden="true" />
                      ) : (
                        <FluentIcon name="refresh" width={14} height={14} />
                      )}
                      {openChapterHasStaleEdits && !openChapterReExtracting ? (
                        <PresenceBadge
                          size="extra-small"
                          status="away"
                          className="writing-reextract-dot"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span className="writing-viewbar-btn-label">{openChapterReExtractLabel}</span>
                    </Button>
                  </Tooltip>
                ) : null}
                <WritingCocreationToolbarSlot
                  chapterId={effectiveOpenChapter?.id}
                  chapterTitle={openChapterDisplayTitle}
                  chapterOrder={openChapterOrder}
                  chapterContentFile={
                    effectiveOpenChapter?.sections?.find((s) => s.contentFile)?.contentFile
                  }
                  manuscriptPath={manuscriptPath}
                  manuscriptText={manuscriptSavedContent}
                />
                <TavernScriptButtonsMenu
                  projectPath={currentProject?.path ?? null}
                  scene="chapter_draft"
                  positioning="below-end"
                  variant="toolbar"
                />
              </div>
            </div>
          ) : null}
          <ContentTransition transitionKey={effectiveView} className="writing-view-transition">
            {effectiveView === 'manuscript' ? (
              <div
                className="writing-manuscript-area"
                ref={manuscriptAreaRef}
                onCopyCapture={handleManuscriptCopyCapture}
              >
                {savedReturn && (
                  <Button
                    appearance="subtle"
                    size="small"
                    onClick={() => {
                      if (!returnFromManuscriptInspection(savedReturn))
                        useToastStore
                          .getState()
                          .showToast(
                            t('workbench.manuscript.failure.origin-unavailable'),
                            'warning',
                          );
                    }}
                  >
                    {t('workbench.manuscript.back')}
                  </Button>
                )}
                {(writingEnhancedError || manuscriptEnhancedGoals.length > 0) && (
                  <div
                    className="enhanced-goal-strip-stack enhanced-goal-strip-stack--manuscript"
                    data-testid="writing-manuscript-enhanced-stack"
                  >
                    {writingEnhancedError && (
                      <EnhancedRuntimeErrorBanner
                        locale={resolvedLocale}
                        onRetry={() => {
                          void enhancedChainRuntime.refresh();
                          void enhancedProjectRuntime.refresh();
                        }}
                      />
                    )}
                    <EnhancedGoalStripList
                      entries={manuscriptEnhancedGoals}
                      projectPath={currentProject?.path}
                      fallbackPersistedRatings={fallbackOpenChapterRatings}
                      locale={resolvedLocale}
                    />
                  </div>
                )}
                {effectiveOpenChapter !== undefined && manuscriptPath !== null ? (
                  <div className="writing-manuscript-sheet">
                    <ChapterRuleCapsuleBar
                      chapter={effectiveOpenChapter}
                      manuscriptPath={manuscriptPath}
                      reference={alignedReference}
                      externalCopyGuardNotice={copyGuardNotice}
                      onDismissExternalCopyGuard={() => setCopyGuardNotice(null)}
                    />
                    <ContentTransition
                      transitionKey={manuscriptLoaded ? 'loaded' : 'loading'}
                      distance={0}
                      className="writing-manuscript-transition"
                    >
                      {manuscriptLoaded ? (
                        <EmbeddedFileEditor
                          key={manuscriptPath}
                          path={manuscriptPath}
                          hideHeader
                          hideOutline
                          className="writing-manuscript"
                          title={openChapterDisplayTitle}
                        />
                      ) : (
                        <PanelLoading
                          className="writing-manuscript-state"
                          data-writing-manuscript="loading"
                          label={t('writing.manuscript.loading')}
                          rows={4}
                        />
                      )}
                    </ContentTransition>
                  </div>
                ) : (
                  // 未选章（或所选章已删 / 无稿件文件）= 提示性空态，不加星芒。
                  <PanelEmpty
                    className="writing-manuscript-state"
                    data-writing-manuscript="none"
                    iconName="edit"
                    decorated={false}
                    title={t('writing.manuscript.selectHint')}
                  />
                )}
              </div>
            ) : (
              <WritingChainHost
                observedChainId={observedChainId}
                projectPath={currentProject.path}
                chapterTitle={chapterTitle}
                resolvedLocale={resolvedLocale}
                writingEnhancedError={writingEnhancedError}
                writingEnhancedGoalsCount={writingEnhancedGoals.length}
                hasPausedChapterEnhancedGoal={hasPausedChapterEnhancedGoal}
                onRetryEnhanced={() => {
                  void enhancedChainRuntime.refresh();
                  void enhancedProjectRuntime.refresh();
                }}
                enhancedGoalsNode={
                  writingEnhancedGoals.length > 0 ? (
                    <div className="enhanced-goal-strip-stack enhanced-goal-strip-stack--writing-run">
                      <EnhancedGoalStripList
                        entries={writingEnhancedGoals}
                        projectPath={currentProject?.path}
                        fallbackPersistedRatings={fallbackOpenChapterRatings}
                        locale={resolvedLocale}
                      />
                    </div>
                  ) : null
                }
                createFirstChapterButton={createFirstChapterButton}
                emptyStateNode={
                  // F5（§7.5 空态上下文动作——真数据分支）：有章 = 「打开最近稿件」（sortOrder 末章，
                  // openWriting 无参语义）+「讨论下一章」（预填工作台草稿由作者发送，不自动调模型）；
                  // 零章有大纲 = 「查看大纲」+「讨论首章」（卷数走 outline.phases 实数）；零章无大纲 =
                  // 如实引导立结构。按钮不虚称稿件已存在、不直接触发模型生成。
                  // W7a：共享 EmptyState。星芒预算（design-system §10）：零章 = 真空态（保留装饰）；
                  // 有章无链 = 空闲提示（decorated={false}）。动作仍是普通按钮——不触发模型生成。
                  <EmptyState
                    className="writing-empty"
                    data-writing-empty={novelChapters.length > 0 ? 'no-chain' : 'no-chapters'}
                    iconName="dataUsage"
                    decorated={novelChapters.length === 0}
                    title={
                      novelChapters.length > 0
                        ? t('writing.empty.idleTitle')
                        : outlineVolumeCount > 0
                          ? t('writing.empty.plannedTitle', { n: outlineVolumeCount })
                          : t('writing.empty.title')
                    }
                    description={
                      novelChapters.length > 0
                        ? t('writing.empty.idleBody')
                        : outlineVolumeCount > 0
                          ? t('writing.empty.plannedBody')
                          : t('writing.empty.body')
                    }
                    primaryAction={
                      novelChapters.length > 0
                        ? {
                            label: t('writing.empty.openRecent'),
                            onClick: () => {
                              void openWriting();
                            },
                          }
                        : {
                            label: t('writing.empty.viewOutline'),
                            onClick: () => {
                              setActivePage('outline');
                            },
                          }
                    }
                    actions={createFirstChapterButton}
                    secondaryAction={{
                      label: t(
                        novelChapters.length > 0
                          ? 'writing.empty.discussNext'
                          : 'writing.empty.discussFirst',
                      ),
                      onClick: () => {
                        presetDraft(
                          t(
                            novelChapters.length > 0
                              ? 'writing.empty.discussNextDraft'
                              : 'writing.empty.discussFirstDraft',
                          ),
                        );
                        setAgentPanelOpen(true);
                      },
                    }}
                  />
                }
              />
            )}
          </ContentTransition>
          <WritingCocreationFooterSlot
            chapterId={effectiveOpenChapter?.id}
            chapterOrder={openChapterOrder}
          />
        </div>
        <WritingReferenceDrawer
          open={novelChapters.length > 0 && activeRightDrawer === 'reference'}
          onClose={() => setRightDrawer('closed')}
          onSelectTab={setRightDrawer}
          canUseChapterTools={effectiveOpenChapter !== undefined}
          reference={alignedReference}
          chapterId={effectiveOpenChapter?.id}
          chapterTitle={openChapterDisplayTitle || effectiveOpenChapter?.title}
        />
        <AuditRescueDrawer
          open={
            novelChapters.length > 0 &&
            activeRightDrawer === 'rescue' &&
            effectiveOpenChapter !== undefined
          }
          onClose={() => setRightDrawer('closed')}
          onSelectTab={setRightDrawer}
          chapter={effectiveOpenChapter ?? null}
          manuscriptPath={manuscriptPath}
          reference={alignedReference}
          manuscriptAreaRef={manuscriptAreaRef}
        />
        {novelChapters.length > 0 &&
        activeRightDrawer === 'review' &&
        effectiveOpenChapter !== undefined ? (
          <Suspense fallback={null}>
            <LazyChapterReviewDrawerPane
              open
              onClose={() => setRightDrawer('closed')}
              onSelectTab={setRightDrawer}
              chapter={effectiveOpenChapter}
              chapterTitle={openChapterDisplayTitle || effectiveOpenChapter.title}
              manuscriptPath={manuscriptPath}
              reference={alignedReference}
              hasActiveChainRun={observedChainId !== null && observedRunStatus !== undefined}
              onSwitchToRunView={() => setWritingView('run')}
            />
          </Suspense>
        ) : null}
      </div>
      {sourceUpdatesMode !== 'closed' && <SourceUpdatesWorkspace />}
    </div>
  );
}
