import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, MessageBar, MessageBarBody } from '../../shared/components/fluent';
import {
  mountCytoscape,
  type CanvasCallbacks,
  type CanvasGraph,
  type CanvasTheme,
  type CanvasViewport,
  type CytoscapeFactory,
  type GraphCanvasHandle,
  type Point,
} from './engine/cytoscapeAdapter';
import { cytoscapeFactory } from './engine/cytoscapeFactory';
import type { GraphTranslator } from './uiTypes';

export interface GraphCanvasProps {
  factory?: CytoscapeFactory;
  graph: CanvasGraph;
  avatars?: ReadonlyMap<string, string>;
  positions: Readonly<Record<string, Point>>;
  viewport?: CanvasViewport;
  /** 当该键变化且画布非空时自动执行 cy.fit(undefined, 56)，避免首屏/双局切换节点被边缘裁切。 */
  autoFitKey?: string;
  themeKey: string;
  callbacks: CanvasCallbacks;
  t: GraphTranslator;
}

const AUTO_FIT_RESIZE_THRESHOLD_PX = 60;

function readCanvasTheme(element: HTMLElement): CanvasTheme {
  const css = getComputedStyle(element);
  const read = (key: string) => css.getPropertyValue(key).trim();
  return {
    text: read('--colorNeutralForeground1'),
    surface: read('--colorNeutralBackground1'),
    cardSurface: read('--surface') || read('--card-bg') || read('--colorNeutralBackground1'),
    line: read('--colorNeutralForeground2'),
    accent: read('--colorBrandForeground1'),
    font: read('--font-ui'),
    tension: read('--world-sim-tension'),
    tensionBg: read('--world-sim-tension-bg'),
    belief: read('--world-sim-belief'),
    beliefBg: read('--world-sim-belief-bg'),
    undercurrent: read('--world-sim-undercurrent'),
    undercurrentBg: read('--world-sim-undercurrent-bg'),
    flipThreshold: read('--world-sim-flip-threshold'),
    flipThresholdBg: read('--world-sim-flip-threshold-bg'),
  };
}

export function GraphCanvas({
  factory = cytoscapeFactory,
  graph,
  avatars,
  positions,
  viewport,
  autoFitKey,
  themeKey,
  callbacks,
  t,
}: GraphCanvasProps) {
  const container = useRef<HTMLDivElement>(null);
  const handle = useRef<GraphCanvasHandle | null>(null);
  const latest = useRef(callbacks);
  const lastFittedKey = useRef<string | null>(null);
  const hadNonZeroBox = useRef(false);
  const lastObservedWidthRef = useRef(0);
  const fitRafRef = useRef<number | null>(null);
  const themeRafRef = useRef<number | null>(null);
  const autoFitKeyRef = useRef(autoFitKey);
  autoFitKeyRef.current = autoFitKey;
  const themeKeyRef = useRef(themeKey);
  themeKeyRef.current = themeKey;
  const mountedThemeKeyRef = useRef<string | null>(null);
  const hasNodesRef = useRef(graph.nodes.length > 0);
  hasNodesRef.current = graph.nodes.length > 0;
  const [failed, setFailed] = useState(false);
  const visualGraph = useMemo(
    () => ({
      ...graph,
      nodes: graph.nodes.map((node) => ({ ...node, avatarUrl: avatars?.get(node.id) })),
    }),
    [graph, avatars],
  );
  useEffect(() => {
    latest.current = callbacks;
  }, [callbacks]);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    setFailed(false);
    lastFittedKey.current = null;
    hadNonZeroBox.current = element.clientWidth > 0 && element.clientHeight > 0;
    lastObservedWidthRef.current = element.clientWidth;
    try {
      handle.current = mountCytoscape(factory, element, readCanvasTheme(element), {
        selectNode: (id) => latest.current.selectNode(id),
        selectEdge: (id) => latest.current.selectEdge(id),
        moveNode: (id, point) => latest.current.moveNode(id, point),
        moveViewport: (value) => latest.current.moveViewport?.(value),
      });
      mountedThemeKeyRef.current = themeKeyRef.current;
    } catch {
      handle.current?.destroy();
      handle.current = null;
      setFailed(true);
    }
    const scheduleAutoFit = () => {
      if (fitRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(fitRafRef.current);
        fitRafRef.current = null;
      }
      if (typeof requestAnimationFrame === 'function') {
        fitRafRef.current = requestAnimationFrame(() => {
          fitRafRef.current = null;
          handle.current?.fit(true);
        });
      } else {
        handle.current?.fit(true);
      }
    };
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            handle.current?.resize();
            const width = element.clientWidth;
            const height = element.clientHeight;
            const hasBox = width > 0 && height > 0;
            if (!hasBox) return;
            const firstReveal = !hadNonZeroBox.current;
            const prevWidth = lastObservedWidthRef.current;
            const significantResize =
              prevWidth > 0 && Math.abs(width - prevWidth) > AUTO_FIT_RESIZE_THRESHOLD_PX;
            hadNonZeroBox.current = true;
            lastObservedWidthRef.current = width;
            if ((firstReveal || significantResize) && autoFitKeyRef.current) {
              scheduleAutoFit();
            }
          })
        : null;
    observer?.observe(element);
    return () => {
      if (fitRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(fitRafRef.current);
        fitRafRef.current = null;
      }
      if (themeRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(themeRafRef.current);
        themeRafRef.current = null;
      }
      mountedThemeKeyRef.current = null;
      observer?.disconnect();
      handle.current?.destroy();
      handle.current = null;
    };
  }, [factory]);
  // 主题切换热更新 cy.style(...) + rAF resize/fit，不再销毁重建 Cytoscape 实例（根治切主题闪烁与画布消失）
  useEffect(() => {
    const element = container.current;
    const current = handle.current;
    if (!element || !current || mountedThemeKeyRef.current === themeKey) return;
    mountedThemeKeyRef.current = themeKey;
    current.updateTheme(readCanvasTheme(element));
    if (themeRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(themeRafRef.current);
      themeRafRef.current = null;
    }
    const applyResizeAndFit = () => {
      const live = handle.current;
      if (!live) return;
      live.resize();
      if (hasNodesRef.current) {
        live.fit(true);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      themeRafRef.current = requestAnimationFrame(() => {
        themeRafRef.current = null;
        applyResizeAndFit();
      });
    } else {
      applyResizeAndFit();
    }
  }, [themeKey, factory]);
  useEffect(() => {
    const shouldAutoFit = Boolean(
      autoFitKey && visualGraph.nodes.length > 0 && lastFittedKey.current !== autoFitKey,
    );
    try {
      handle.current?.update(visualGraph, positions, viewport, shouldAutoFit);
      if (shouldAutoFit && autoFitKey) {
        lastFittedKey.current = autoFitKey;
      }
    } catch {
      handle.current?.destroy();
      handle.current = null;
      setFailed(true);
    }
  }, [visualGraph, positions, viewport, autoFitKey, factory]);
  return (
    <div className="closure-character-graph__visual">
      {failed && (
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>{t('canvasUnavailable')}</MessageBarBody>
        </MessageBar>
      )}
      <div
        className="closure-character-graph__canvas"
        ref={container}
        aria-hidden="true"
        hidden={failed}
      />
      {!failed && (
        <Button
          size="small"
          className="closure-character-graph__fit-btn"
          onClick={() => handle.current?.fit()}
        >
          {t('fit')}
        </Button>
      )}
    </div>
  );
}
