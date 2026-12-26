/** Shared types and stylesheet builder for the Cytoscape 3.35 character graph adapter. */
import type { CytoscapeOptions, StylesheetJsonBlock } from 'cytoscape';
import type { NodeTier } from './graphLayoutEngine';
import {
  contrastRatio,
  mixRgb,
  parseColorToRgb,
  relativeLuminance,
  rgbToCss,
  type Rgb,
} from './nodeCardSvg';

export type CanvasEdgeTrackStyle =
  'standard' | 'actual_tension' | 'belief_dashed' | 'undercurrent_dotted' | 'belief_lag';

export interface CanvasNode {
  id: string;
  label: string;
  orphan: boolean;
  folded?: boolean;
  avatarUrl?: string;
  tier?: NodeTier;
  subtitle?: string;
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
  mutedText?: string;
  surface: string;
  cardSurface?: string;
  line: string;
  borderSubtle?: string;
  borderStrong?: string;
  accent: string;
  accent2?: string;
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
  addClass?(classes: string): void;
  removeClass?(classes: string): void;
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
  add(elements: import('cytoscape').ElementDefinition[]): unknown;
  getElementById(id: string): CyElement;
  elements(): CyCollection;
  batch(fn: () => void): void;
  layout(options: import('cytoscape').LayoutOptions): CyLayout;
  style?(value?: StylesheetJsonBlock[]): { update?(): void } | unknown;
  on(event: string, selector: string, handler: (event: CyEvent) => void): void;
  on(event: string, handler: (event: CyEvent) => void): void;
  off(event: string, selector: string, handler: (event: CyEvent) => void): void;
  off(event: string, handler: (event: CyEvent) => void): void;
  pan(): Point;
  pan(value: Point): void;
  zoom(): number;
  zoom(value: number): void;
  width?(): number;
  height?(): number;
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
    options?: { showIsolated?: boolean; highlightNodeId?: string | null },
  ): void;
  updateTheme(theme: CanvasTheme): boolean;
  setHighlight(nodeId: string | null): void;
  fit(silent?: boolean): void;
  zoomBy(factor: number): number;
  getZoom(): number;
  resize(): void;
  destroy(): void;
}
export interface CanvasCallbacks {
  selectNode(id: string): void;
  selectEdge(id: string): void;
  moveNode(id: string, point: Point): void;
  moveViewport?(viewport: CanvasViewport): void;
  clearSelection?(): void;
}

function resolveUndercurrentPalette(
  theme: CanvasTheme,
  pillSurface: string,
): { fg: string; bg: string; line: string } {
  const rawUndercurrent = theme.undercurrent || theme.accent2 || theme.accent;
  const surfaceRgb = parseColorToRgb(pillSurface);
  const ucRgb = parseColorToRgb(rawUndercurrent);
  if (!surfaceRgb || !ucRgb) {
    return { fg: rawUndercurrent, bg: pillSurface, line: rawUndercurrent };
  }
  const isDark = relativeLuminance(surfaceRgb) < 0.35;
  const deepViolet: Rgb = { r: 76, g: 29, b: 149 };
  const brightLavender: Rgb = { r: 237, g: 224, b: 255 };
  const bgRgb = mixRgb(ucRgb, surfaceRgb, isDark ? 0.24 : 0.13);
  let fgRgb = isDark ? mixRgb(ucRgb, brightLavender, 0.58) : mixRgb(ucRgb, deepViolet, 0.55);
  const anchorRgb = isDark ? brightLavender : deepViolet;
  for (let step = 0; step < 6 && contrastRatio(fgRgb, bgRgb) < 6.5; step += 1) {
    fgRgb = mixRgb(fgRgb, anchorRgb, 0.65);
  }
  const fg = rgbToCss(fgRgb);
  return { fg, bg: rgbToCss(bgRgb), line: fg };
}

