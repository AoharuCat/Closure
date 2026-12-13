/** Cytoscape 3.34.4 port. The host supplies the admitted package; this is not a graph engine. */
import type {
  CytoscapeOptions,
  ElementDefinition,
  LayoutOptions,
  StylesheetJsonBlock,
} from 'cytoscape';
import { computeParallelEdgeLabelLayout } from './edgeLabelLayout';
export {
  computeParallelEdgeLabelLayout,
  computeQuadraticBezierMidpoint,
  edgeLabelBoxesOverlap,
  estimateEdgeLabelSize,
  segmentIntersectsNodeCard,
  type EdgeCurveAndLabelLayout,
  type EdgeLabelBox,
} from './edgeLabelLayout';
export type CanvasEdgeTrackStyle =
  | 'standard'
  | 'actual_tension'
  | 'belief_dashed'
  | 'undercurrent_dotted'
  | 'belief_lag';
export interface CanvasNode {
  id: string;
  label: string;
  orphan: boolean;
  folded?: boolean;
  avatarUrl?: string;
  tier?: 'S' | 'A' | 'B' | 'C';
  hasActiveClock?: boolean;
  nearFlip?: boolean;
  hasDiscrepancy?: boolean;
}
export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  uncertain: boolean;
  /** 点击边时回传的域边 ID（平行双弧共享原边 ID，缺省等于 id）。 */
  selectDomainId?: string;
  trackStyle?: CanvasEdgeTrackStyle;
  discrepancyBadge?: string;
}
export interface Point {
  x: number;
  y: number;
}
export interface CanvasViewport extends Point {
  zoom: number;
}
export interface CanvasGraph {
  nodes: readonly CanvasNode[];
  edges: readonly CanvasEdge[];
}
export interface CanvasTheme {
  text: string;
  surface: string;
  /** 不透明主题卡片底色（用于 Cytoscape 边标签胶囊，避免 rgba alpha 被剥离导致字底同色）。 */
  cardSurface?: string;
  line: string;
  accent: string;
  font: string;
  tension?: string;
  tensionBg?: string;
  belief?: string;
  beliefBg?: string;
  undercurrent?: string;
  undercurrentBg?: string;
  flipThreshold?: string;
  flipThresholdBg?: string;
}
export interface CyElement {
  id(): string;
  empty(): boolean;
  data(): {
    id: string;
    source?: string;
    target?: string;
    domainId: string;
    selectDomainId?: string;
  };
  json(value: { data: Record<string, unknown> }): void;
  position(): Point;
  position(value: Point): void;
  remove(): void;
}
export interface CyCollection {
  forEach(fn: (element: CyElement) => void): void;
}
export interface CyLayout {
  run(): void;
  stop(): void;
}
export interface CyEvent {
  target: CyElement;
}
export interface CyCore {
  add(elements: ElementDefinition[]): unknown;
  getElementById(id: string): CyElement;
  elements(): CyCollection;
  batch(fn: () => void): void;
  layout(options: LayoutOptions): CyLayout;
  /** Hot-update stylesheet without destroying the Cytoscape instance on theme change. */
  style?(value?: StylesheetJsonBlock[]): { update?(): void } | unknown;
  // Overloads mirror the real Core.on/off shapes so the admitted package satisfies this port structurally.
  on(event: string, selector: string, handler: (event: CyEvent) => void): void;
  on(event: string, handler: (event: CyEvent) => void): void;
  off(event: string, selector: string, handler: (event: CyEvent) => void): void;
  off(event: string, handler: (event: CyEvent) => void): void;
  pan(): Point;
  pan(value: Point): void;
  zoom(): number;
  zoom(value: number): void;
  fit(elements: undefined, padding: number): void;
  resize(): void;
  destroy(): void;
}
export type CytoscapeFactory = (options: CytoscapeOptions) => CyCore;
export interface GraphCanvasHandle {
  update(
    graph: CanvasGraph,
    positions: Readonly<Record<string, Point>>,
    viewport?: CanvasViewport,
    autoFit?: boolean,
  ): void;
  /** 热更新 Cytoscape 样式表而不销毁重建实例，返回是否完成热更新。 */
  updateTheme(theme: CanvasTheme): boolean;
  fit(silent?: boolean): void;
  resize(): void;
  destroy(): void;
}
export interface CanvasCallbacks {
  selectNode(id: string): void;
  selectEdge(id: string): void;
  moveNode(id: string, point: Point): void;
  moveViewport?(viewport: CanvasViewport): void;
}
// Prefixing is renderer-only; domain identity and project scope are never encoded or rewritten.
const nodeId = (id: string) => `node:${id}`;
const edgeId = (id: string) => `edge:${id}`;
const finitePoint = (point: Point | undefined): point is Point =>
  Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y));

