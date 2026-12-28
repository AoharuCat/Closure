import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { Badge, Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { PanelBody, PanelFooter, PanelHeader, PanelShell } from '../../shared/components/panel';
import type {
  ChapterPositionInfo,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';

/** Existing chapter/manuscript editor and factual chain history. Retired approval records never become actions. */
export type ChapterChainDot = 'running' | 'paused' | 'done';

/** 章行衍生状态（W6 章卡）：undefined = 无查询行（查询在途 / 章不在 project.yaml）→ 无徽标无按钮。 */
export type ChapterDerivationView = { stale: boolean };

const VIRTUALIZE_CHAPTER_THRESHOLD = 40;
const ESTIMATED_CHAPTER_ROW_PX = 34;

type ChapterRowProps = {
  chapterId: string;
  ordinal: string;
  label: string;
  chainDot?: ChapterChainDot;
  derivation?: ChapterDerivationView;
  staleLabel?: string;
  storySyncDraftLabel?: string;
  selected?: boolean;
  onOpen: () => void;
  onOpenStorySyncDraft?: () => void;
  onShowSources?: () => void;
  sourcesLabel?: string;
  style?: React.CSSProperties;
  measureRef?: (el: HTMLLIElement | null) => void;
  virtualIndex?: number;
};

const ChapterRow = memo(function ChapterRow({
  chapterId,
  ordinal,
  label,
  chainDot,
  derivation,
  staleLabel,
  storySyncDraftLabel,
  selected,
  onOpen,
  onOpenStorySyncDraft,
  onShowSources,
  sourcesLabel,
  style,
  measureRef,
  virtualIndex,
}: ChapterRowProps) {
  return (
    <li
      ref={measureRef}
      data-index={virtualIndex}
      style={style}
      className={`writing-chapter${selected ? ' is-selected' : ''}`}
      data-writing-chapter-id={chapterId}
      data-selected={selected ? 'true' : undefined}
      data-chain-dot={chainDot ?? 'none'}
      data-derivation-stale={derivation?.stale === true ? 'true' : 'false'}
    >
      <Button
        appearance="transparent"
        size="small"
        type="button"
        className="writing-chapter-open"
        aria-current={selected ? 'true' : undefined}
        onClick={onOpen}
        title={label}
      >
        <span className="writing-chapter-num">{ordinal}</span>
        <span className="writing-chapter-title">{label}</span>
        {chainDot ? (
          <StatusIndicator
            status={
              chainDot === 'paused' ? 'warning' : chainDot === 'running' ? 'running' : 'success'
            }
            static
            className="writing-chapter-dot"
            aria-hidden="true"
          />
        ) : null}
      </Button>
      {derivation?.stale === true && staleLabel !== undefined ? (
        <Tooltip label={staleLabel}>
          <span className="writing-chapter-stale" aria-label={staleLabel}>
            {staleLabel}
          </span>
        </Tooltip>
      ) : null}
      {onOpenStorySyncDraft && (
        <Button
          className="writing-chapter-meta-action"
          appearance="subtle"
          size="small"
          onClick={onOpenStorySyncDraft}
        >
          {storySyncDraftLabel}
        </Button>
      )}
      {onShowSources && (
        <Button
          className="writing-chapter-meta-action writing-chapter-source-btn"
          appearance="subtle"
          size="small"
          onClick={onShowSources}
        >
          {sourcesLabel}
        </Button>
      )}
    </li>
  );
});

export interface WritingChapterSidebarProps<TDraft = unknown> {
  projectPath: string;
  novelChapters: readonly NovelChapterMeta[];
  chapterPositionMap: ReadonlyMap<string, ChapterPositionInfo>;
  writingChapterId: string | null;
  chapterDerivationByChapter: Readonly<Record<string, { stale?: boolean } | undefined>>;
  staleChapterIdSet?: ReadonlySet<string>;
  chapterStorySyncDrafts: Readonly<Record<string, TDraft | undefined>>;
  observedPaused: boolean;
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
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewportHeight, setViewportHeight] = useState(0);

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
      return (
        <ChapterRow
          key={ch.id}
          chapterId={ch.id}
          ordinal={ordinalLabel}
          label={resolvedLabel}
          chainDot={observedPaused && pausedChapterId === ch.id ? 'paused' : undefined}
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
      observedPaused,
      pausedChapterId,
      staleLabel,
      storySyncDraftLabel,
      onOpenStorySyncDraft,
      projectPath,
      writingChapterId,
      onOpenChapter,
      onShowChapterSources,
      sourcesLabel,
    ],
  );

  const batchLabel = staleCount > 0 ? batchSyncTooltip : (batchSourcesTitle ?? batchSyncTooltip);
  const headerSyncExtra = (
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
