import { memo, type DragEvent, type MouseEvent } from 'react';
import type { SceneGraphIssue } from '@closure/shared-contracts/renderer';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import { encodeDragPayload, SCENE_DRAG_MIME } from '../sceneGraphEditModel';
import { lineHueIndex } from '../linePalette';
import { clearNodeHover, setNodeHover, useNodeHoverLit } from '../nodeSharedState';
import { deriveEmotionTint } from '../authorPulseHelpers';
import { SceneUndercurrentBadgePopover } from './AnalysisLensBadges';
import type { SceneUndercurrentMatch } from './analysisLensModel';
import type { StreamCardPlacement } from './streamModel';
import type { EmotionPoint } from '@closure/shared-contracts';

export type StreamSceneCardProps = {
  placement: StreamCardPlacement;
  selected: boolean;
  isLinkSource: boolean;
  linkModeActive: boolean;
  isSingleLineMode: boolean;
  showEmotion: boolean;
  showValidation: boolean;
  emotionPoint?: EmotionPoint;
  issues: readonly SceneGraphIssue[];
  undercurrents: readonly SceneUndercurrentMatch[];
  locationNames: readonly string[];
  characterNames: readonly string[];
  isSandboxShowcase: boolean;
  onSelect: (nodeId: string) => void;
  onStartLink: (nodeId: string) => void;
  onCompleteLink: (targetNodeId: string) => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export const StreamSceneCard = memo(function StreamSceneCard({
  placement,
  selected,
  isLinkSource,
  linkModeActive,
  isSingleLineMode,
  showEmotion,
  showValidation,
  emotionPoint,
  issues,
  undercurrents,
  locationNames,
  characterNames,
  isSandboxShowcase,
  onSelect,
  onStartLink,
  onCompleteLink,
  tOr,
}: StreamSceneCardProps) {
  const { node, lineId, kind, startChapterIndex, endChapterIndex, isCrossChapter } = placement;
  const hoverLit = useNodeHoverLit(node.id);
  const hueClass = `lane-hue--c${lineHueIndex(lineId)}`;

  const handleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (linkModeActive && !isLinkSource) {
      onCompleteLink(node.id);
      return;
    }
    onSelect(node.id);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (linkModeActive && !isLinkSource) onCompleteLink(node.id);
      else onSelect(node.id);
    }
  };

  const handleDragStart = (e: DragEvent) => {
    if (isSandboxShowcase) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(SCENE_DRAG_MIME, encodeDragPayload({ nodeId: node.id }));
    e.dataTransfer.setData('text/plain', node.id);
  };

  const handleMouseEnter = () => setNodeHover({ nodeId: node.id, lineId });
  const handleMouseLeave = () => clearNodeHover({ nodeId: node.id, lineId });

  if (kind === 'continuation') {
    return (
      <div
        role="button"
        tabIndex={0}
        className={`stream-cont-card ${hueClass}${selected ? ' stream-cont-card--selected' : ''}${hoverLit ? ' stream-cont-card--lit' : ''}`}
        data-node-id={node.id}
        data-line-id={lineId}
        data-stream-card-key={placement.key}
        data-stream-card-kind="continuation"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <span className="stream-card__title">
          {tOr('structure.v3.contFrom', '↑ 承自第 {n} 章 · {title}', {
            n: startChapterIndex + 1,
            title: node.title || node.id,
          })}
        </span>
      </div>
    );
  }

  if (kind === 'echo') {
    return (
      <div
        role="button"
        tabIndex={0}
        className={`stream-echo-strip ${hueClass}${hoverLit || selected ? ' stream-echo-strip--lit' : ''}`}
        data-node-id={node.id}
        data-line-id={lineId}
        data-stream-card-key={placement.key}
        data-stream-card-kind="echo"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <span className="stream-card__title">
          {tOr('structure.v3.echoStrip', '↳ 合流于《{title}》', {
            title: node.title || node.id,
          })}
        </span>
      </div>
    );
  }

  const isConvergence = kind === 'convergence';
  const emotionTint = showEmotion && emotionPoint ? deriveEmotionTint(emotionPoint) : undefined;
  const maxSeverity = issues.some((i) => i.severity === 'error')
    ? 'danger'
    : issues.length > 0
      ? 'warning'
      : null;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable={!isSandboxShowcase}
      className={[
        'stream-card',
        hueClass,
        isConvergence ? 'stream-card--convergence' : '',
        selected ? 'stream-card--selected' : '',
        hoverLit ? 'stream-card--lit' : '',
        isLinkSource ? 'stream-card--link-source' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-node-id={node.id}
      data-line-id={lineId}
      data-stream-card-key={placement.key}
      data-stream-card-kind={kind}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onDragStart={handleDragStart}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {isConvergence && (
        <div className="stream-card__conv-bar" aria-hidden="true">
          {placement.visibleLineIds.map((lid) => (
            <span key={lid} className={`stream-card__conv-seg lane-hue--c${lineHueIndex(lid)}`} />
          ))}
        </div>
      )}

      <div className="stream-card__top">
        {isConvergence && (
          <Badge size="small" appearance="tint" color="brand" className="stream-badge-xs">
            {tOr('structure.v3.convergenceBadge', '◆ {n}线交汇', {
              n: placement.visibleLineIds.length,
            })}
          </Badge>
        )}
        {placement.hiddenLineCount > 0 && (
          <Badge size="small" appearance="outline" color="subtle" className="stream-badge-xs">
            {tOr('structure.v3.hiddenLinesBadge', '+{n} 隐藏线', {
              n: placement.hiddenLineCount,
            })}
          </Badge>
        )}
        {node.storyTimeLabel && (
          <span className="stream-card__meta-item">{node.storyTimeLabel}</span>
        )}
        {showValidation && maxSeverity && (
          <Badge
            size="small"
            appearance="tint"
            color={maxSeverity}
            className="stream-badge-xs"
            title={issues.map((i) => i.message).join('\n')}
          >
            {issues.length}
          </Badge>
        )}
        {undercurrents.length > 0 && (
          <SceneUndercurrentBadgePopover matches={undercurrents} readOnly={isSandboxShowcase} />
        )}
      </div>

      <div className="stream-card__title">{node.title || node.id}</div>

      {(isSingleLineMode || isConvergence) && node.summary && (
        <div className="stream-card__summary">{node.summary}</div>
      )}

      <div className="stream-card__meta">
        {locationNames.slice(0, 2).map((loc) => (
          <span key={loc} className="stream-card__meta-item">
            <FluentIcon name="pin" width={11} height={11} /> {loc}
          </span>
        ))}
        {characterNames.slice(0, isSingleLineMode ? 3 : 2).map((ch) => (
          <Badge
            key={ch}
            size="small"
            appearance="filled"
            color="subtle"
            className="stream-badge-xs"
          >
            {ch}
          </Badge>
        ))}
        {emotionTint && (
          <Badge
            size="small"
            appearance="tint"
            color="informative"
            className="stream-badge-xs"
            title={emotionTint.title}
          >
            {emotionPoint?.sceneMood || emotionTint.polarity}
          </Badge>
        )}
        {!isSandboxShowcase && (
          <Button
            size="small"
            appearance="subtle"
            className="stream-card__link-btn"
            icon={<FluentIcon name="add" width={11} height={11} />}
            aria-label={tOr('structure.v3.linkEdgeStart', '拉因果边')}
            title={tOr('structure.v3.linkEdgeStart', '拉因果边')}
            data-action="stream-start-link"
            onClick={(e: MouseEvent) => {
              e.stopPropagation();
              onStartLink(node.id);
            }}
          />
        )}
      </div>

      {isCrossChapter && (
        <div className="stream-card__tail-strip">
          <span>
            {tOr('structure.v3.contTo', '↓ 延至第 {n} 章', {
              n: endChapterIndex + 1,
            })}
          </span>
        </div>
      )}
    </div>
  );
});
