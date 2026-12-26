import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import {
  GRAPH_MAX_ZOOM,
  GRAPH_MIN_ZOOM,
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
import { tOr, type GraphTranslator } from './uiTypes';

export interface GraphCanvasProps {
  factory?: CytoscapeFactory;
  graph: CanvasGraph;
  avatars?: ReadonlyMap<string, string>;
  positions: Readonly<Record<string, Point>>;
  viewport?: CanvasViewport;
  autoFitKey?: string;
  highlightNodeId?: string | null;
  showIsolated?: boolean;
  isolatedCount?: number;
  onToggleIsolated?: () => void;
  dualLegend?: boolean;
  themeKey: string;
  callbacks: CanvasCallbacks;
  t: GraphTranslator;
}

const AUTO_FIT_RESIZE_THRESHOLD_PX = 60;

/**
 * Cytoscape 3.35 color properties (such as `text-background-color`) reject alpha-bearing
 * `rgba(...)` / 8-digit hex and `color-mix(...)` and silently fall back to `#000000`.
 */
export function normalizeOpaqueCytoscapeColor(raw: string): string {
  const value = raw.trim();
  if (!value || /^transparent$/i.test(value) || /^color-mix\s*\(/i.test(value)) {
    return '';
  }
  const hex8 = /^#([0-9a-f]{6})[0-9a-f]{2}$/i.exec(value);
  if (hex8) return `#${hex8[1]}`;
  const hex4 = /^#([0-9a-f]{3})[0-9a-f]$/i.exec(value);
  if (hex4) return `#${hex4[1]}`;
  const rgbComma =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*[^)]+)?\s*\)$/i.exec(
      value,
    );
  if (rgbComma) {
    return `rgb(${Math.round(Number(rgbComma[1]))}, ${Math.round(Number(rgbComma[2]))}, ${Math.round(Number(rgbComma[3]))})`;
  }
  const rgbSpace =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s*\/\s*[^)]+)?\s*\)$/i.exec(
      value,
    );
  if (rgbSpace) {
    return `rgb(${Math.round(Number(rgbSpace[1]))}, ${Math.round(Number(rgbSpace[2]))}, ${Math.round(Number(rgbSpace[3]))})`;
  }
  const hslComma =
    /^hsla?\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([^,)]+?)(?:\s*,\s*[^)]+)?\s*\)$/i.exec(value);
  if (hslComma) {
    return `hsl(${hslComma[1]}, ${hslComma[2]}, ${hslComma[3]})`;
  }
  return value;
}