export function buildCytoscapeStylesheet(theme: CanvasTheme): StylesheetJsonBlock[] {
  const pillSurface = theme.cardSurface || theme.surface;
  const tension = theme.tension || theme.accent;
  const belief = theme.belief || theme.line;
  const undercurrent = theme.undercurrent || theme.accent;
  const flipThreshold = theme.flipThreshold || theme.accent;

  return [
    {
      selector: 'node',
      style: {
        label: 'data(label)',
        shape: 'round-rectangle',
        width: 152,
        height: 54,
        'background-color': theme.surface,
        'border-color': theme.accent,
        'border-width': 1,
        color: theme.text,
        'font-family': theme.font,
        'font-size': 14,
        'text-wrap': 'ellipsis',
        'text-max-width': '136px',
        'text-valign': 'center',
        'text-halign': 'center',
      },
    },
    { selector: 'node[tier = "S"]', style: { 'border-width': 2, 'border-color': theme.accent } },
    { selector: 'node[hasDiscrepancy = 1]', style: { 'border-color': tension, 'border-width': 2 } },
    {
      selector: 'node[nearFlip = 1]',
      style: { 'border-color': flipThreshold, 'border-width': 2.5 },
    },
    { selector: 'node[folded = 1]', style: { 'border-width': 3 } },
    { selector: 'node[orphan = 1]', style: { 'border-style': 'dashed' } },
    // Cytoscape 3.34 runtime checks `crossOrigin === 'null'` to omit the CORS attribute
    // (preventing `file://` -> `closure-file://` CORS blocks), while @types/cytoscape omits `'null'`.
    {
      selector: 'node[avatar = 1]',
      style: {
        'background-image': 'data(avatarImage)',
        'background-image-crossorigin': 'null' as 'anonymous',
        'background-fit': 'none',
        'background-width': '36px',
        'background-height': '36px',
        'background-position-x': '8px',
        'background-position-y': '50%',
        'text-margin-x': 20,
        'text-max-width': '96px',
      },
    },
    {
      selector: 'edge',
      style: {
        label: 'data(label)',
        'curve-style': 'bezier',
        'control-point-step-size': 108,
        'target-arrow-shape': 'triangle',
        width: 1.8,
        'line-color': theme.line,
        'target-arrow-color': theme.line,
        color: theme.text,
        'font-family': theme.font,
        'font-size': 12,
        'text-background-color': pillSurface,
        'text-background-opacity': 0.96,
        'text-background-shape': 'roundrectangle',
        'text-background-padding': '3px',
        'text-wrap': 'ellipsis',
        'text-max-width': '112px',
      },
    },
    { selector: 'edge[uncertain = 1]', style: { 'line-style': 'dashed' } },
    // 明暗双局·外实弧（客观真实背离线 + 清晰边框胶囊；text-margin-y 归零贴合各自弧线中心，任意方向零重叠）
    {
      selector: 'edge[trackStyle = "actual_tension"]',
      style: {
        'line-style': 'solid',
        width: 2.5,
        'line-color': tension,
        'target-arrow-color': tension,
        color: tension,
        'text-background-color': pillSurface,
        'text-background-opacity': 0.96,
        'text-border-width': 1,
        'text-border-color': tension,
        'text-border-opacity': 0.85,
        'text-background-shape': 'roundrectangle',
        'text-background-padding': '4px',
        'text-margin-y': 0,
        'font-weight': 'bold',
      },
    },
    // 明暗双局·内虚弧（视野角色主观认知线，text-margin-y 归零随 88px 平行弧自然分离）
    {
      selector: 'edge[trackStyle = "belief_dashed"]',
      style: {
        'line-style': 'dashed',
        width: 1.8,
        'line-color': belief,
        'target-arrow-color': belief,
        color: belief,
        'text-background-color': pillSurface,
        'text-background-opacity': 0.96,
        'text-border-width': 1,
        'text-border-color': belief,
        'text-border-opacity': 0.85,
        'text-background-shape': 'roundrectangle',
        'text-background-padding': '3px',
        'text-margin-y': 0,
      },
    },
    // 幕后暗流新局（尚未被视野角色察觉）
    {
      selector: 'edge[trackStyle = "undercurrent_dotted"]',
      style: {
        'line-style': 'dotted',
        width: 2,
        'line-color': undercurrent,
        'target-arrow-color': undercurrent,
        color: undercurrent,
        'text-background-color': pillSurface,
        'text-background-opacity': 0.96,
        'text-border-width': 1,
        'text-border-color': undercurrent,
        'text-border-opacity': 0.85,
        'text-background-shape': 'roundrectangle',
        'text-background-padding': '4px',
        'text-margin-y': 0,
      },
    },
    // 认知滞后 / 盲区（旧认知残留）
    {
      selector: 'edge[trackStyle = "belief_lag"]',
      style: {
        'line-style': 'dashed',
        width: 1.5,
        opacity: 0.78,
        'line-color': belief,
        'target-arrow-color': belief,
        color: belief,
        'text-background-color': pillSurface,
        'text-background-opacity': 0.96,
        'text-border-width': 1,
        'text-border-color': belief,
        'text-border-opacity': 0.85,
        'text-background-shape': 'roundrectangle',
        'text-background-padding': '3px',
        'text-margin-y': 0,
      },
    },
    // 反向/并行多边或需避让中间节点卡的跨节点连线：按规范法向与权重展开 unbundled-bezier，使边标签锚点精准落在弯曲弧峰 t=0.5
    {
      selector: 'edge[parallelCount > 1], edge[curved = 1]',
      style: {
        'curve-style': 'unbundled-bezier',
        'control-point-distances': 'data(cpDist)' as unknown as number[],
        'control-point-weights': 'data(cpWeight)' as unknown as number[],
      },
    },
    // 碰撞避让后的确定性标签偏移（排在 trackStyle 规则之后，仅在需要防重叠时覆盖默认 0 偏移）
    {
      selector: 'edge[hasLabelOffset = 1]',
      style: {
        'text-margin-x': 'data(labelOffsetX)' as unknown as number,
        'text-margin-y': 'data(labelOffsetY)' as unknown as number,
      },
    },
  ];
}

