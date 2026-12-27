import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { SceneEdge } from '@closure/shared-contracts/renderer';
import { useNodeHoverKey } from '../nodeSharedState';

export type CardRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  cx: number;
  cy: number;
};

type ComputedEdge = {
  id: string;
  type: SceneEdge['type'];
  from: string;
  to: string;
  d: string;
  lit: boolean;
};

export type StreamCausalOverlayProps = {
  stageRef: RefObject<HTMLDivElement | null>;
  edges: readonly SceneEdge[];
  selectedNodeId: string | null;
  layoutKey: string;
};

const clamp = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));

/**
 * Rounded orthogonal SVG polyline helper using quadratic corner arcs.
 */
function buildRoundedPath(points: ReadonlyArray<readonly [number, number]>, radius = 7): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`;
  const cleaned: Array<readonly [number, number]> = [points[0]!];
  for (let i = 1; i < points.length; i++) {
    const prev = cleaned[cleaned.length - 1]!;
    const cur = points[i]!;
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) > 0.5) cleaned.push(cur);
  }
  if (cleaned.length < 2) return '';

  let d = `M ${cleaned[0]![0].toFixed(1)} ${cleaned[0]![1].toFixed(1)}`;
  for (let i = 1; i < cleaned.length - 1; i++) {
    const prev = cleaned[i - 1]!;
    const cur = cleaned[i]!;
    const next = cleaned[i + 1]!;
    const v1x = cur[0] - prev[0];
    const v1y = cur[1] - prev[1];
    const v2x = next[0] - cur[0];
    const v2y = next[1] - cur[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const r = Math.min(radius, len1 * 0.45, len2 * 0.45);
    if (r < 0.8) {
      d += ` L ${cur[0].toFixed(1)} ${cur[1].toFixed(1)}`;
      continue;
    }
    const p1x = cur[0] - (v1x / len1) * r;
    const p1y = cur[1] - (v1y / len1) * r;
    const p2x = cur[0] + (v2x / len2) * r;
    const p2y = cur[1] + (v2y / len2) * r;
    d += ` L ${p1x.toFixed(1)} ${p1y.toFixed(1)} Q ${cur[0].toFixed(1)} ${cur[1].toFixed(1)}, ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
  }
  const last = cleaned[cleaned.length - 1]!;
  d += ` L ${last[0].toFixed(1)} ${last[1].toFixed(1)}`;
  return d;
}

/**
 * Computes a bounded gutter/edge-hugging orthogonal path with zero reverse vertical overshoot.
 * - Downward edges leave from source bottom and enter target top via inter-row gap.
 * - Same-row / upward / reverse edges exit horizontally into a safe lane gutter and never
 *   retreat to the left of `minLaneX` (the sticky chapter/rhythm column boundary).
 */
