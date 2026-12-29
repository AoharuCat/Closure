import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { PanelBody, PanelFooter, PanelHeader, PanelShell } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import { getSessionProject } from '../../shared/store/agentEvents';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { isBatchWritingBlocked } from './batchWritingGuard';
import { openWritingRunView } from './writingRunNavigation';
import type {
  ChapterPositionInfo,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import {
  WritingChapterRow,
  type ChapterChainDot,
  type ChapterDerivationView,
} from './WritingChapterRow';

export type { ChapterChainDot, ChapterDerivationView };

const VIRTUALIZE_CHAPTER_THRESHOLD = 40;
const ESTIMATED_CHAPTER_ROW_PX = 34;

export interface WritingChapterSidebarProps<TDraft = unknown> {
  projectPath: string;
  novelChapters: readonly NovelChapterMeta[];
  chapterPositionMap: ReadonlyMap<string, ChapterPositionInfo>;
  writingChapterId: string | null;
  chapterDerivationByChapter: Readonly<Record<string, { stale?: boolean } | undefined>>;
  staleChapterIdSet?: ReadonlySet<string>;
  chapterStorySyncDrafts: Readonly<Record<string, TDraft | undefined>>;
  observedPaused: boolean;
  observedChainId?: string | null;
  observedRunStatus?: string;
  activeChainChapterId?: string;
  chainRunning?: boolean;
  pausedChapterId?: string;
  chaptersTitle: string;
  chaptersHint: string;
  staleLabel: string;
  storySyncDraftLabel: string;
  sourcesLabel: string;
  batchSyncTooltip: string;
  batchSourcesTitle?: string;
  resolvedTitlesById?: Readonly<Record<string, string>>;
  formatUnnamedChapter: (id: string) => string;
  onOpenChapter: (chapter: NovelChapterMeta) => void;
  onOpenStorySyncDraft: (projectPath: string, draft: TDraft) => void;
  onShowChapterSources: (chapterId: string) => void;
  onShowBatchSources: () => void;
}

function WritingChapterSidebarInner<TDraft = unknown>({
  projectPath,
  novelChapters,
  chapterPositionMap,
  writingChapterId,
  chapterDerivationByChapter,
  staleChapterIdSet,
  chapterStorySyncDrafts,
  observedPaused,
  observedChainId,
  observedRunStatus,
  activeChainChapterId,
  chainRunning,
  pausedChapterId,
  chaptersTitle,
  chaptersHint,
  staleLabel,
  storySyncDraftLabel,
  sourcesLabel,
  batchSyncTooltip,
  batchSourcesTitle,
  resolvedTitlesById,
  formatUnnamedChapter,
  onOpenChapter,
  onOpenStorySyncDraft,
  onShowChapterSources,
  onShowBatchSources,
}: WritingChapterSidebarProps<TDraft>) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const isSandboxShowcase = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const batchWritingBlocked = useAppStore((s) => isBatchWritingBlocked(s));
  const setBatchWritingDialogOpen = useAppStore((s) => s.setBatchWritingDialogOpen);
  const storeChainRunning = useAppStore((s) => {
    if (!projectPath) return false;
    const anchorSid = s.chainRunAnchorByProject?.[normalizeProjectPathForCompare(projectPath)];
    if (anchorSid && s.chainRunBySession?.[anchorSid]?.status === 'running') return true;
    for (const [sid, run] of Object.entries(s.chainRunBySession ?? {})) {
      if (run?.status === 'running' && sameProjectPath(getSessionProject(sid), projectPath)) {
        return true;
      }
    }
    return false;
  });
  const isChainRunning = Boolean(chainRunning || storeChainRunning);
  const { t } = useI18n(resolvedLocale);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewportHeight, setViewportHeight] = useState(0);

  const mainlineChapters = useMemo(
    () =>
      novelChapters.filter(
        (ch) => ch.chapterKind !== 'interlude_bonus' && ch.chapterKind !== 'side_story',
      ),
    [novelChapters],
  );

  const latestChapterId = useMemo(() => {
    const pool = mainlineChapters.length > 0 ? mainlineChapters : novelChapters;
    if (pool.length === 0) return null;
    let best = pool[0];
    for (let i = 1; i < pool.length; i++) {
      const ch = pool[i];
      if ((ch.sortOrder ?? -Infinity) >= (best.sortOrder ?? -Infinity)) {
        best = ch;
      }
    }
    return best?.id ?? null;
  }, [mainlineChapters, novelChapters]);

  const moreActionsLabel = t('panel.moreActions');
  const safeDeleteLabel = t('overviewSetup.safeDelete_ctxSafeDeleteChapter');
  const rollbackLatestLabel = t('overviewSetup.safeDelete_ctxRollbackLatestChapter');
  const openTrashLabel = t('overviewSetup.safeDelete_ctxOpenTrashDrawer');
  const chainBusyHint = t('agent.chainRunBusy');

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isChapterStale = useCallback(
    (chapterId: string) =>
      chapterDerivationByChapter[chapterId]?.stale === true ||
      staleChapterIdSet?.has(chapterId) === true,
    [chapterDerivationByChapter, staleChapterIdSet],
  );

  const staleCount = useMemo(
    () => novelChapters.filter((ch) => isChapterStale(ch.id)).length,
    [novelChapters, isChapterStale],
  );

  const shouldVirtualize =
    novelChapters.length > VIRTUALIZE_CHAPTER_THRESHOLD && viewportHeight > 0;

  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? novelChapters.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_CHAPTER_ROW_PX,
    overscan: 8,
    enabled: shouldVirtualize,
  });

  useEffect(() => {
    if (!shouldVirtualize || !writingChapterId) return;
    const idx = novelChapters.findIndex((ch) => ch.id === writingChapterId);
    if (idx >= 0) {
      virtualizer.scrollToIndex(idx, { align: 'auto' });
    }
  }, [shouldVirtualize, writingChapterId, novelChapters, virtualizer]);

  const renderChapter = useCallback(
    (
      ch: NovelChapterMeta,
      virtualProps?: {
        style: React.CSSProperties;
        measureRef: (el: HTMLLIElement | null) => void;
        virtualIndex: number;
      },
    ) => {
      const derivationEntry = chapterDerivationByChapter[ch.id];
      const stale = isChapterStale(ch.id);
      const extCh = ch as ExtendedNovelChapterMeta;
      const posInfo = chapterPositionMap.get(ch.id);
      const ordinalLabel =
        Number.isFinite(ch.sortOrder) || Boolean(extCh.displayNumber)
          ? (posInfo?.displayNumber ?? String(ch.sortOrder + 1))
          : '?';
      const draftId = chapterStorySyncDrafts[ch.id];
      const resolvedLabel =
        resolvedTitlesById?.[ch.id] ?? (ch.title || formatUnnamedChapter(ch.id));
      const isLatest = latestChapterId !== null && ch.id === latestChapterId;
      const isMainline = ch.chapterKind !== 'interlude_bonus' && ch.chapterKind !== 'side_story';
      const mainlinePoolCount =
        mainlineChapters.length > 0 ? mainlineChapters.length : novelChapters.length;
      const chainDot: ChapterChainDot | undefined =
        observedPaused && pausedChapterId === ch.id
          ? 'paused'
          : activeChainChapterId === ch.id && observedRunStatus === 'running'
            ? 'running'
            : activeChainChapterId === ch.id && observedRunStatus === 'error'
              ? 'error'
              : undefined;
      return (
        <WritingChapterRow
          key={ch.id}
          projectPath={projectPath}
          chapterId={ch.id}
          ordinal={ordinalLabel}
          label={resolvedLabel}
          isLatest={isLatest}
          isIntermediateChapter={isMainline ? !isLatest && mainlinePoolCount > 1 : false}
          isSandboxShowcase={isSandboxShowcase}
          chainRunning={isChainRunning}
          resolvedLocale={resolvedLocale}
          chainBusyHint={chainBusyHint}
          chainDot={chainDot}
          chainDotTitle={chainDot ? t('writing.run.openRunViewTooltip') : undefined}
          onClickChainDot={
            chainDot && observedChainId ? () => openWritingRunView(observedChainId) : undefined
          }
          derivation={derivationEntry !== undefined || stale ? { stale } : undefined}
          staleLabel={staleLabel}
          storySyncDraftLabel={storySyncDraftLabel}
          onOpenStorySyncDraft={
            draftId ? () => onOpenStorySyncDraft(projectPath, draftId) : undefined
          }
          selected={writingChapterId === ch.id}
          onOpen={() => onOpenChapter(ch)}
          onShowSources={() => onShowChapterSources(ch.id)}
          sourcesLabel={sourcesLabel}
          moreActionsLabel={moreActionsLabel}
          safeDeleteLabel={safeDeleteLabel}
          rollbackLatestLabel={rollbackLatestLabel}
          openTrashLabel={openTrashLabel}
          style={virtualProps?.style}
          measureRef={virtualProps?.measureRef}
          virtualIndex={virtualProps?.virtualIndex}
        />
      );
    },
    [
      chapterDerivationByChapter,
      isChapterStale,
      chapterPositionMap,
      chapterStorySyncDrafts,
      resolvedTitlesById,
      formatUnnamedChapter,
      latestChapterId,
      mainlineChapters.length,
      novelChapters.length,
      isSandboxShowcase,
      isChainRunning,
      resolvedLocale,
      chainBusyHint,
      observedPaused,
      observedChainId,
      observedRunStatus,
      activeChainChapterId,
      pausedChapterId,
      staleLabel,
      storySyncDraftLabel,
      onOpenStorySyncDraft,
      projectPath,
      writingChapterId,
      onOpenChapter,
      onShowChapterSources,
      sourcesLabel,
      moreActionsLabel,
      safeDeleteLabel,
      rollbackLatestLabel,
      openTrashLabel,
      t,
    ],
  );

  const batchLabel = staleCount > 0 ? batchSyncTooltip : (batchSourcesTitle ?? batchSyncTooltip);
  const canBatchWrite = !batchWritingBlocked;
  const batchWriteLabel = t('writing.batchLaunch.triggerLabel');
  const headerSyncExtra = (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
      {canBatchWrite ? (
        <Tooltip label={batchWriteLabel}>
          <Button
            className="writing-chapters-sync-btn"
            appearance="subtle"
            size="small"
            data-testid="writing-chapters-batch-write"
            aria-label={batchWriteLabel}
            onClick={() => setBatchWritingDialogOpen(true)}
          >
            <FluentIcon name="sparkle" width={12} height={12} />
          </Button>
        </Tooltip>
      ) : null}
      <Tooltip label={batchLabel}>
        <Button
          className="writing-chapters-sync-btn"
          appearance="subtle"
          size="small"
          data-testid="writing-chapters-batch-sync"
          aria-label={batchLabel}
          onClick={onShowBatchSources}
        >
          <FluentIcon name={staleCount > 0 ? 'refresh' : 'library'} width={12} height={12} />
          {staleCount > 0 ? (
            <Badge
              size="small"
              appearance="tint"
              color="warning"
              shape="rounded"
              className="writing-chapters-sync-count"
            >
              {staleCount}
            </Badge>
          ) : null}
        </Button>
      </Tooltip>
    </div>
  );

  return (
    <PanelShell as="aside" surface="layer" className="writing-chapters">
      <PanelHeader
        titleAs="div"
        title={chaptersTitle}
        count={novelChapters.length}
        extra={headerSyncExtra}
      />
      <PanelBody ref={scrollRef} className="writing-chapters-body">
        {shouldVirtualize ? (
          <ul
            className="writing-chapters-list writing-chapters-list--virtual"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
            data-virtualized="true"
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const ch = novelChapters[vItem.index];
              if (!ch) return null;
              return renderChapter(ch, {
                virtualIndex: vItem.index,
                measureRef: (el) => {
                  if (el) virtualizer.measureElement(el);
                },
                style: {
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${vItem.start}px)`,
                },
              });
            })}
          </ul>
        ) : (
          <ul className="writing-chapters-list">{novelChapters.map((ch) => renderChapter(ch))}</ul>
        )}
      </PanelBody>
      <PanelFooter className="writing-chapters-foot">
        <p className="writing-chapters-hint" title={chaptersHint}>
          {chaptersHint}
        </p>
      </PanelFooter>
    </PanelShell>
  );
}

export const WritingChapterSidebar = memo(
  WritingChapterSidebarInner,
) as typeof WritingChapterSidebarInner;