export function readCanvasTheme(element: HTMLElement): CanvasTheme {
  const css = getComputedStyle(element);
  const read = (key: string) => css.getPropertyValue(key).trim();
  const readOpaque = (...keys: string[]) => {
    for (const key of keys) {
      const normalized = normalizeOpaqueCytoscapeColor(read(key));
      if (normalized) return normalized;
    }
    return '';
  };
  return {
    text: readOpaque('--colorNeutralForeground1') || read('--colorNeutralForeground1'),
    mutedText:
      readOpaque('--on-surface-variant', '--colorNeutralForeground2') ||
      read('--colorNeutralForeground2'),
    surface: readOpaque(
      '--colorNeutralBackground1',
      '--card-bg',
      '--surface',
      '--acrylic-fallback',
    ),
    cardSurface: readOpaque(
      '--card-bg',
      '--colorNeutralBackground1',
      '--surface',
      '--acrylic-fallback',
    ),
    line: readOpaque('--colorNeutralForeground2') || read('--colorNeutralForeground2'),
    borderSubtle:
      readOpaque('--colorNeutralStroke2', '--border-subtle') || read('--colorNeutralStroke2'),
    borderStrong:
      readOpaque('--colorNeutralStroke1', '--border-default') || read('--colorNeutralStroke1'),
    accent: readOpaque('--colorBrandForeground1', '--accent') || read('--colorBrandForeground1'),
    accent2: readOpaque('--accent-2') || undefined,
    font: read('--font-ui'),
    tension: readOpaque('--world-sim-tension') || read('--world-sim-tension'),
    tensionBg: read('--world-sim-tension-bg'),
    belief: readOpaque('--world-sim-belief') || read('--world-sim-belief'),
    beliefBg: read('--world-sim-belief-bg'),
    undercurrent: readOpaque('--world-sim-undercurrent') || read('--world-sim-undercurrent'),
    undercurrentBg: read('--world-sim-undercurrent-bg'),
    flipThreshold: readOpaque('--world-sim-flip-threshold') || read('--world-sim-flip-threshold'),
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
  highlightNodeId = null,
  showIsolated = false,
  isolatedCount = 0,
  onToggleIsolated,
  dualLegend = false,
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
  const [zoomPct, setZoomPct] = useState(100);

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
        moveViewport: (value) => {
          setZoomPct(Math.round(value.zoom * 100));
          latest.current.moveViewport?.(value);
        },
        clearSelection: () => latest.current.clearSelection?.(),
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
      const doFit = () => {
        fitRafRef.current = null;
        handle.current?.fit(true);
        if (handle.current) setZoomPct(Math.round(handle.current.getZoom() * 100));
      };
      if (typeof requestAnimationFrame === 'function') {
        fitRafRef.current = requestAnimationFrame(doFit);
      } else {
        doFit();
      }
    };
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            handle.current?.resize();
            const width = element.clientWidth;
            const height = element.clientHeight;
            if (width <= 0 || height <= 0) return;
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
        setZoomPct(Math.round(live.getZoom() * 100));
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
      handle.current?.update(visualGraph, positions, viewport, shouldAutoFit, {
        showIsolated,
        highlightNodeId,
      });
      if (shouldAutoFit && autoFitKey) {
        lastFittedKey.current = autoFitKey;
      }
      if (handle.current) {
        setZoomPct(Math.round(handle.current.getZoom() * 100));
      }
    } catch {
      handle.current?.destroy();
      handle.current = null;
      setFailed(true);
    }
  }, [visualGraph, positions, viewport, autoFitKey, showIsolated, highlightNodeId, factory]);

  const handleZoom = (factor: number) => {
    const live = handle.current;
    if (!live) return;
    const next = live.zoomBy(factor);
    setZoomPct(Math.round(next * 100));
  };

  const handleFit = () => {
    const live = handle.current;
    if (!live) return;
    live.fit();
    setZoomPct(Math.round(live.getZoom() * 100));
  };

  return (
    <div className="closure-character-graph__visual">
      {failed && <AlertBanner intent="info">{t('canvasUnavailable')}</AlertBanner>}
      <div
        className="closure-character-graph__canvas"
        ref={container}
        aria-hidden="true"
        hidden={failed}
      />
      {!failed && (
        <div
          className="char-graph-floating-controls closure-glass"
          data-cg-floating-controls="true"
        >
          <Tooltip label={tOr(t, 'v2.zoomOut', '缩小')}>
            <Button
              size="small"
              appearance="subtle"
              aria-label={tOr(t, 'v2.zoomOut', '缩小')}
              disabled={zoomPct <= Math.round(GRAPH_MIN_ZOOM * 100)}
              onClick={() => handleZoom(1 / 1.2)}
            >
              −
            </Button>
          </Tooltip>
          <span className="char-graph-zoom-readout" data-cg-zoom-readout="true">
            {zoomPct}%
          </span>
          <Tooltip label={tOr(t, 'v2.zoomIn', '放大')}>
            <Button
              size="small"
              appearance="subtle"
              aria-label={tOr(t, 'v2.zoomIn', '放大')}
              disabled={zoomPct >= Math.round(GRAPH_MAX_ZOOM * 100)}
              onClick={() => handleZoom(1.2)}
            >
              +
            </Button>
          </Tooltip>
          <Button
            size="small"
            appearance="subtle"
            className="closure-character-graph__fit-btn"
            onClick={handleFit}
          >
            {t('fit')}
          </Button>
          {isolatedCount > 0 && onToggleIsolated && (
            <ToggleButton
              size="small"
              appearance="subtle"
              checked={showIsolated}
              data-cg-isolated-toggle="true"
              onClick={onToggleIsolated}
            >
              {tOr(
                t,
                showIsolated ? 'v2.isolatedShown' : 'v2.isolatedHidden',
                showIsolated
                  ? `孤立角色: 开 (${isolatedCount})`
                  : `孤立角色: 关 (${isolatedCount})`,
                { count: isolatedCount },
              )}
            </ToggleButton>
          )}
          <Popover positioning="above-end">
            <Tooltip label={tOr(t, 'v2.legendBtn', '图例')}>
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="info" />}
                  aria-label={tOr(t, 'v2.legendBtn', '图例')}
                />
              </PopoverTrigger>
            </Tooltip>
            <PopoverSurface className="closure-character-graph__diag-popover">
              <div className="char-graph-legend-popover">
                <div className="closure-character-graph__diag-title">
                  {t('boardModes.legendTitle')}
                </div>
                <div className="char-graph-legend-row">
                  <span className="char-graph-legend-swatch is-baseline" />
                  <span>{tOr(t, 'v2.legendBaseline', '作者基线实线')}</span>
                </div>
                <div className="char-graph-legend-row">
                  <span className="char-graph-legend-swatch is-actual" />
                  <span>
                    {dualLegend
                      ? t('boardModes.legendActual')
                      : tOr(t, 'v2.legendEvolved', '演进极性实线')}
                  </span>
                </div>
                <div className="char-graph-legend-row">
                  <span className="char-graph-legend-swatch is-belief" />
                  <span>{t('boardModes.legendBelief')}</span>
                </div>
                <div className="char-graph-legend-row">
                  <span className="char-graph-legend-swatch is-undercurrent" />
                  <span>{t('boardModes.legendUndercurrent')}</span>
                </div>
              </div>
            </PopoverSurface>
          </Popover>
        </div>
      )}
    </div>
  );
}