export function routeEdge(
  a: CardRect,
  b: CardRect,
  stageWidth: number,
  stageHeight: number,
  staggerIdx: number,
  minLaneX = 4,
): string {
  const pad = 4;
  const safeMinX = Math.max(pad, minLaneX);
  const maxX = Math.max(safeMinX, stageWidth - pad);
  const maxY = Math.max(pad, stageHeight - pad);
  const offset = ((staggerIdx % 3) - 1) * 6;

  // Case 1: clearly downward (next chapter / lower slot)
  if (b.top >= a.bottom + 10) {
    const startX = clamp(a.cx + offset * 0.6, Math.max(safeMinX, a.left + 14), a.right - 14);
    const endX = clamp(b.cx + offset * 0.6, Math.max(safeMinX, b.left + 14), b.right - 14);
    const startY = a.bottom;
    const endY = b.top - 2;
    if (Math.abs(startX - endX) < 10) {
      return buildRoundedPath([
        [startX, startY],
        [endX, endY],
      ]);
    }
    const gap = endY - startY;
    const midY = clamp(startY + Math.min(26, gap * 0.5) + offset * 0.5, startY + 6, endY - 6);
    return buildRoundedPath([
      [startX, startY],
      [startX, midY],
      [endX, midY],
      [endX, endY],
    ]);
  }

  // Case 2: cross-column same-row or upward edge (side-gutter orthogonal route)
  const targetIsRight = b.left >= a.right - 8;
  const targetIsLeft = a.left >= b.right - 8;
  if (targetIsRight || targetIsLeft) {
    const startX = targetIsRight ? a.right : a.left;
    const endX = targetIsRight ? b.left - 2 : b.right + 2;
    const startY = clamp(a.cy + offset, a.top + 10, a.bottom - 10);
    const endY = clamp(b.cy + offset, b.top + 10, b.bottom - 10);
    const gutterX = clamp((startX + endX) / 2 + offset * 0.5, safeMinX, maxX);
    return buildRoundedPath([
      [startX, startY],
      [gutterX, startY],
      [gutterX, endY],
      [endX, endY],
    ]);
  }

  // Case 3: overlapping X or same-column reverse edge -> prefer outer right gutter,
  // never retreat left of `safeMinX` (sticky chapter/rhythm columns) or cross empty first lane.
  const startY = clamp(a.cy + offset * 0.5, a.top + 10, a.bottom - 10);
  const endY = clamp(b.cy + offset * 0.5, b.top + 10, b.bottom - 10);
  const clampedStartY = clamp(startY, pad, maxY);
  const clampedEndY = clamp(endY, pad, maxY);
  const rightEdge = Math.max(a.right, b.right);
  const preferredRight = rightEdge + 10 + (staggerIdx % 3) * 4;
  const leftEdge = Math.min(a.left, b.left);
  const preferredLeft = leftEdge - 10 - (staggerIdx % 3) * 4;

  if (rightEdge + 4 <= maxX) {
    const gutterX = clamp(preferredRight, rightEdge + 4, maxX);
    return buildRoundedPath([
      [a.right, clampedStartY],
      [gutterX, clampedStartY],
      [gutterX, clampedEndY],
      [b.right + 2, clampedEndY],
    ]);
  }

  // If vertical gap exists inside overlapping X (e.g. convergence band below lane card), route cleanly inside overlap
  const overlapLeft = Math.max(a.left, b.left);
  const overlapRight = Math.min(a.right, b.right);
  if (a.top >= b.bottom + 8 && overlapRight - overlapLeft >= 24) {
    const midX = clamp(
      (overlapLeft + overlapRight) / 2 + offset * 0.5,
      Math.max(safeMinX, overlapLeft + 10),
      overlapRight - 10,
    );
    return buildRoundedPath([
      [midX, a.top],
      [midX, b.bottom + 2],
    ]);
  }

  if (leftEdge - 6 >= safeMinX && Math.abs(a.left - b.left) < 24) {
    const gutterX = clamp(preferredLeft, safeMinX, leftEdge - 4);
    return buildRoundedPath([
      [a.left, clampedStartY],
      [gutterX, clampedStartY],
      [gutterX, clampedEndY],
      [b.left - 2, clampedEndY],
    ]);
  }

  // Final right-side bounded fallback: never enter sticky gutter
  const fallbackRightX = Math.max(safeMinX, maxX);
  return buildRoundedPath([
    [a.right, clampedStartY],
    [fallbackRightX, clampedStartY],
    [fallbackRightX, clampedEndY],
    [b.right + 2, clampedEndY],
  ]);
}

/**
 * Lightweight SVG edge overlay rendered behind `.stream-card` items inside `.stream-stage`.
 * Measures real rendered `[data-node-id]` primary/convergence cards and skips missing endpoints.
 */
