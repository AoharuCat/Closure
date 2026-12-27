/** Cytoscape 3.35 port backed by deterministic multi-component layout and 2x SVG rich cards. */
import type { LayoutOptions } from 'cytoscape';
import { resolveCircularAvatar } from './avatarDataUri';
import { computeParallelEdgeLabelLayout } from './edgeLabelLayout';
import {
  computeDeterministicGraphLayout,
  computeFitViewport,
  computeOneHopNeighborhood,
  getNodeCardSize,
  GRAPH_FIT_PADDING,
  GRAPH_MAX_ZOOM,
  GRAPH_MIN_ZOOM,
  type LayoutBounds,
} from './graphLayoutEngine';
import {
  buildNodeCardSvgDataUri,
  computeAvatarLayerGeometry,
  getNodeCardCanvasSize,
} from './nodeCardSvg';
import {
  buildCytoscapeStylesheet,
  type CanvasCallbacks,
  type CanvasEdge,
  type CanvasGraph,
  type CanvasNode,
  type CanvasTheme,
  type CanvasViewport,
  type CyEvent,
  type CytoscapeFactory,
  type GraphCanvasHandle,
  type Point,
} from './cytoscapeStyles';

export {
  computeParallelEdgeLabelLayout,
  computeQuadraticBezierMidpoint,
  edgeLabelBoxesOverlap,
  estimateEdgeLabelSize,
  segmentIntersectsNodeCard,
  type EdgeCurveAndLabelLayout,
  type EdgeLabelBox,
} from './edgeLabelLayout';
export {
  computeDeterministicGraphLayout,
  computeFitViewport,
  computeOneHopNeighborhood,
  GRAPH_FIT_PADDING,
  GRAPH_MAX_ZOOM,
  GRAPH_MIN_ZOOM,
  partitionGraphComponents,
} from './graphLayoutEngine';
export * from './cytoscapeStyles';

const nodeId = (id: string) => `node:${id}`;
const edgeId = (id: string) => `edge:${id}`;
const finitePoint = (p: Point | undefined): p is Point =>
  Boolean(p && Number.isFinite(p.x) && Number.isFinite(p.y));
const clampZoom = (z: number) => Math.max(GRAPH_MIN_ZOOM, Math.min(GRAPH_MAX_ZOOM, z));
const validViewport = (v: CanvasViewport) =>
  finitePoint(v) &&
  Math.abs(v.x) <= 1_000_000 &&
  Math.abs(v.y) <= 1_000_000 &&
  Number.isFinite(v.zoom) &&
  v.zoom > 0 &&
  v.zoom <= 100;

export function buildGraphLayoutOptions(_graph: CanvasGraph): LayoutOptions {
  return { name: 'preset', animate: false, fit: false };
}