export function buildCytoscapeStylesheet(theme: CanvasTheme): StylesheetJsonBlock[] {
  const pillSurface = theme.cardSurface || theme.surface;
  const tension = theme.tension || theme.accent;
  const belief = theme.belief || theme.line;
  const undercurrentPalette = resolveUndercurrentPalette(theme, pillSurface);
  const flipThreshold = theme.flipThreshold || theme.accent;
  const borderSubtle = theme.borderSubtle || theme.line;
  const borderStrong = theme.borderStrong || theme.line;
  const pillBase = {
    'text-background-color': pillSurface,
    'text-background-opacity': 1,
    'text-background-shape': 'roundrectangle' as const,
    'text-background-padding': '4px',
    'text-margin-y': 0,
  };
  return [
    {
      selector: 'node',
      style: {
        label: 'data(label)',
        shape: 'round-rectangle',
        width: 'data(cardW)' as unknown as number,
        height: 'data(cardH)' as unknown as number,
        'background-color': pillSurface,
        'border-color': borderStrong,
        'border-width': 1,
        color: theme.text,
        'font-family': theme.font,
        'font-size': 13,
        'text-wrap': 'ellipsis',
        'text-max-width': '126px',
        'text-valign': 'center',
        'text-halign': 'center',
      },
    },
    { selector: 'node[tier = "S"]', style: { 'border-width': 2, 'border-color': theme.accent } },
    { selector: 'node[hasDiscrepancy = 1]', style: { 'border-color': tension, 'border-width': 2 } },
    {
      selector: 'node[nearFlip = 1]',
      style: { 'border-color': flipThreshold, 'border-width': 2.2 },
    },
    { selector: 'node[folded = 1]', style: { 'border-width': 3 } },
    { selector: 'node[orphan = 1]', style: { 'border-style': 'dashed' } },
    // Fallback avatar rule (only active when cardReady = 0); superseded by node[cardReady = 1] below.
    {
      selector: 'node[avatar = 1]',
      style: {
        label: 'data(label)',
        'background-opacity': 1,
        'background-color': pillSurface,
        'background-image': 'data(avatarImage)',
        'background-image-crossorigin': 'null' as 'anonymous',
        'background-fit': 'none',
        'background-width': '36px',
        'background-height': '36px',
        'background-position-x': '10px',
        'background-position-y': '50%',
        'text-margin-x': 20,
        'text-max-width': '98px',
        'border-width': 1.5,
      },
    },
    {
      selector: 'node[cardReady = 1]',
      style: {
        label: '',
        'background-opacity': 0,
        'border-width': 0,
        'background-image': 'data(cardImage)',
        'background-fit': 'contain',
        'background-width': '100%',
        'background-height': '100%',
        'background-position-x': '50%',
        'background-position-y': '50%',
        'background-clip': 'none',
        'text-margin-x': 0,
      },
    },
    {
      selector: 'node[cardReady = 1][avatarLayer = 1]',
      style: {
        label: '',
        'background-opacity': 0,
        'border-width': 0,
        'background-image': 'data(cardBgImages)' as unknown as string,
        'background-image-crossorigin': 'data(cardBgCrossOrigins)' as unknown as 'anonymous',
        'background-fit': 'data(cardBgFits)' as unknown as 'contain',
        'background-width': 'data(cardBgWidths)' as unknown as string,
        'background-height': 'data(cardBgHeights)' as unknown as string,
        'background-position-x': 'data(cardBgPosX)' as unknown as string,
        'background-position-y': 'data(cardBgPosY)' as unknown as string,
        'background-clip': 'none',
        'text-margin-x': 0,
      },
    },
    {
      selector: 'edge',
      style: {
        label: 'data(label)',
        'curve-style': 'bezier',
        'control-point-step-size': 108,
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.85,
        width: 1.7,
        'line-color': borderStrong,
        'target-arrow-color': borderStrong,
        color: theme.text,
        'font-family': theme.font,
        'font-size': 12,
        'text-wrap': 'ellipsis',
        'text-max-width': '120px',
        'text-border-width': 1,
        'text-border-color': borderSubtle,
        'text-border-opacity': 0.88,
        ...pillBase,
      },
    },
    { selector: 'edge[uncertain = 1]', style: { 'line-style': 'dashed' } },
    {
      selector: 'edge[trackStyle = "actual_tension"]',
      style: {
        'line-style': 'solid',
        width: 2.2,
        'line-color': tension,
        'target-arrow-color': tension,
        color: tension,
        'text-border-width': 1,
        'text-border-color': tension,
        'text-border-opacity': 0.86,
        'font-weight': 'bold',
        ...pillBase,
      },
    },
    {
      selector: 'edge[trackStyle = "belief_dashed"]',
      style: {
        'line-style': 'dashed',
        width: 1.8,
        'line-color': belief,
        'target-arrow-color': belief,
        color: belief,
        'text-border-width': 1,
        'text-border-color': belief,
        'text-border-opacity': 0.84,
        ...pillBase,
      },
    },
    {
      selector: 'edge[trackStyle = "undercurrent_dotted"]',
      style: {
        'line-style': 'dotted',
        width: 2.2,
        'line-color': undercurrentPalette.line,
        'target-arrow-color': undercurrentPalette.line,
        color: undercurrentPalette.fg,
        'text-border-width': 1,
        'text-border-color': undercurrentPalette.fg,
        'text-border-opacity': 0.88,
        'font-weight': 'bold',
        ...pillBase,
        'text-background-color': undercurrentPalette.bg,
      },
    },
    {
      selector: 'edge[trackStyle = "belief_lag"]',
      style: {
        'line-style': 'dashed',
        width: 1.6,
        opacity: 0.85,
        'line-color': belief,
        'target-arrow-color': belief,
        color: belief,
        'text-border-width': 1,
        'text-border-color': belief,
        'text-border-opacity': 0.84,
        ...pillBase,
      },
    },
    {
      selector: 'edge[parallelCount > 1], edge[curved = 1]',
      style: {
        'curve-style': 'unbundled-bezier',
        'control-point-distances': 'data(cpDist)' as unknown as number[],
        'control-point-weights': 'data(cpWeight)' as unknown as number[],
      },
    },
    {
      selector: 'edge[hasLabelOffset = 1]',
      style: {
        'text-margin-x': 'data(labelOffsetX)' as unknown as number,
        'text-margin-y': 'data(labelOffsetY)' as unknown as number,
      },
    },
    { selector: 'node.is-dimmed', style: { opacity: 0.62 } },
    {
      selector: 'edge.is-dimmed',
      style: { opacity: 0.85, 'line-opacity': 0.78, 'text-opacity': 0.96 },
    },
    { selector: '.is-highlighted', style: { opacity: 1 } },
    { selector: 'edge.is-highlighted', style: { 'line-opacity': 1, 'text-opacity': 1 } },
  ];
}
