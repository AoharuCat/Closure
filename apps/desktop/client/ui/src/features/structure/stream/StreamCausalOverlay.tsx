import { useEffect, useState, type RefObject } from 'react';
import type { SceneEdge } from '@closure/shared-contracts/renderer';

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

/**
 * Lightweight SVG edge overlay rendered inside `.stream-stage`.
 * Measures real rendered `[data-node-id]` primary/convergence cards and skips missing endpoints.
 */
export function StreamCausalOverlay({
  stageRef,
  edges,
  selectedNodeId,
  layoutKey,
}: StreamCausalOverlayProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [paths, setPaths] = useState<ComputedEdge[]>([]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || edges.length === 0) {
      setPaths([]);
      return;
    }

    let rafId = 0;
    const measure = () => {
      const sRect = stage.getBoundingClientRect();
      if (sRect.width <= 0 || sRect.height <= 0) {
        setPaths([]);
        return;
      }
      setSize({ width: sRect.width, height: sRect.height });

      const anchorByNode = new Map<string, { x: number; top: number; bottom: number }>();
      const cards = stage.querySelectorAll<HTMLElement>(
        '[data-stream-card-kind="primary"], [data-stream-card-kind="convergence"]',
      );
      for (const el of cards) {
        const nodeId = el.getAttribute('data-node-id');
        if (!nodeId || anchorByNode.has(nodeId)) continue;
        const r = el.getBoundingClientRect();
        anchorByNode.set(nodeId, {
          x: r.left - sRect.left + r.width / 2,
          top: r.top - sRect.top,
          bottom: r.bottom - sRect.top,
        });
      }

      const next: ComputedEdge[] = [];
      for (const edge of edges) {
        const a = anchorByNode.get(edge.from);
        const b = anchorByNode.get(edge.to);
        if (!a || !b) continue;
        const y1 = a.bottom;
        const y2 = b.top;
        const dy = Math.max(24, Math.abs(y2 - y1) * 0.45);
        const d = `M ${a.x.toFixed(1)} ${y1.toFixed(1)} C ${a.x.toFixed(1)} ${(y1 + dy).toFixed(1)}, ${b.x.toFixed(1)} ${(y2 - dy).toFixed(1)}, ${b.x.toFixed(1)} ${y2.toFixed(1)}`;
        next.push({
          id: edge.id,
          type: edge.type,
          from: edge.from,
          to: edge.to,
          d,
          lit: selectedNodeId === edge.from || selectedNodeId === edge.to,
        });
      }
      setPaths(next);
    };

    const schedule = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measure);
    };

    schedule();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(stage);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [stageRef, edges, selectedNodeId, layoutKey]);

  if (paths.length === 0 || size.width <= 0 || size.height <= 0) return null;

  return (
    <svg className="stream-causal-svg" width={size.width} height={size.height} aria-hidden="true">
      {paths.map((edge) => {
        const stroke =
          edge.type === 'SUSPENSE'
            ? 'var(--plot-reservoir-arousal-stroke)'
            : 'var(--plot-reservoir-compress-stroke)';
        const opacity = selectedNodeId ? (edge.lit ? 0.9 : 0.16) : 0.42;
        return (
          <path
            key={edge.id}
            d={edge.d}
            fill="none"
            stroke={stroke}
            strokeWidth={edge.lit ? 2.2 : 1.4}
            strokeDasharray={edge.type === 'SUSPENSE' ? '4 4' : undefined}
            opacity={opacity}
            data-stream-edge-id={edge.id}
          />
        );
      })}
    </svg>
  );
}
