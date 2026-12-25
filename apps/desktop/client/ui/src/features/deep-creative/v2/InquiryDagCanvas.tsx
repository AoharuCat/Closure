import { useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  InquiryEdgeKind,
  InquiryEdgeView,
  InquiryNodeKind,
  InquiryNodeView,
  InquirySisterCardView,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import { Badge, Button, FluentIcon } from '../../../shared/components/fluent';
import {
  formatModelRetryCompactLabel,
  useRetryCountdownSeconds,
  type RetryTranslator,
} from '../../../shared/utils/modelRetryDisplay';
import {
  deriveNodeCardRollup,
  formatInquiryShortErrorBadge,
  humanizeInquiryNodeText,
  type NodeCardRollup,
} from './inquiryStatusFormat';

export interface InquiryDagCanvasProps {
  runId: string;
  nodes: InquiryNodeView[];
  edges: InquiryEdgeView[];
  cards?: readonly InquirySisterCardView[];
  selectedNodeId: string | null;
  onSelectNode: (nodeId: string) => void;
}

const NODE_WIDTH = 216;
const NODE_HEIGHT = 136;
const COL_GAP = 48;
const ROW_GAP = 32;
const PAD_X = 20;
const PAD_Y = 20;

function DagNodeStatusPill({ rollup, t }: { rollup: NodeCardRollup; t: RetryTranslator }) {
  const remaining = useRetryCountdownSeconds(rollup.retryState?.nextRetryAt);
  if (rollup.effectiveStatus === 'error' || rollup.effectiveStatus === 'partial-error') {
    const label = formatInquiryShortErrorBadge(rollup.errorReason, rollup.errorCount, t);
    return (
      <span
        className="di-dag-status-pill di-dag-status-pill--error"
        data-testid="di-dag-node-error-badge"
        title={label}
      >
        {label}
      </span>
    );
  }
  if (rollup.effectiveStatus === 'retrying') {
    const label = rollup.retryState
      ? formatModelRetryCompactLabel(rollup.retryState, remaining, t)
      : t('deepCreative.v2.lampRetrying', { count: Math.max(1, rollup.retryingCount) });
    return (
      <span
        className="di-dag-status-pill di-dag-status-pill--retrying"
        data-testid="di-dag-node-retry-badge"
        title={label}
      >
        {label}
      </span>
    );
  }
  if (rollup.effectiveStatus === 'blocked') {
    const label = t('deepCreative.v2.dag.nodeBlockedBadge');
    return (
      <span
        className="di-dag-status-pill di-dag-status-pill--blocked"
        data-testid="di-dag-node-blocked-badge"
        title={label}
      >
        <FluentIcon name="warning" />
        <span>{label}</span>
        <FluentIcon name="chevronRight" />
      </span>
    );
  }
  return null;
}

function nodeTargetTabKey(kind: InquiryNodeKind): string {
  switch (kind) {
    case 'dispose':
    case 'red_team':
      return 'deepCreative.v2.tabs.contradictions';
    case 'divergence':
    case 'decision':
      return 'deepCreative.v2.tabs.divergence';
    case 'report':
      return 'deepCreative.v2.tabs.report';
    default:
      return 'deepCreative.v2.tabs.sisters';
  }
}

function nodePhaseKey(kind: InquiryNodeKind): string {
  switch (kind) {
    case 'plan':
      return 'deepCreative.v2.dag.phasePlan';
    case 'card_pack':
    case 'fork_branch':
      return 'deepCreative.v2.dag.phaseCards';
    case 'conclusion':
    case 'join_merge':
      return 'deepCreative.v2.dag.phaseConclusion';
    case 'red_team':
      return 'deepCreative.v2.dag.phaseRedTeam';
    case 'dispose':
      return 'deepCreative.v2.dag.phaseDispose';
    case 'divergence':
      return 'deepCreative.v2.dag.phaseDivergence';
    case 'decision':
      return 'deepCreative.v2.dag.phaseDecision';
    case 'report':
      return 'deepCreative.v2.dag.phaseReport';
    default:
      return 'deepCreative.v2.dag.phasePlan';
  }
}

function edgeStrokeVar(kind: InquiryEdgeKind): { stroke: string; dash?: string } {
  switch (kind) {
    case 'fork':
      return { stroke: 'var(--accent-strong)' };
    case 'join':
      return { stroke: 'var(--info)' };
    case 'refutes':
      return { stroke: 'var(--error)', dash: '5 4' };
    case 'supersedes':
      return { stroke: 'var(--warning)', dash: '3 3' };
    case 'depends_on':
    default:
      return { stroke: 'var(--outline)' };
  }
}

export function InquiryDagCanvas({
  runId,
  nodes,
  edges,
  cards,
  selectedNodeId,
  onSelectNode,
}: InquiryDagCanvasProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diControlRun = useDeepInquiryStore((s) => s.diControlRun);
  const { t } = useI18n(resolvedLocale);
  const [viewMode, setViewMode] = useState<'dag' | 'list'>('dag');
  const nodeRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const rollupsByNodeId = useMemo(() => {
    const map = new Map<string, NodeCardRollup>();
    for (const node of nodes) {
      map.set(node.nodeId, deriveNodeCardRollup(node, cards));
    }
    return map;
  }, [nodes, cards]);

  const layout = useMemo(() => {
    const byDepth = new Map<number, InquiryNodeView[]>();
    for (const node of nodes) {
      const col = byDepth.get(node.depth) ?? [];
      col.push(node);
      byDepth.set(node.depth, col);
    }
    const sortedDepths = Array.from(byDepth.keys()).sort((a, b) => a - b);
    const positions = new Map<string, { x: number; y: number; colIdx: number; rowIdx: number }>();
    let maxRows = 1;
    sortedDepths.forEach((depthVal, colIdx) => {
      const colNodes = byDepth.get(depthVal) ?? [];
      if (colNodes.length > maxRows) maxRows = colNodes.length;
      colNodes.forEach((n, rowIdx) => {
        positions.set(n.nodeId, {
          x: PAD_X + colIdx * (NODE_WIDTH + COL_GAP),
          y: PAD_Y + rowIdx * (NODE_HEIGHT + ROW_GAP),
          colIdx,
          rowIdx,
        });
      });
    });
    const width = Math.max(
      480,
      PAD_X * 2 +
        Math.max(1, sortedDepths.length) * NODE_WIDTH +
        Math.max(0, sortedDepths.length - 1) * COL_GAP,
    );
    const height = Math.max(
      220,
      PAD_Y * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP,
    );
    return { positions, width, height, orderedIds: nodes.map((n) => n.nodeId) };
  }, [nodes]);

  const handleKeyDown = (idx: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      const nextId = layout.orderedIds[(idx + 1) % layout.orderedIds.length];
      if (nextId) {
        onSelectNode(nextId);
        nodeRefs.current[nextId]?.focus();
      }
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      const prevId =
        layout.orderedIds[(idx - 1 + layout.orderedIds.length) % layout.orderedIds.length];
      if (prevId) {
        onSelectNode(prevId);
        nodeRefs.current[prevId]?.focus();
      }
    }
  };

  const renderCoverageBadge = (node: InquiryNodeView) => {
    if (!node.coverageStatus && node.coveredByCardIds.length === 0) return null;
    if (node.coverageStatus === 'gap') {
      return (
        <span className="di-coverage-chip di-coverage-chip--gap">
          <FluentIcon name="warning" width={12} height={12} />{' '}
          {t('deepCreative.v2.dag.coverageGap')}
        </span>
      );
    }
    if (node.coverageStatus === 'supplementing') {
      return (
        <span className="di-coverage-chip di-coverage-chip--supplementing">
          {t('deepCreative.v2.dag.coverageSupplementing', { count: node.coveredByCardIds.length })}
        </span>
      );
    }
    if (node.coveredByCardIds.length === 0) return null;
    if (node.coverageStatus !== 'verified' && node.status === 'running') {
      return (
        <span className="di-coverage-chip di-coverage-chip--supplementing">
          {t('deepCreative.v2.dag.coverageSupplementing', { count: node.coveredByCardIds.length })}
        </span>
      );
    }
    return (
      <span className="di-coverage-chip di-coverage-chip--verified">
        <FluentIcon name="check" width={12} height={12} />{' '}
        {t('deepCreative.v2.dag.coverageVerified', { count: node.coveredByCardIds.length })}
      </span>
    );
  };

  if (nodes.length === 0) {
    return <p className="di-empty-hint">{t('deepCreative.v2.dag.emptyNodes')}</p>;
  }

  return (
    <div className="di-dag-section" data-testid="di-inquiry-dag">
      <div className="di-dag-toolbar">
        <div className="di-pill-row" role="group" aria-label={t('deepCreative.v2.tabs.dag')}>
          <button
            type="button"
            className={`di-pill-btn${viewMode === 'dag' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'dag'}
            data-testid="di-dag-mode-graph"
            onClick={() => setViewMode('dag')}
          >
            {t('deepCreative.v2.viewDag')}
          </button>
          <button
            type="button"
            className={`di-pill-btn${viewMode === 'list' ? ' is-active' : ''}`}
            aria-pressed={viewMode === 'list'}
            data-testid="di-dag-mode-list"
            onClick={() => setViewMode('list')}
          >
            {t('deepCreative.v2.viewList')}
          </button>
        </div>

        <div className="di-dag-legend">
          <span className="di-dag-legend__item">{t('deepCreative.v2.dag.edgeDependsOn')}</span>
          <span className="di-dag-legend__item di-dag-legend__item--fork">
            {t('deepCreative.v2.dag.edgeFork')}
          </span>
          <span className="di-dag-legend__item di-dag-legend__item--join">
            {t('deepCreative.v2.dag.edgeJoin')}
          </span>
          <span className="di-dag-legend__item di-dag-legend__item--refutes">
            {t('deepCreative.v2.dag.edgeRefutes')}
          </span>
        </div>
      </div>

      {viewMode === 'dag' ? (
        <div className="di-dag-scroll">
          <div
            className="di-dag-stage"
            style={{ width: `${layout.width}px`, height: `${layout.height}px` }}
          >
            <svg
              className="di-dag-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              {edges.map((edge, idx) => {
                const from = layout.positions.get(edge.fromNodeId);
                const to = layout.positions.get(edge.toNodeId);
                if (!from || !to) return null;
                const sameCol = from.colIdx === to.colIdx;
                let x2: number;
                let y2: number;
                let d: string;
                if (sameCol) {
                  const downward = from.y <= to.y;
                  const xMid = from.x + NODE_WIDTH / 2;
                  const y1 = downward ? from.y + NODE_HEIGHT : from.y;
                  x2 = to.x + NODE_WIDTH / 2;
                  y2 = downward ? to.y : to.y + NODE_HEIGHT;
                  const dy = Math.max(10, Math.abs(y2 - y1) * 0.45);
                  d = downward
                    ? `M ${xMid} ${y1} C ${xMid} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`
                    : `M ${xMid} ${y1} C ${xMid} ${y1 - dy}, ${x2} ${y2 + dy}, ${x2} ${y2}`;
                } else {
                  const x1 = from.x + NODE_WIDTH;
                  const y1 = from.y + NODE_HEIGHT / 2;
                  x2 = to.x;
                  y2 = to.y + NODE_HEIGHT / 2;
                  const dx = Math.max(28, Math.abs(x2 - x1) * 0.52);
                  d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                }
                const style = edgeStrokeVar(edge.edgeKind);
                return (
                  <g
                    key={`${edge.fromNodeId}->${edge.toNodeId}:${idx}`}
                    data-edge-orientation={sameCol ? 'vertical' : 'horizontal'}
                  >
                    <path
                      d={d}
                      fill="none"
                      stroke={style.stroke}
                      strokeWidth={
                        edge.edgeKind === 'fork' || edge.edgeKind === 'refutes' ? 2 : 1.6
                      }
                      strokeDasharray={style.dash}
                      strokeLinecap="round"
                    />
                    <circle cx={x2} cy={y2} r={2.8} fill={style.stroke} />
                  </g>
                );
              })}
            </svg>

            {nodes.map((node, idx) => {
              const pos = layout.positions.get(node.nodeId);
              if (!pos) return null;
              const selected = selectedNodeId === node.nodeId;
              const rollup = rollupsByNodeId.get(node.nodeId) ?? deriveNodeCardRollup(node, cards);
              const { title: displayTitle, question: displayQuestion } = humanizeInquiryNodeText(
                node,
                t,
              );
              const jumpHint = t('deepCreative.v2.dag.nodeClickJumpHint', {
                target: t(nodeTargetTabKey(node.kind)),
              });
              return (
                <div
                  key={node.nodeId}
                  className="di-dag-node-slot"
                  style={{
                    left: `${pos.x}px`,
                    top: `${pos.y}px`,
                    width: `${NODE_WIDTH}px`,
                    minHeight: `${NODE_HEIGHT}px`,
                  }}
                >
                  <button
                    ref={(el) => {
                      nodeRefs.current[node.nodeId] = el;
                    }}
                    type="button"
                    className={`di-dag-node di-dag-node--${rollup.effectiveStatus}${selected ? ' is-selected' : ''}`}
                    aria-pressed={selected}
                    title={jumpHint}
                    data-node-id={node.nodeId}
                    data-node-kind={node.kind}
                    data-node-effective-status={rollup.effectiveStatus}
                    onClick={() => onSelectNode(node.nodeId)}
                    onKeyDown={(e) => handleKeyDown(idx, e)}
                  >
                    <div className="di-dag-node__top">
                      <span className="di-dag-node__phase">{t(nodePhaseKey(node.kind))}</span>
                      <Badge appearance="outline" size="small">
                        {t('deepCreative.v2.dag.nodeDepthBadge', { depth: node.depth })}
                      </Badge>
                    </div>
                    <div className="di-dag-node__title" title={displayTitle}>
                      {displayTitle}
                    </div>
                    <div className="di-dag-node__question" title={displayQuestion}>
                      {displayQuestion}
                    </div>
                    <div className="di-dag-node__foot">
                      <DagNodeStatusPill rollup={rollup} t={t} />
                      {renderCoverageBadge(node)}
                    </div>
                  </button>
                  {node.status === 'error' && (
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="refresh" />}
                      onClick={() =>
                        void diControlRun({ runId, action: 'retry-node', nodeId: node.nodeId })
                      }
                    >
                      {t('deepCreative.v2.controls.retryNode')}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="di-dag-list" role="list">
          {nodes.map((node) => {
            const selected = selectedNodeId === node.nodeId;
            const rollup = rollupsByNodeId.get(node.nodeId) ?? deriveNodeCardRollup(node, cards);
            const { title: displayTitle, question: displayQuestion } = humanizeInquiryNodeText(
              node,
              t,
            );
            const jumpHint = t('deepCreative.v2.dag.nodeClickJumpHint', {
              target: t(nodeTargetTabKey(node.kind)),
            });
            return (
              <div
                key={node.nodeId}
                role="listitem"
                className={`di-dag-list-item di-dag-list-item--${rollup.effectiveStatus}${selected ? ' is-selected' : ''}`}
              >
                <button
                  type="button"
                  className="di-dag-list-item__btn"
                  title={jumpHint}
                  data-node-id={node.nodeId}
                  data-node-kind={node.kind}
                  onClick={() => onSelectNode(node.nodeId)}
                >
                  <span className="di-dag-node__phase">{t(nodePhaseKey(node.kind))}</span>
                  <strong className="di-dag-list-item__title">{displayTitle}</strong>
                  <span className="di-dag-list-item__question">{displayQuestion}</span>
                  <DagNodeStatusPill rollup={rollup} t={t} />
                  {renderCoverageBadge(node)}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
