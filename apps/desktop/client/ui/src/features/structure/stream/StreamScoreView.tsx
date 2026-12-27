import { memo, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { SceneGraph, SceneGraphIssue } from '@closure/shared-contracts';
import type { WorldSimDashboardState } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import type { SpatialContinuityIssue } from '../../../shared/api/atlasEcosystem';
import { decodeDragPayload, SCENE_DRAG_MIME } from '../sceneGraphEditModel';
import { lineHueIndex } from '../linePalette';
import { jumpToOutlineFromStructure } from '../outlineJumpBridge';
import { buildScheduledPlacementPatch, PENDING_CHAPTER_SENTINEL } from './sceneGraphGuards';
import { indexIssuesByTarget } from './analysisLensModel';
import type { StreamChapterRow, StreamModel } from './streamModel';
import { StreamChapterRowView } from './StreamChapterRowView';
import { StreamCausalOverlay } from './StreamCausalOverlay';

const INITIAL_ROW_WINDOW = 18;
const ROW_WINDOW_STEP = 24;

export type StreamScoreViewProps = {
  model: StreamModel;
  sceneGraph: SceneGraph;
  selectedNodeId: string | null;
  collapsedUnitIds: readonly string[];
  showEmotion: boolean;
  showValidation: boolean;
  showUndercurrent: boolean;
  graphIssues: readonly SceneGraphIssue[];
  spatialIssues: readonly SpatialContinuityIssue[];
  worldSimDashboard: WorldSimDashboardState | null;
  isSandboxShowcase: boolean;
  linkSourceNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
  onStartLink: (nodeId: string) => void;
  onCompleteLink: (targetNodeId: string) => void;
  onToggleUnit: (unitId: string) => void;
  onOpenPlotlineDrawer: (lineId: string) => void;
  onToggleLineHidden: (lineId: string) => void;
  onQuickCreateScene: (chapterIndex: number, lineId: string) => void;
  onInsertChapterAfter: (chapterIndex: number) => void;
  onDropSceneToLane: (
    nodeId: string,
    chapterIndex: number,
    lineId: string,
    nextPos: number,
  ) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  targetChapterIndex?: number | null;
  targetScrollSeq?: number;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export const StreamScoreView = memo(function StreamScoreView({
  model,
  sceneGraph,
  selectedNodeId,
  collapsedUnitIds,
  showEmotion,
  showValidation,
  showUndercurrent,
  graphIssues,
  spatialIssues,
  worldSimDashboard,
  isSandboxShowcase,
  linkSourceNodeId,
  onSelectNode,
  onStartLink,
  onCompleteLink,
  onToggleUnit,
  onOpenPlotlineDrawer,
  onToggleLineHidden,
  onQuickCreateScene,
  onInsertChapterAfter,
  onDropSceneToLane,
  scrollRef,
  targetChapterIndex = null,
  targetScrollSeq = 0,
  tOr,
}: StreamScoreViewProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const loadSentinelRef = useRef<HTMLDivElement | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [visibleRowLimit, setVisibleRowLimit] = useState(INITIAL_ROW_WINDOW);
  const collapsedSet = useMemo(() => new Set(collapsedUnitIds), [collapsedUnitIds]);
  const issueLookup = useMemo(() => indexIssuesByTarget(graphIssues), [graphIssues]);
  const locationCardIds = useMemo(
    () => new Set(model.locationNameById.keys()),
    [model.locationNameById],
  );
  const spatialByNode = useMemo(() => {
    const map = new Map<string, SceneGraphIssue[]>();
    for (const sp of spatialIssues) {
      const issue: SceneGraphIssue = {
        code: sp.issueCode,
        severity: sp.severity,
        message: sp.message,
        suggestion: sp.suggestion,
        targets: [{ kind: 'node', id: sp.sceneId }],
      };
      const list = map.get(sp.sceneId);
      if (list) list.push(issue);
      else map.set(sp.sceneId, [issue]);
    }
    return map;
  }, [spatialIssues]);

  const showRhythmRail = showEmotion && !model.isSingleLineMode;
  const gridTemplateColumns = useMemo(() => {
    if (model.isSingleLineMode) {
      return '144px minmax(280px, 520px) minmax(240px, 480px)';
    }
    const minLineWidth = model.visibleLines.length <= 3 ? 160 : 184;
    const lineCols = model.visibleLines.map(() => `minmax(${minLineWidth}px, 1fr)`).join(' ');
    return showRhythmRail ? `144px 78px ${lineCols}` : `144px ${lineCols}`;
  }, [model.isSingleLineMode, model.visibleLines, showRhythmRail]);

  const firstLaneCol = model.isSingleLineMode ? 2 : showRhythmRail ? 3 : 2;
  const totalFlatRows = useMemo(
    () =>
      model.volumes.reduce((sum, v) => sum + v.units.reduce((us, u) => us + u.rows.length, 0), 0),
    [model.volumes],
  );
  const targetFlatIndex = useMemo(() => {
    if (targetChapterIndex === null || targetChapterIndex === undefined) return -1;
    let idx = 0;
    for (const vol of model.volumes) {
      for (const unit of vol.units) {
        if (collapsedSet.has(unit.id)) continue;
        for (const row of unit.rows) {
          if (row.chapterIndex === targetChapterIndex) return idx;
          idx += 1;
        }
      }
    }
    return -1;
  }, [model.volumes, collapsedSet, targetChapterIndex]);
  const lastScrolledSeqRef = useRef(0);
  useEffect(() => {
    if (targetFlatIndex >= visibleRowLimit) {
      setVisibleRowLimit((v) => Math.max(v, targetFlatIndex + ROW_WINDOW_STEP));
    }
  }, [targetFlatIndex, visibleRowLimit]);
  useEffect(() => {
    if (!targetScrollSeq || targetScrollSeq === lastScrolledSeqRef.current) return;
    if (targetChapterIndex === null || targetChapterIndex === undefined) return;
    if (targetFlatIndex < 0 || targetFlatIndex >= visibleRowLimit) return;
    lastScrolledSeqRef.current = targetScrollSeq;
    const raf = requestAnimationFrame(() => {
      const el = scrollRef.current?.querySelector(`[data-stream-chapter="${targetChapterIndex}"]`);
      el?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(raf);
  }, [targetScrollSeq, targetChapterIndex, targetFlatIndex, visibleRowLimit, scrollRef]);
  const hasMoreRows = totalFlatRows > visibleRowLimit;

  useEffect(() => {
    if (!hasMoreRows || typeof IntersectionObserver !== 'function') return;
    const sentinel = loadSentinelRef.current;
    if (!sentinel) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleRowLimit((v) => Math.min(totalFlatRows, v + ROW_WINDOW_STEP));
        }
      },
      { root: scrollRef.current, rootMargin: '240px 0px' },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasMoreRows, totalFlatRows, scrollRef, visibleRowLimit]);

  const handleDragOver = (e: DragEvent, key: string) => {
    if (isSandboxShowcase) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dropKey !== key) setDropKey(key);
  };

  const handleDragLeave = (key: string) => {
    if (dropKey === key) setDropKey(null);
  };

  const handleDrop = (e: DragEvent, row: StreamChapterRow, lineId: string, laneCount: number) => {
    e.preventDefault();
    setDropKey(null);
    if (isSandboxShowcase) return;
    const payload = decodeDragPayload(e.dataTransfer.getData(SCENE_DRAG_MIME));
    const nodeId = payload?.nodeId || e.dataTransfer.getData('text/plain');
    if (!nodeId) return;
    onDropSceneToLane(nodeId, row.chapterIndex, lineId, laneCount);
  };

  let renderedRowCount = 0;
  const layoutKey = `${model.visibleLines.length}-${collapsedUnitIds.join(',')}-${visibleRowLimit}-${sceneGraph.edges.length}-${sceneGraph.nodes.length}`;

  return (
    <div className="stream-viewport" ref={scrollRef} data-testid="stream-score-view">
      <div className="stream-score">
        <div className="stream-sticky-header" style={{ gridTemplateColumns }}>
          <div className="stream-gutter-hdr">
            <span className="stream-gutter-hdr__title">
              {tOr('structure.v3.gutterTitle', '章节')}
            </span>
            <span className="stream-gutter-hdr__meta">
              {tOr('structure.v3.gutterMeta', '{c} 章 · {s} 场', {
                c: model.chapterCount,
                s: model.totalMatchedScenes,
              })}
            </span>
          </div>

          {showRhythmRail && (
            <div className="stream-rhythm-hdr">{tOr('structure.v3.rhythmRail', '双极节律')}</div>
          )}

          {model.visibleLines.map((line) => (
            <div
              key={line.id}
              className={`stream-col-hdr lane-hue--c${lineHueIndex(line.id)}`}
              data-stream-col-line={line.id}
              onClick={() => onOpenPlotlineDrawer(line.id)}
            >
              <div className="stream-col-hdr__info">
                <span className="stream-col-hdr__title">{line.name}</span>
                <span className="stream-col-hdr__meta">
                  {line.is_main_thread
                    ? tOr('structure.v3.lineMain', '主线')
                    : tOr('structure.v3.lineSub', '支线')}
                </span>
              </div>
              {model.visibleLines.length > 1 && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="eye" width={12} height={12} />}
                  aria-label={tOr('structure.v3.hideLine', '隐藏剧情线')}
                  title={tOr('structure.v3.hideLine', '隐藏剧情线')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleLineHidden(line.id);
                  }}
                />
              )}
            </div>
          ))}

          {model.isSingleLineMode && (
            <div className="stream-col-hdr">
              <div className="stream-col-hdr__info">
                <span className="stream-col-hdr__title">
                  {tOr('structure.v3.companionRailTitle', '伴随洞察轨')}
                </span>
                <span className="stream-col-hdr__meta">
                  {tOr('structure.v3.companionRailSub', '情绪 · 作者热力 · 信息差 · 伏笔')}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="stream-stage" ref={stageRef}>
          {model.volumes.map((vol) => {
            const volRowCount = vol.units.reduce((s, u) => s + u.rows.length, 0);
            if (renderedRowCount >= visibleRowLimit) return null;
            return (
              <section key={vol.id} data-stream-volume={vol.id}>
                <div className="stream-volume-band">
                  <span className="stream-volume-band__title">{vol.title}</span>
                  <span className="stream-volume-band__meta">
                    {tOr('structure.v3.volumeMeta', '第 {from}–{to} 章 · {count} 章', {
                      from: vol.chapterFrom + 1,
                      to: vol.chapterTo + 1,
                      count: volRowCount,
                    })}
                  </span>
                </div>

                {vol.units.map((unit) => {
                  const isCollapsed = collapsedSet.has(unit.id);
                  if (!isCollapsed && renderedRowCount >= visibleRowLimit) return null;
                  return (
                    <div key={unit.id} data-stream-unit={unit.id}>
                      <div className="stream-unit-band">
                        <div className="stream-unit-band__left">
                          <Button
                            size="small"
                            appearance="subtle"
                            aria-expanded={!isCollapsed}
                            icon={
                              <FluentIcon
                                name={isCollapsed ? 'chevronRight' : 'chevronDown'}
                                width={12}
                                height={12}
                              />
                            }
                            onClick={() => onToggleUnit(unit.id)}
                          >
                            {unit.title}
                          </Button>
                          <span className="stream-gutter-hdr__meta">
                            {tOr('structure.v3.unitRange', '第 {from}–{to} 章', {
                              from: unit.chapterFrom + 1,
                              to: unit.chapterTo + 1,
                            })}
                          </span>
                          {unit.arcTags.map((tag) => (
                            <Badge
                              key={tag}
                              size="small"
                              appearance="outline"
                              color="subtle"
                              className="stream-badge-xs"
                            >
                              {tag}
                            </Badge>
                          ))}
                          {unit.deliberateBreak && (
                            <Badge
                              size="small"
                              appearance="tint"
                              color="informative"
                              className="stream-badge-xs"
                            >
                              {tOr('structure.v3.deliberateBreak', '刻意破格')}
                            </Badge>
                          )}
                        </div>
                        {!unit.id.startsWith('__unit_') && (
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="openInNew" width={12} height={12} />}
                            onClick={() =>
                              jumpToOutlineFromStructure({
                                section: 'storyUnit',
                                phaseId: unit.phaseId,
                                unitId: unit.id,
                              })
                            }
                          >
                            {tOr('structure.v3.jumpOutline', '跳大纲')}
                          </Button>
                        )}
                      </div>

                      {!isCollapsed &&
                        unit.rows.map((row, rowIdx) => {
                          if (renderedRowCount >= visibleRowLimit) return null;
                          renderedRowCount += 1;
                          return (
                            <StreamChapterRowView
                              key={row.chapterIndex}
                              row={row}
                              rowIdx={rowIdx}
                              model={model}
                              gridTemplateColumns={gridTemplateColumns}
                              firstLaneCol={firstLaneCol}
                              showRhythmRail={showRhythmRail}
                              showEmotion={showEmotion}
                              showValidation={showValidation}
                              showUndercurrent={showUndercurrent}
                              selectedNodeId={selectedNodeId}
                              linkSourceNodeId={linkSourceNodeId}
                              dropKey={dropKey}
                              isSandboxShowcase={isSandboxShowcase}
                              issueLookupNode={issueLookup.node}
                              spatialByNode={spatialByNode}
                              locationCardIds={locationCardIds}
                              worldSimDashboard={worldSimDashboard}
                              onSelectNode={onSelectNode}
                              onStartLink={onStartLink}
                              onCompleteLink={onCompleteLink}
                              onQuickCreateScene={onQuickCreateScene}
                              onInsertChapterAfter={onInsertChapterAfter}
                              onDragOverLane={handleDragOver}
                              onDragLeaveLane={handleDragLeave}
                              onDropLane={handleDrop}
                              tOr={tOr}
                            />
                          );
                        })}
                    </div>
                  );
                })}
              </section>
            );
          })}

          <StreamCausalOverlay
            stageRef={stageRef}
            edges={sceneGraph.edges}
            selectedNodeId={selectedNodeId}
            layoutKey={layoutKey}
          />
        </div>

        {hasMoreRows && (
          <div className="stream-pagination-bar" ref={loadSentinelRef}>
            <Button
              size="small"
              appearance="secondary"
              data-action="stream-load-more"
              onClick={() => setVisibleRowLimit((v) => v + ROW_WINDOW_STEP)}
            >
              {tOr('structure.v3.loadMoreChapters', '继续展开（已显示 {shown} / {total} 章）', {
                shown: visibleRowLimit,
                total: totalFlatRows,
              })}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => setVisibleRowLimit(Math.max(totalFlatRows, PENDING_CHAPTER_SENTINEL))}
            >
              {tOr('structure.v3.showAllChapters', '显示全部')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
});

export { buildScheduledPlacementPatch };