export function buildGraphLayoutOptions(graph: CanvasGraph): LayoutOptions {
  if (graph.edges.length === 0) {
    // 0 边孤立图切 circle（<=6 节点）或 grid（>6 节点），彻底根治 breadthfirst 孤立节点叠压/飞出视口
    if (graph.nodes.length <= 6) {
      return {
        name: 'circle',
        animate: false,
        fit: false,
        avoidOverlap: true,
        nodeDimensionsIncludeLabels: true,
        spacingFactor: 1.45,
      };
    }
    return {
      name: 'grid',
      animate: false,
      fit: false,
      avoidOverlap: true,
      nodeDimensionsIncludeLabels: true,
      spacingFactor: 1.35,
    };
  }
  return {
    name: 'breadthfirst',
    directed: false,
    animate: false,
    fit: false,
    avoidOverlap: true,
    nodeDimensionsIncludeLabels: true,
    spacingFactor: 2.25,
  };
}

export function mountCytoscape(
  factory: CytoscapeFactory,
  container: HTMLElement,
  theme: CanvasTheme,
  callbacks: CanvasCallbacks,
): GraphCanvasHandle {
  const cy = factory({
    container,
    elements: [],
    layout: { name: 'preset' },
    minZoom: Number.MIN_VALUE,
    maxZoom: 100,
    boxSelectionEnabled: false,
    autounselectify: true,
    style: buildCytoscapeStylesheet(theme),
  });
  let disposed = false;
  let activeLayout: CyLayout | undefined;
  let programmatic = false;
  let lastViewport: CanvasViewport | undefined;
  const validViewport = (v: CanvasViewport) =>
    finitePoint(v) &&
    Math.abs(v.x) <= 1_000_000 &&
    Math.abs(v.y) <= 1_000_000 &&
    Number.isFinite(v.zoom) &&
    v.zoom > 0 &&
    v.zoom <= 100;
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
  const visibleNodes = new Set<string>();
  const visibleEdges = new Set<string>();
  let latestEdges: readonly CanvasEdge[] = [];
  const applyEdgeLabelLayout = () => {
    if (disposed || latestEdges.length === 0) return;
    const nodePositions = new Map<string, Point>();
    for (const id of visibleNodes) {
      const el = cy.getElementById(nodeId(id));
      if (!el.empty()) {
        const pos = el.position();
        if (finitePoint(pos)) nodePositions.set(id, { ...pos });
      }
    }
    const edgeLayouts = computeParallelEdgeLabelLayout(latestEdges, nodePositions);
    cy.batch(() => {
      for (const edge of latestEdges) {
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
  const nodeTap = ({ target }: CyEvent) => {
    const id = target.data().domainId;
    if (!disposed && visibleNodes.has(id)) callbacks.selectNode(id);
  };
  const edgeTap = ({ target }: CyEvent) => {
    const d = target.data();
    if (disposed || !visibleEdges.has(d.domainId)) return;
    callbacks.selectEdge(d.selectDomainId ?? d.domainId);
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
  cy.on('dragfree', 'node', drag);
  cy.on('pan zoom', viewportChanged);
  return {
    update(graph, positions, viewport, autoFit = false) {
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
      activeLayout?.stop();
      programmatic = true;
      try {
        const retained = new Map<string, Point>();
        for (const node of graph.nodes) {
          const old = cy.getElementById(nodeId(node.id));
          const saved = Object.hasOwn(positions, node.id) ? positions[node.id] : undefined;
          const position = saved ?? (!old.empty() ? old.position() : undefined);
          if (finitePoint(position)) retained.set(node.id, { ...position });
        }
        const wanted = new Set([
          ...graph.nodes.map((n) => nodeId(n.id)),
          ...graph.edges.map((e) => edgeId(e.id)),
        ]);
        visibleNodes.clear();
        visibleEdges.clear();
        for (const n of graph.nodes) visibleNodes.add(n.id);
        for (const e of graph.edges) visibleEdges.add(e.id);
        latestEdges = graph.edges;
        let added = false;
        cy.batch(() => {
          // This removes render instances only. No graph-library JSON ever crosses the write port.
          cy.elements().forEach((element) => {
            if (!wanted.has(element.id())) element.remove();
          });
          for (const node of [...graph.nodes].sort((a, b) => a.id.localeCompare(b.id))) {
            const data = {
              id: nodeId(node.id),
              domainId: node.id,
              label: node.label,
              orphan: node.orphan ? 1 : 0,
              folded: node.folded ? 1 : 0,
              avatar: node.avatarUrl ? 1 : 0,
              avatarImage: node.avatarUrl ?? '',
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
          for (const edge of graph.edges) {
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
            // source/target are immutable element data in Cytoscape; replace only this visual edge.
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
        if (added && graph.nodes.length > 0) {
          activeLayout = cy.layout(buildGraphLayoutOptions(graph));
          activeLayout.run();
        }
        for (const [id, position] of retained) cy.getElementById(nodeId(id)).position(position);
        applyEdgeLabelLayout();
        if (autoFit && graph.nodes.length > 0) {
          cy.resize();
          cy.fit(undefined, 56);
          lastViewport = { ...cy.pan(), zoom: cy.zoom() };
        } else if (viewport) {
          if (
            !lastViewport ||
            viewport.x !== lastViewport.x ||
            viewport.y !== lastViewport.y ||
            viewport.zoom !== lastViewport.zoom
          ) {
            cy.zoom(viewport.zoom);
            cy.pan({ x: viewport.x, y: viewport.y });
          }
          const actual = { ...cy.pan(), zoom: cy.zoom() };
          if (actual.x !== viewport.x || actual.y !== viewport.y || actual.zoom !== viewport.zoom)
            throw new Error('canvas-viewport-rejected');
          lastViewport = { ...actual };
        } else if (added && retained.size === 0 && graph.nodes.length > 0) {
          cy.resize();
          cy.fit(undefined, 56);
          lastViewport = { ...cy.pan(), zoom: cy.zoom() };
        }
      } finally {
        programmatic = false;
      }
    },
    updateTheme(nextTheme) {
      if (disposed || typeof cy.style !== 'function') return false;
      try {
        const result = cy.style(buildCytoscapeStylesheet(nextTheme));
        if (result && typeof (result as { update?: unknown }).update === 'function') {
          (result as { update(): void }).update();
        }
        return true;
      } catch {
        return false;
      }
    },
    fit(silent = false) {
      if (disposed) return;
      if (silent) {
        programmatic = true;
        try {
          cy.resize();
          cy.fit(undefined, 56);
          lastViewport = { ...cy.pan(), zoom: cy.zoom() };
        } finally {
          programmatic = false;
        }
        return;
      }
      cy.resize();
      cy.fit(undefined, 56);
    },
    resize() {
      if (!disposed) cy.resize();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      activeLayout?.stop();
      cy.off('tap', 'node', nodeTap);
      cy.off('tap', 'edge', edgeTap);
      cy.off('dragfree', 'node', drag);
      cy.off('pan zoom', viewportChanged);
      visibleNodes.clear();
      visibleEdges.clear();
      latestEdges = [];
      cy.destroy();
    },
  };
}
