import { memo, useState, type DragEvent } from 'react';
import type { SceneGraphIssue, WorldSimDashboardState } from '@closure/shared-contracts/renderer';
import { resolveSceneLocationIds } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { jumpToOutlineFromStructure } from '../outlineJumpBridge';
import { matchSceneUndercurrents, type SceneUndercurrentMatch } from './analysisLensModel';
import type { StreamCardPlacement, StreamChapterRow, StreamModel } from './streamModel';
import { StreamSceneCard } from './StreamSceneCard';

export type StreamChapterRowViewProps = {
  row: StreamChapterRow;
  rowIdx: number;
  model: StreamModel;
  gridTemplateColumns: string;
  firstLaneCol: number;
  showRhythmRail: boolean;
  showEmotion: boolean;
  showValidation: boolean;
  showUndercurrent: boolean;
  selectedNodeId: string | null;
  linkSourceNodeId: string | null;
  dropKey: string | null;
  isSandboxShowcase: boolean;
  issueLookupNode: ReadonlyMap<string, SceneGraphIssue[]>;
  spatialByNode: ReadonlyMap<string, SceneGraphIssue[]>;
  locationCardIds: ReadonlySet<string>;
  worldSimDashboard: WorldSimDashboardState | null;
  onSelectNode: (nodeId: string) => void;
  onStartLink: (nodeId: string) => void;
  onCompleteLink: (targetNodeId: string) => void;
  onQuickCreateScene: (chapterIndex: number, lineId: string) => void;
  onInsertChapterAfter: (chapterIndex: number) => void;
  onDragOverLane: (e: DragEvent, key: string) => void;
  onDragLeaveLane: (key: string) => void;
  onDropLane: (e: DragEvent, row: StreamChapterRow, lineId: string, laneCount: number) => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export const StreamChapterRowView = memo(function StreamChapterRowView({
  row,
  rowIdx,
  model,
  gridTemplateColumns,
  firstLaneCol,
  showRhythmRail,
  showEmotion,
  showValidation,
  showUndercurrent,
  selectedNodeId,
  linkSourceNodeId,
  dropKey,
  isSandboxShowcase,
  issueLookupNode,
  spatialByNode,
  locationCardIds,
  worldSimDashboard,
  onSelectNode,
  onStartLink,
  onCompleteLink,
  onQuickCreateScene,
  onInsertChapterAfter,
  onDragOverLane,
  onDragLeaveLane,
  onDropLane,
  tOr,
}: StreamChapterRowViewProps) {
  const [activeEmptyLineId, setActiveEmptyLineId] = useState<string | null>(null);
  const insight = row.insight;
  const pulseLabel = (pulse?: string) => {
    if (pulse === 'obsessed') return tOr('structure.v3.pulseObsessed', '倾注执念');
    if (pulse === 'fond') return tOr('structure.v3.pulseFond', '顺手偏爱');
    if (pulse === 'skip') return tOr('structure.v3.pulseSkip', '略过过门');
    return tOr('structure.v3.pulseCraft', '主干');
  };
  const negWidth =
    insight.valence !== null && insight.valence < 0
      ? Math.round(Math.abs(insight.valence) * 50)
      : 0;
  const posWidth =
    insight.valence !== null && insight.valence > 0 ? Math.round(insight.valence * 50) : 0;

  const renderCard = (placement: StreamCardPlacement) => {
    const node = placement.node;
    const issues = [...(issueLookupNode.get(node.id) ?? []), ...(spatialByNode.get(node.id) ?? [])];
    const locIds = resolveSceneLocationIds(node, { locationCardIds });
    const locationNames = locIds.map((id) => model.locationNameById.get(id) ?? id);
    const characterNames = (node.assetRefs ?? [])
      .filter((id) => model.characterNameById.has(id))
      .map((id) => model.characterNameById.get(id)!);
    const undercurrents: SceneUndercurrentMatch[] = showUndercurrent
      ? matchSceneUndercurrents(worldSimDashboard, {
          episodeId: node.episodeId,
          chapterOrdinal: placement.chapterIndex + 1,
          locationId: locIds[0],
          actorIds: node.assetRefs,
        })
      : [];

    return (
      <StreamSceneCard
        key={placement.key}
        placement={placement}
        selected={selectedNodeId === node.id}
        isLinkSource={linkSourceNodeId === node.id}
        linkModeActive={linkSourceNodeId !== null}
        isSingleLineMode={model.isSingleLineMode}
        showEmotion={showEmotion}
        showValidation={showValidation}
        emotionPoint={model.emotionByNode.get(node.id)}
        issues={issues}
        undercurrents={undercurrents}
        locationNames={locationNames}
        characterNames={characterNames}
        isSandboxShowcase={isSandboxShowcase}
        onSelect={onSelectNode}
        onStartLink={onStartLink}
        onCompleteLink={onCompleteLink}
        tOr={tOr}
      />
    );
  };

  return (
    <div
      className={[
        'stream-chapter-row',
        rowIdx % 2 === 1 ? 'stream-chapter-row--alt' : '',
        row.isWritten ? 'stream-chapter-row--written' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ gridTemplateColumns }}
      data-stream-chapter={row.chapterIndex}
    >
      <div className="stream-chapter-gutter">
        <div className="stream-ch-head">
          <span className="stream-ch-num">
            {tOr('structure.v3.chapterNum', '第 {n} 章', { n: row.chapterIndex + 1 })}
          </span>
          <Badge
            size="small"
            appearance="tint"
            color={row.isWritten ? 'success' : 'subtle'}
            className="stream-badge-xs"
          >
            {row.isWritten
              ? tOr('structure.v3.statusDrafted', '已写')
              : tOr('structure.v3.statusPlanning', '规划')}
          </Badge>
        </div>
        <div className="stream-ch-title">{row.title}</div>
        <div className="stream-ch-meta">
          {row.hiddenLineCount > 0 && (
            <Badge
              size="small"
              appearance="outline"
              color="subtle"
              className="stream-badge-xs"
              title={row.hiddenLineNames.join(' · ')}
            >
              {tOr('structure.v3.hiddenLinesBadge', '+{n} 隐藏线', { n: row.hiddenLineCount })}
            </Badge>
          )}
          {row.foreshadowLabels.slice(0, 2).map((lbl) => (
            <Badge
              key={lbl}
              size="small"
              appearance="tint"
              color="brand"
              className="stream-badge-xs"
              title={lbl}
            >
              {lbl}
            </Badge>
          ))}
        </div>
        {!isSandboxShowcase && (
          <div className="stream-ch-actions">
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="add" width={11} height={11} />}
              title={tOr('structure.v3.insertChapterAfter', '在此后插章')}
              aria-label={tOr('structure.v3.insertChapterAfter', '在此后插章')}
              onClick={() => onInsertChapterAfter(row.chapterIndex)}
            />
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="openInNew" width={11} height={11} />}
              title={tOr('structure.v3.jumpOutline', '跳大纲')}
              aria-label={tOr('structure.v3.jumpOutline', '跳大纲')}
              onClick={() =>
                jumpToOutlineFromStructure({
                  section: 'episode',
                  phaseId: row.episode?.phase_ref,
                  episodeId: row.episode?.id,
                  episodeIndex: row.chapterIndex,
                })
              }
            />
          </div>
        )}
      </div>

      {showRhythmRail && (
        <div className="stream-rhythm-cell">
          <div className="stream-bipolar-track" title={insight.emotionTint?.title ?? ''}>
            <span className="stream-bipolar-zero" />
            {negWidth > 0 && (
              <span className="stream-bipolar-neg" style={{ width: `${negWidth}%` }} />
            )}
            {posWidth > 0 && (
              <span className="stream-bipolar-pos" style={{ width: `${posWidth}%` }} />
            )}
          </div>
          {insight.authorPulse && (
            <Badge size="small" appearance="tint" color="brand" className="stream-badge-xs">
              {pulseLabel(insight.authorPulse.pulse)}
            </Badge>
          )}
        </div>
      )}

      {model.visibleLines.map((line, laneIdx) => {
        const items = row.laneItems.get(laneIdx) ?? [];
        const cellKey = `${row.chapterIndex}:${line.id}`;
        const isDrop = dropKey === cellKey;
        return (
          <div
            key={cellKey}
            className={`stream-lane-cell${isDrop ? ' stream-lane-cell--drop' : ''}`}
            style={{ gridColumn: firstLaneCol + laneIdx, gridRow: 1 }}
            data-stream-lane={`${row.chapterIndex}:${line.id}`}
            tabIndex={!isSandboxShowcase && items.length === 0 ? 0 : undefined}
            aria-label={
              !isSandboxShowcase && items.length === 0
                ? `${tOr('structure.v3.chapterNum', '第 {n} 章', { n: row.chapterIndex + 1 })} · ${line.name} · ${tOr('structure.v3.addSceneSlot', '加场')}`
                : undefined
            }
            onDragOver={(e) => onDragOverLane(e, cellKey)}
            onDragLeave={() => onDragLeaveLane(cellKey)}
            onDrop={(e) => onDropLane(e, row, line.id, items.length)}
            onMouseEnter={
              !isSandboxShowcase && items.length === 0
                ? () => setActiveEmptyLineId(line.id)
                : undefined
            }
            onMouseLeave={
              !isSandboxShowcase && items.length === 0
                ? () => setActiveEmptyLineId((cur) => (cur === line.id ? null : cur))
                : undefined
            }
            onFocus={
              !isSandboxShowcase && items.length === 0
                ? () => setActiveEmptyLineId(line.id)
                : undefined
            }
            onBlur={
              !isSandboxShowcase && items.length === 0
                ? (e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setActiveEmptyLineId((cur) => (cur === line.id ? null : cur));
                    }
                  }
                : undefined
            }
          >
            {items.map(renderCard)}
            {!isSandboxShowcase && items.length === 0 && activeEmptyLineId === line.id && (
              <Button
                size="small"
                appearance="subtle"
                className="stream-lane-empty-add"
                icon={<FluentIcon name="add" width={12} height={12} />}
                onClick={() => onQuickCreateScene(row.chapterIndex, line.id)}
              >
                {tOr('structure.v3.addSceneSlot', '加场')}
              </Button>
            )}
          </div>
        );
      })}

      {row.convergenceItems.map((conv) => (
        <div
          key={conv.key}
          className="stream-conv-band"
          style={{
            gridColumn: `${firstLaneCol + conv.colIndex} / span ${conv.colSpan}`,
            gridRow: 2,
          }}
        >
          {renderCard(conv)}
        </div>
      ))}

      {model.isSingleLineMode && (
        <div
          className="stream-companion-cell"
          style={{ gridColumn: 3, gridRow: '1 / span 2' }}
          data-stream-companion={row.chapterIndex}
        >
          <div className="stream-companion-row">
            <span>{tOr('structure.v3.emotionLabel', '情绪')}</span>
            <div className="stream-bipolar-track" style={{ flex: 1 }}>
              <span className="stream-bipolar-zero" />
              {negWidth > 0 && (
                <span className="stream-bipolar-neg" style={{ width: `${negWidth}%` }} />
              )}
              {posWidth > 0 && (
                <span className="stream-bipolar-pos" style={{ width: `${posWidth}%` }} />
              )}
            </div>
          </div>
          <div className="stream-companion-row">
            <span>{tOr('structure.v3.pulseLabel', '作者热力')}</span>
            <Badge
              size="small"
              appearance="tint"
              color={insight.authorPulse ? 'brand' : 'subtle'}
              className="stream-badge-xs"
            >
              {pulseLabel(insight.authorPulse?.pulse)}
            </Badge>
          </div>
          <div className="stream-companion-row">
            <span>{tOr('structure.v3.infoGapLabel', '信息差')}</span>
            <span>{insight.infoGapLabel ?? tOr('structure.v3.none', '无')}</span>
          </div>
          <div className="stream-companion-row">
            <span>{tOr('structure.v3.promiseLabel', '伏笔')}</span>
            <span>
              {insight.promiseCount > 0
                ? insight.promiseLabels.slice(0, 2).join(' · ')
                : tOr('structure.v3.none', '无')}
            </span>
          </div>
        </div>
      )}
    </div>
  );
});