export function mountCytoscape(
  factory: CytoscapeFactory,
  container: HTMLElement,
  initialTheme: CanvasTheme,
  callbacks: CanvasCallbacks,
): GraphCanvasHandle {
  let theme = initialTheme;
  const cy = factory({
    container,
    elements: [],
    layout: { name: 'preset' },
    minZoom: GRAPH_MIN_ZOOM,
    maxZoom: GRAPH_MAX_ZOOM,
    boxSelectionEnabled: false,
    autounselectify: true,
    style: buildCytoscapeStylesheet(theme),
  });
  let disposed = false;
  let programmatic = false;
  let lastViewport: CanvasViewport | undefined;
  let latestGraph: CanvasGraph = { nodes: [], edges: [] };
  let activeHighlightId: string | null = null;
  let currentShowIsolated = false;
  const visibleNodes = new Set<string>();
  const visibleEdges = new Set<string>();

  const viewportChanged = () => {
    if (disposed || programmatic) return;
    const value = { ...cy.pan(), zoom: cy.zoom() };
    if (
      !validViewport(value) ||
      (lastViewport &&
        value.x === lastViewport.x &&
        value.y === lastViewport.y &&
        value.zoom === lastViewport.zoom)
    )
      return;
    lastViewport = value;
    callbacks.moveViewport?.({ ...value });
  };

  const applyEdgeLabelLayout = () => {
    if (disposed || latestGraph.edges.length === 0) return;
    const nodePositions = new Map<string, Point>();
    for (const id of visibleNodes) {
      const el = cy.getElementById(nodeId(id));
      if (!el.empty()) {
        const pos = el.position();
        if (finitePoint(pos)) nodePositions.set(id, { ...pos });
      }
    }
    const edgeLayouts = computeParallelEdgeLabelLayout(latestGraph.edges, nodePositions);
    cy.batch(() => {
      for (const edge of latestGraph.edges) {
        const el = cy.getElementById(edgeId(edge.id));
        const layout = edgeLayouts.get(edge.id);
        if (el.empty() || !layout) continue;
        el.json({
          data: {
            ...el.data(),
            parallelCount: layout.parallelCount,
            curved: layout.curved,
            cpDist: layout.cpDist,
            cpWeight: layout.cpWeight,
            hasLabelOffset: layout.hasLabelOffset,
            labelOffsetX: layout.labelOffsetX,
            labelOffsetY: layout.labelOffsetY,
          },
        });
      }
    });
  };

  const buildCardPayload = (node: CanvasNode) => {
    const size = getNodeCardCanvasSize(node.tier);
    const resolved = resolveCircularAvatar(node.avatarUrl, () => refreshSingleNodeCard(node.id));
    const useLayered = Boolean(node.avatarUrl && resolved?.status === 'tainted');
    const cardImage = buildNodeCardSvgDataUri(node, theme, {
      selected: activeHighlightId === node.id,
      avatarDataUri: resolved?.status === 'data-uri' ? resolved.dataUri : undefined,
      transparentAvatarCutout: useLayered,
    });
    const base = { cardReady: 1, cardImage, cardW: size.width, cardH: size.height };
    if (!useLayered || resolved?.status !== 'tainted' || !node.avatarUrl) {
      return { ...base, avatarLayer: 0 };
    }
    const g = computeAvatarLayerGeometry(node.tier, resolved.naturalWidth, resolved.naturalHeight);
    return {
      ...base,
      avatarLayer: 1,
      cardBgImages: [node.avatarUrl, cardImage],
      cardBgCrossOrigins: ['null', 'null'],
      cardBgFits: ['none', 'contain'],
      cardBgWidths: [g.widthPx, '100%'],
      cardBgHeights: [g.heightPx, '100%'],
      cardBgPosX: [g.posXPx, '50%'],
      cardBgPosY: [g.posYPx, '50%'],
    };
  };

  const refreshSingleNodeCard = (targetNodeId: string) => {
    if (disposed || !visibleNodes.has(targetNodeId)) return;
    const node = latestGraph.nodes.find((item) => item.id === targetNodeId);
    if (!node) return;
    const el = cy.getElementById(nodeId(node.id));
    if (el.empty()) return;
    el.json({ data: { ...el.data(), ...buildCardPayload(node) } });
  };

  const refreshCardImages = () => {
    if (disposed) return;
    cy.batch(() => {
      for (const node of latestGraph.nodes) {
        if (!visibleNodes.has(node.id)) continue;
        const el = cy.getElementById(nodeId(node.id));
        if (el.empty()) continue;
        el.json({ data: { ...el.data(), ...buildCardPayload(node) } });
      }
    });
  };

  const applyHighlight = (focusId: string | null, skipCardRefresh = false) => {
    activeHighlightId = focusId;
    if (disposed) return;
    const hood =
      focusId && visibleNodes.has(focusId)
        ? computeOneHopNeighborhood(focusId, latestGraph.edges)
        : null;
    cy.batch(() => {
      cy.elements().forEach((el) => {
        if (!el.addClass || !el.removeClass) return;
        const rawId = el.data().domainId;
        if (!hood) {
          el.removeClass('is-dimmed');
          el.removeClass('is-highlighted');
          return;
        }
        const inHood = el.id().startsWith('node:')
          ? hood.nodeIds.has(rawId)
          : hood.edgeIds.has(rawId);
        el.removeClass(inHood ? 'is-dimmed' : 'is-highlighted');
        el.addClass(inHood ? 'is-highlighted' : 'is-dimmed');
      });
    });
    if (!skipCardRefresh) refreshCardImages();
  };

  const measureVisibleBounds = (): LayoutBounds | null => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of latestGraph.nodes) {
      if (!visibleNodes.has(node.id)) continue;
      const el = cy.getElementById(nodeId(node.id));
      if (el.empty()) continue;
      const p = el.position();
      if (!finitePoint(p)) continue;
      const { width, height } = getNodeCardSize(node.tier);
      minX = Math.min(minX, p.x - width / 2);
      minY = Math.min(minY, p.y - height / 2);
      maxX = Math.max(maxX, p.x + width / 2);
      maxY = Math.max(maxY, p.y + height / 2);
    }
    return Number.isFinite(minX)
      ? { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY }
      : null;
  };

  const smartFit = (silent = false) => {
    if (disposed || visibleNodes.size === 0) return;
    const run = () => {
      cy.resize();
      const bounds = measureVisibleBounds();
      const w = cy.width?.() ?? container.clientWidth ?? 0;
      const h = cy.height?.() ?? container.clientHeight ?? 0;
      if (w > 0 && h > 0 && bounds) {
        const vp = computeFitViewport(
          bounds,
          w,
          h,
          GRAPH_FIT_PADDING,
          GRAPH_MIN_ZOOM,
          GRAPH_MAX_ZOOM,
          84,
        );
        cy.zoom(vp.zoom);
        cy.pan({ x: vp.x, y: vp.y });
      } else {
        cy.fit(undefined, GRAPH_FIT_PADDING);
        const z = clampZoom(cy.zoom());
        if (z !== cy.zoom()) cy.zoom(z);
      }
      lastViewport = { ...cy.pan(), zoom: cy.zoom() };
    };
    if (!silent) {
      run();
      return;
    }
    programmatic = true;
    try {
      run();
    } finally {
      programmatic = false;
    }
  };

  const nodeTap = ({ target }: CyEvent) => {
    const id = target.data().domainId;
    if (!disposed && visibleNodes.has(id)) callbacks.selectNode(id);
  };
  const edgeTap = ({ target }: CyEvent) => {
    const d = target.data();
    if (!disposed && visibleEdges.has(d.domainId))
      callbacks.selectEdge(d.selectDomainId ?? d.domainId);
  };
  const bgTap = (event: CyEvent) => {
    if (!disposed && (event.target as unknown) === cy) callbacks.clearSelection?.();
  };
  const drag = ({ target }: CyEvent) => {
    const id = target.data().domainId;
    const point = target.position();
    if (!disposed && visibleNodes.has(id) && finitePoint(point)) {
      applyEdgeLabelLayout();
      callbacks.moveNode(id, { ...point });
    }
  };

  cy.on('tap', 'node', nodeTap);
  cy.on('tap', 'edge', edgeTap);
  cy.on('tap', bgTap);
  cy.on('dragfree', 'node', drag);
  cy.on('pan zoom', viewportChanged);

  return {
    update(graph, positions, viewport, autoFit = false, options) {
      if (disposed) return;
      if (graph.nodes.length > 200 || graph.edges.length > 500) throw new Error('canvas-budget');
      const ids = new Set(graph.nodes.map((n) => n.id));
      if (
        ids.size !== graph.nodes.length ||
        new Set(graph.edges.map((e) => e.id)).size !== graph.edges.length ||
        graph.edges.some((e) => !ids.has(e.from) || !ids.has(e.to))
      )
        throw new Error('canvas-shape');
      if (viewport && !validViewport(viewport)) throw new Error('canvas-viewport');
      currentShowIsolated = options?.showIsolated ?? currentShowIsolated;
      if (options && 'highlightNodeId' in options)
        activeHighlightId = options.highlightNodeId ?? null;

      const layoutResult = computeDeterministicGraphLayout(graph.nodes, graph.edges, {
        showIsolated: currentShowIsolated,
        savedPositions: positions,
      });
      const shownSet = new Set(layoutResult.visibleNodeIds);
      const renderedNodes = graph.nodes.filter((n) => shownSet.has(n.id));
      const renderedEdges: readonly CanvasEdge[] = graph.edges.filter(
        (e) => shownSet.has(e.from) && shownSet.has(e.to),
      );
      latestGraph = { nodes: renderedNodes, edges: renderedEdges };

      programmatic = true;
      try {
        const wanted = new Set([
          ...renderedNodes.map((n) => nodeId(n.id)),
          ...renderedEdges.map((e) => edgeId(e.id)),
        ]);
        visibleNodes.clear();
        visibleEdges.clear();
        for (const n of renderedNodes) visibleNodes.add(n.id);
        for (const e of renderedEdges) visibleEdges.add(e.id);
        let added = false;
        cy.batch(() => {
          cy.elements().forEach((el) => {
            if (!wanted.has(el.id())) el.remove();
          });
          for (const node of [...renderedNodes].sort((a, b) => a.id.localeCompare(b.id))) {
            const data = {
              id: nodeId(node.id),
              domainId: node.id,
              label: node.label,
              orphan: node.orphan ? 1 : 0,
              folded: node.folded ? 1 : 0,
              avatar: node.avatarUrl ? 1 : 0,
              avatarImage: node.avatarUrl ?? '',
              ...buildCardPayload(node),
              tier: node.tier ?? '',
              hasActiveClock: node.hasActiveClock ? 1 : 0,
              nearFlip: node.nearFlip ? 1 : 0,
              hasDiscrepancy: node.hasDiscrepancy ? 1 : 0,
            };
            const existing = cy.getElementById(data.id);
            if (existing.empty()) {
              cy.add([{ group: 'nodes', data }]);
              added = true;
            } else existing.json({ data });
          }
          for (const edge of renderedEdges) {
            const data = {
              id: edgeId(edge.id),
              domainId: edge.id,
              selectDomainId: edge.selectDomainId ?? edge.id,
              source: nodeId(edge.from),
              target: nodeId(edge.to),
              label: edge.label,
              uncertain: edge.uncertain ? 1 : 0,
              trackStyle: edge.trackStyle ?? 'standard',
              discrepancyBadge: edge.discrepancyBadge ?? '',
              parallelCount: 1,
              curved: 0,
              cpDist: 0,
              cpWeight: 0.5,
              hasLabelOffset: 0,
              labelOffsetX: 0,
              labelOffsetY: 0,
            };
            let existing = cy.getElementById(data.id);
            if (
              !existing.empty() &&
              (existing.data().source !== data.source || existing.data().target !== data.target)
            ) {
              existing.remove();
              existing = cy.getElementById(data.id);
            }
            if (existing.empty()) cy.add([{ group: 'edges', data }]);
            else existing.json({ data });
          }
        });
        for (const node of renderedNodes) {
          const p = layoutResult.positions[node.id];
          if (finitePoint(p)) cy.getElementById(nodeId(node.id)).position({ ...p });
        }
        applyEdgeLabelLayout();
        // Cards were already built with the activeHighlightId inside the batch above.
        applyHighlight(activeHighlightId, true);
        if (autoFit && renderedNodes.length > 0) smartFit(true);
        else if (viewport) {
          if (viewport.zoom < GRAPH_MIN_ZOOM && renderedNodes.length > 0) {
            smartFit(true);
          } else {
            const targetZoom = clampZoom(viewport.zoom);
            if (
              !lastViewport ||
              viewport.x !== lastViewport.x ||
              viewport.y !== lastViewport.y ||
              targetZoom !== lastViewport.zoom
            ) {
              cy.zoom(targetZoom);
              cy.pan({ x: viewport.x, y: viewport.y });
            }
            const actual = { ...cy.pan(), zoom: cy.zoom() };
            if (actual.x !== viewport.x || actual.y !== viewport.y || actual.zoom !== targetZoom)
              throw new Error('canvas-viewport-rejected');
            lastViewport = { ...actual };
          }
        } else if (added && Object.keys(positions).length === 0 && renderedNodes.length > 0)
          smartFit(true);
      } finally {
        programmatic = false;
      }
    },
    updateTheme(nextTheme) {
      if (disposed || typeof cy.style !== 'function') return false;
      theme = nextTheme;
      try {
        const res = cy.style(buildCytoscapeStylesheet(nextTheme));
        if (res && typeof (res as { update?: unknown }).update === 'function')
          (res as { update(): void }).update();
        refreshCardImages();
        return true;
      } catch {
        return false;
      }
    },
    setHighlight: applyHighlight,
    fit: smartFit,
    zoomBy(factor) {
      if (disposed) return 1;
      const next = clampZoom(Math.round(cy.zoom() * factor * 1000) / 1000);
      cy.zoom(next);
      lastViewport = { ...cy.pan(), zoom: next };
      callbacks.moveViewport?.({ ...lastViewport });
      return next;
    },
    getZoom: () => (disposed ? 1 : cy.zoom()),
    resize() {
      if (!disposed) cy.resize();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      cy.off('tap', 'node', nodeTap);
      cy.off('tap', 'edge', edgeTap);
      cy.off('tap', bgTap);
      cy.off('dragfree', 'node', drag);
      cy.off('pan zoom', viewportChanged);
      visibleNodes.clear();
      visibleEdges.clear();
      latestGraph = { nodes: [], edges: [] };
      cy.destroy();
    },
  };
}