export function StreamCausalOverlay({
  stageRef,
  edges,
  selectedNodeId,
  layoutKey,
}: StreamCausalOverlayProps) {
  const hoverKey = useNodeHoverKey();
  const activeNodeId = selectedNodeId ?? hoverKey?.nodeId ?? null;
  const rawMarkerId = useId().replace(/[:]/g, '');
  const causalArrowId = `stream-arrow-causal-${rawMarkerId}`;
  const suspenseArrowId = `stream-arrow-suspense-${rawMarkerId}`;
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [paths, setPaths] = useState<ComputedEdge[]>([]);
  const paintedRef = useRef(false);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || edges.length === 0) {
      setPaths([]);
      return;
    }

    let rafId = 0;
    const measure = () => {
      const sRect = stage.getBoundingClientRect();
      const stageWidth = Math.max(sRect.width, stage.scrollWidth);
      const stageHeight = Math.max(sRect.height, stage.scrollHeight);
      if (stageWidth <= 0 || stageHeight <= 0) {
        setPaths([]);
        return;
      }
      setSize({ width: stageWidth, height: stageHeight });

      let firstLaneLeft = 4;
      const firstLane = stage.querySelector<HTMLElement>('.stream-lane-cell');
      if (firstLane) {
        firstLaneLeft = Math.max(4, firstLane.getBoundingClientRect().left - sRect.left);
      } else {
        const rhythm = stage.querySelector<HTMLElement>('.stream-rhythm-cell');
        const gutter = stage.querySelector<HTMLElement>('.stream-chapter-gutter');
        const stickyRight = Math.max(
          rhythm ? rhythm.getBoundingClientRect().right - sRect.left : 0,
          gutter ? gutter.getBoundingClientRect().right - sRect.left : 0,
        );
        if (stickyRight > 0) firstLaneLeft = stickyRight;
      }
      const minLaneX = firstLaneLeft + 3;

      const anchorByNode = new Map<string, CardRect>();
      const cards = stage.querySelectorAll<HTMLElement>(
        '[data-stream-card-kind="primary"], [data-stream-card-kind="convergence"]',
      );
      for (const el of cards) {
        const nodeId = el.getAttribute('data-node-id');
        if (!nodeId || anchorByNode.has(nodeId)) continue;
        const r = el.getBoundingClientRect();
        const left = r.left - sRect.left;
        const right = r.right - sRect.left;
        const top = r.top - sRect.top;
        const bottom = r.bottom - sRect.top;
        anchorByNode.set(nodeId, {
          left,
          right,
          top,
          bottom,
          cx: left + r.width / 2,
          cy: top + r.height / 2,
        });
      }

      const next: ComputedEdge[] = [];
      let edgeIdx = 0;
      for (const edge of edges) {
        const a = anchorByNode.get(edge.from);
        const b = anchorByNode.get(edge.to);
        if (!a || !b) continue;
        const d = routeEdge(a, b, stageWidth, stageHeight, edgeIdx, minLaneX);
        edgeIdx += 1;
        if (!d) continue;
        next.push({
          id: edge.id,
          type: edge.type,
          from: edge.from,
          to: edge.to,
          d,
          lit: activeNodeId === edge.from || activeNodeId === edge.to,
        });
      }
      setPaths(next);
    };

    const schedule = () => {
      cancelAnimationFrame(rafId);
      if (!paintedRef.current) {
        // Post-paint double-rAF keeps Frame 1 layout measurement off the critical commit path.
        rafId = requestAnimationFrame(() => {
          paintedRef.current = true;
          rafId = requestAnimationFrame(measure);
        });
        return;
      }
      rafId = requestAnimationFrame(measure);
    };

    schedule();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(stage);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [stageRef, edges, activeNodeId, layoutKey]);

  if (paths.length === 0 || size.width <= 0 || size.height <= 0) return null;

  return (
    <svg className="stream-causal-svg" width={size.width} height={size.height} aria-hidden="true">
      <defs>
        <marker
          id={causalArrowId}
          viewBox="0 0 8 8"
          markerWidth="6"
          markerHeight="6"
          refX="6"
          refY="4"
          orient="auto"
          markerUnits="strokeWidth"
        >
          <path d="M 1 1.2 L 6.8 4 L 1 6.8 z" fill="var(--plot-reservoir-compress-stroke)" />
        </marker>
        <marker
          id={suspenseArrowId}
          viewBox="0 0 8 8"
          markerWidth="6"
          markerHeight="6"
          refX="6"
          refY="4"
          orient="auto"
          markerUnits="strokeWidth"
        >
          <path d="M 1 1.2 L 6.8 4 L 1 6.8 z" fill="var(--plot-reservoir-arousal-stroke)" />
        </marker>
      </defs>
      {paths.map((edge) => {
        const isSuspense = edge.type === 'SUSPENSE';
        const stroke = isSuspense
          ? 'var(--plot-reservoir-arousal-stroke)'
          : 'var(--plot-reservoir-compress-stroke)';
        const markerEnd = `url(#${isSuspense ? suspenseArrowId : causalArrowId})`;
        const opacity = activeNodeId ? (edge.lit ? 0.92 : 0.14) : 0.42;
        return (
          <path
            key={edge.id}
            d={edge.d}
            fill="none"
            stroke={stroke}
            strokeWidth={edge.lit ? 2.1 : 1.4}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={isSuspense ? '4 4' : undefined}
            markerEnd={markerEnd}
            opacity={opacity}
            data-stream-edge-id={edge.id}
            data-edge-lit={edge.lit ? 'true' : undefined}
          />
        );
      })}
    </svg>
  );
}
