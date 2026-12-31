import { describe, expect, it, vi } from 'vitest';
import {
  computeDeterministicGraphLayout,
  computeFitViewport,
  computeOneHopNeighborhood,
  getNodeCardSize,
  GRAPH_FIT_PADDING,
  GRAPH_MAX_ZOOM,
  GRAPH_MIN_ZOOM,
  partitionGraphComponents,
  type LayoutEdgeInput,
  type LayoutNodeInput,
} from '../src/features/characterGraph/engine/graphLayoutEngine';
import {
  buildNodeCardSvgDataUri,
  contrastRatio,
  deriveAvatarTonePair,
  extractInitialChar,
  parseColorToRgb,
} from '../src/features/characterGraph/engine/nodeCardSvg';
import {
  buildCytoscapeStylesheet,
  type CanvasTheme,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';

const SAMPLE_NODES: LayoutNodeInput[] = [
  { id: 'rice', tier: 'S' },
  { id: 'bourbon', tier: 'S' },
  { id: 'aoi', tier: 'A' },
  { id: 'remnant', tier: 'A' },
  { id: 'iso-1', tier: 'C' },
  { id: 'iso-2', tier: 'B' },
  { id: 'iso-3', tier: 'C' },
  { id: 'sec-a', tier: 'B' },
  { id: 'sec-b', tier: 'B' },
];

const SAMPLE_EDGES: LayoutEdgeInput[] = [
  { id: 'e1', from: 'rice', to: 'bourbon' },
  { id: 'e2', from: 'rice', to: 'aoi' },
  { id: 'e3', from: 'bourbon', to: 'remnant' },
  { id: 'e4', from: 'aoi', to: 'remnant' },
  { id: 'e5', from: 'sec-a', to: 'sec-b' },
];

const LIGHT_THEME: CanvasTheme = {
  text: 'rgb(26, 28, 27)',
  mutedText: 'rgb(88, 92, 86)',
  surface: 'rgb(250, 249, 247)',
  cardSurface: 'rgb(255, 255, 255)',
  line: 'rgb(120, 124, 118)',
  borderSubtle: 'rgb(205, 205, 198)',
  borderStrong: 'rgb(165, 166, 158)',
  accent: 'rgb(107, 122, 106)',
  accent2: 'rgb(94, 127, 138)',
  font: 'sans-serif',
  tension: 'rgb(181, 43, 43)',
  belief: 'rgb(29, 86, 153)',
  undercurrent: 'rgb(106, 63, 166)',
  flipThreshold: 'rgb(138, 78, 0)',
};

describe('graphLayoutEngine', () => {
  it('separates 0-edge isolated nodes from connected components sorted by size and tier', () => {
    const part = partitionGraphComponents(SAMPLE_NODES, SAMPLE_EDGES);
    expect(part.connectedComponents).toHaveLength(2);
    expect(part.connectedComponents[0]).toEqual(['aoi', 'bourbon', 'remnant', 'rice']);
    expect(part.connectedComponents[1]).toEqual(['sec-a', 'sec-b']);
    expect(part.isolatedIds).toEqual(['iso-2', 'iso-1', 'iso-3']);
  });

  it('produces strictly deterministic coordinates identical across runs', () => {
    const a = computeDeterministicGraphLayout(SAMPLE_NODES, SAMPLE_EDGES, { showIsolated: false });
    const b = computeDeterministicGraphLayout(SAMPLE_NODES, SAMPLE_EDGES, { showIsolated: false });
    expect(a.positions).toStrictEqual(b.positions);
    expect(a.visibleNodeIds).not.toContain('iso-1');
    expect(a.visibleNodeIds).not.toContain('iso-2');
    expect(a.visibleNodeIds).not.toContain('iso-3');
  });

  it('prevents card overlap within the primary connected component', () => {
    const layout = computeDeterministicGraphLayout(SAMPLE_NODES, SAMPLE_EDGES);
    const ids = layout.primaryComponentIds;
    const nodeTier = new Map(SAMPLE_NODES.map((n) => [n.id, n.tier]));
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const pA = layout.positions[ids[i]];
        const pB = layout.positions[ids[j]];
        const sA = getNodeCardSize(nodeTier.get(ids[i]));
        const sB = getNodeCardSize(nodeTier.get(ids[j]));
        const overlapX = (sA.width + sB.width) / 2 - Math.abs(pA.x - pB.x);
        const overlapY = (sA.height + sB.height) / 2 - Math.abs(pA.y - pB.y);
        expect(overlapX > 0 && overlapY > 0).toBe(false);
      }
    }
  });

  it('places isolated nodes in a docking tray below mainBounds when enabled without altering mainBounds', () => {
    const hidden = computeDeterministicGraphLayout(SAMPLE_NODES, SAMPLE_EDGES, {
      showIsolated: false,
    });
    const shown = computeDeterministicGraphLayout(SAMPLE_NODES, SAMPLE_EDGES, {
      showIsolated: true,
    });
    expect(shown.mainBounds).toStrictEqual(hidden.mainBounds);
    expect(shown.visibleNodeIds).toContain('iso-1');
    expect(shown.positions['iso-1'].y).toBeGreaterThan(hidden.mainBounds!.maxY);
  });

  it('clamps smart-fit viewport zoom inside [0.55, 2.2] with safe padding', () => {
    const hugeBounds = {
      minX: -3000,
      minY: -2000,
      maxX: 3000,
      maxY: 2000,
      width: 6000,
      height: 4000,
    };
    const vpHuge = computeFitViewport(hugeBounds, 900, 600, GRAPH_FIT_PADDING);
    expect(vpHuge.zoom).toBe(GRAPH_MIN_ZOOM);

    const tinyBounds = { minX: -20, minY: -10, maxX: 20, maxY: 10, width: 40, height: 20 };
    const vpTiny = computeFitViewport(tinyBounds, 1200, 800, GRAPH_FIT_PADDING);
    expect(vpTiny.zoom).toBeLessThanOrEqual(GRAPH_MAX_ZOOM);
    expect(vpTiny.zoom).toBeGreaterThanOrEqual(GRAPH_MIN_ZOOM);
  });

  it('computes exact 1-hop neighborhood sets', () => {
    const hood = computeOneHopNeighborhood('rice', SAMPLE_EDGES);
    expect([...hood.nodeIds].sort()).toEqual(['aoi', 'bourbon', 'rice']);
    expect([...hood.edgeIds].sort()).toEqual(['e1', 'e2']);
  });

  it('keeps 4-node connected cluster zoom >= 0.78 in 360px drawer-open viewport with generous label clearance', () => {
    const fourNodes: LayoutNodeInput[] = [
      { id: 'rice', tier: 'S' },
      { id: 'bourbon', tier: 'S' },
      { id: 'aoi', tier: 'A' },
      { id: 'remnant', tier: 'A' },
    ];
    const fourEdges: LayoutEdgeInput[] = [
      { id: 'e1', from: 'bourbon', to: 'rice' },
      { id: 'e2', from: 'rice', to: 'aoi' },
      { id: 'e3', from: 'remnant', to: 'rice' },
      { id: 'e4', from: 'remnant', to: 'aoi' },
    ];
    const layout = computeDeterministicGraphLayout(fourNodes, fourEdges);
    const drawerOpenVp = computeFitViewport(
      layout.mainBounds,
      566,
      648,
      GRAPH_FIT_PADDING,
      GRAPH_MIN_ZOOM,
      GRAPH_MAX_ZOOM,
      84,
    );
    expect(drawerOpenVp.zoom).toBeGreaterThanOrEqual(0.78);
    // Horizontal pair distance clears card width (196px) + full 126px Chinese edge label + >= 40px breathing room
    const dxTop = Math.abs(layout.positions.rice.x - layout.positions.bourbon.x);
    expect(dxTop - getNodeCardSize('S').width).toBeGreaterThanOrEqual(200);
  });
});

describe('nodeCardSvg & cytoscapeStyles R2 visual regressions', () => {
  it('renders 6-char Tier A names like 星屑魔女残响 untruncated and keeps >= 10px gap before badge on long names', () => {
    const sixChar = buildNodeCardSvgDataUri(
      { id: 'char-remnant', label: '星屑魔女残响', orphan: false, tier: 'A', subtitle: '4 条关联' },
      LIGHT_THEME,
    );
    const sixSvg = decodeURIComponent(sixChar.slice('data:image/svg+xml;charset=utf-8,'.length));
    expect(sixSvg).toContain('>星屑魔女残响<');
    expect(sixSvg).toContain('>A<');

    const longName = buildNodeCardSvgDataUri(
      { id: 'char-long', label: '超级无敌长角色名字测试甲乙', orphan: false, tier: 'A' },
      LIGHT_THEME,
    );
    const longSvg = decodeURIComponent(longName.slice('data:image/svg+xml;charset=utf-8,'.length));
    const match = /font-weight="700"[^>]*>([^<]+)</.exec(longSvg);
    expect(match?.[1].endsWith('…')).toBe(true);
    expect(Array.from(match![1]).length).toBeLessThanOrEqual(7);
  });
  it('embeds circular portrait data URI or transparent cutout mask and isolates discrepancy to corner dot without coral border', () => {
    const samplePng = 'data:image/png;base64,iVBORw0KGgo=';
    const withImg = buildNodeCardSvgDataUri(
      {
        id: 'char-rice',
        label: '米浴',
        orphan: false,
        tier: 'S',
        subtitle: '蓝蔷薇',
        hasDiscrepancy: true,
      },
      LIGHT_THEME,
      { selected: false, avatarDataUri: samplePng },
    );
    const svgImg = decodeURIComponent(withImg.slice('data:image/svg+xml;charset=utf-8,'.length));
    expect(svgImg).toContain('clip-path="url(#ac)"');
    expect(svgImg).toContain(samplePng);
    expect(svgImg).toContain('>S<');
    expect(svgImg).toContain('蓝蔷薇');
    // Unselected discrepancy node must NOT paint the whole card border with tension coral
    expect(svgImg).not.toContain(`stroke="${LIGHT_THEME.tension}"`);
    expect(svgImg).toContain(`fill="${LIGHT_THEME.tension}"`);

    const withCutout = buildNodeCardSvgDataUri(
      {
        id: 'char-rice',
        label: '米浴',
        orphan: false,
        tier: 'S',
        subtitle: '蓝蔷薇',
        hasDiscrepancy: true,
      },
      LIGHT_THEME,
      { selected: true, transparentAvatarCutout: true },
    );
    const svgCutout = decodeURIComponent(
      withCutout.slice('data:image/svg+xml;charset=utf-8,'.length),
    );
    expect(svgCutout).toContain('mask="url(#mh)"');
    expect(svgCutout).toContain('stroke-width="3"');
    expect(svgCutout).toContain('stroke-opacity="0.72"');
  });

  it('orders cardReady after avatar fallback, keeps opaque edge pills, high-contrast undercurrent & readable dimmed edges', () => {
    const darkTheme: CanvasTheme = {
      ...LIGHT_THEME,
      text: 'rgb(240, 241, 242)',
      mutedText: 'rgb(168, 174, 182)',
      surface: 'rgb(20, 22, 26)',
      cardSurface: 'rgb(28, 31, 36)',
      undercurrent: 'rgb(198, 166, 247)',
    };
    for (const theme of [LIGHT_THEME, darkTheme]) {
      const sheet = buildCytoscapeStylesheet(theme) as Array<{
        selector: string;
        style: Record<string, unknown>;
      }>;
      const avatarIdx = sheet.findIndex((r) => r.selector === 'node[avatar = 1]');
      const cardIdx = sheet.findIndex((r) => r.selector === 'node[cardReady = 1]');
      const layeredIdx = sheet.findIndex(
        (r) => r.selector === 'node[cardReady = 1][avatarLayer = 1]',
      );
      expect(avatarIdx).toBeGreaterThanOrEqual(0);
      expect(cardIdx).toBeGreaterThan(avatarIdx);
      expect(layeredIdx).toBeGreaterThan(cardIdx);

      const uc = sheet.find(
        (r) => r.selector === 'edge[trackStyle = "undercurrent_dotted"]',
      )!.style;
      expect(uc['text-background-opacity']).toBe(1);
      const fg = parseColorToRgb(String(uc.color))!;
      const bg = parseColorToRgb(String(uc['text-background-color']))!;
      expect(contrastRatio(fg, bg)).toBeGreaterThanOrEqual(4.5);

      const dimmed = sheet.find((r) => r.selector === 'edge.is-dimmed')!.style;
      const baseOp = Number(dimmed.opacity ?? 1);
      expect(baseOp * Number(dimmed['line-opacity'] ?? 1)).toBeGreaterThanOrEqual(0.65);
      expect(baseOp * Number(dimmed['text-opacity'] ?? 1)).toBeGreaterThanOrEqual(0.8);
    }
  });
});

describe('nodeCardSvg', () => {
  it('extracts clean CJK/Latin initials and produces 2x HiDPI SVG without hardcoded hex colors', () => {
    expect(extractInitialChar('米浴')).toBe('米');
    expect(extractInitialChar('  ada lovelace')).toBe('A');
    const uri = buildNodeCardSvgDataUri(
      {
        id: 'char-rice',
        label: '米浴 <主角>',
        orphan: false,
        tier: 'S',
        subtitle: '蓝蔷薇',
        hasActiveClock: true,
      },
      LIGHT_THEME,
      { selected: true },
    );
    expect(uri.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    const svg = decodeURIComponent(uri.slice('data:image/svg+xml;charset=utf-8,'.length));
    expect(svg).toContain('米浴 &lt;主角&gt;');
    expect(svg).toContain('蓝蔷薇');
    expect(svg).toContain('>S<');
    expect(svg).toContain('width="424"');
    expect(svg).not.toMatch(/#[0-9a-f]{3,6}/i);
  });

  it('derives deterministic theme-adapted avatar tones for both light and dark themes', () => {
    const t1 = deriveAvatarTonePair('actor-alpha', LIGHT_THEME);
    const t2 = deriveAvatarTonePair('actor-alpha', LIGHT_THEME);
    expect(t1).toStrictEqual(t2);
    expect(t1.bg).toMatch(/^rgb\(/);
    expect(t1.fg).toMatch(/^rgb\(/);

    const hslUri = buildNodeCardSvgDataUri(
      { id: 'hsl-node', label: 'HSL', orphan: false, tier: 'A' },
      {
        ...LIGHT_THEME,
        text: 'hsl(120, 4%, 12%)',
        surface: 'hsl(40, 20%, 97%)',
        cardSurface: 'hsl(0, 0%, 100%)',
      },
    );
    const hslSvg = decodeURIComponent(hslUri.slice('data:image/svg+xml;charset=utf-8,'.length));
    expect(hslSvg).toContain('flood-color="rgb(');
  });
});

describe('viewport clamping regression', () => {
  it('re-fits safely instead of throwing when a legacy saved viewport has zoom < 0.55', async () => {
    const { mountCytoscape } = await import(
      '../src/features/characterGraph/engine/cytoscapeAdapter'
    );
    const fitSpy = vi.fn();
    let zoomState = 1;
    let panState = { x: 0, y: 0 };
    const elems = new Map<
      string,
      { data: Record<string, unknown>; pos: { x: number; y: number } }
    >();
    const makeEl = (id: string) => ({
      id: () => id,
      empty: () => !elems.has(id),
      data: () => elems.get(id)?.data ?? { id, domainId: '' },
      json: ({ data }: { data: Record<string, unknown> }) => {
        const cur = elems.get(id);
        if (cur) cur.data = { ...cur.data, ...data };
      },
      position: (p?: { x: number; y: number }) => {
        const cur = elems.get(id);
        if (p) {
          if (cur) cur.pos = { ...p };
          return undefined;
        }
        return cur?.pos ?? { x: 0, y: 0 };
      },
      addClass: () => {},
      removeClass: () => {},
      remove: () => {
        elems.delete(id);
      },
    });
    const fakeCy = {
      add: (defs: Array<{ data: Record<string, unknown> }>) => {
        for (const d of defs)
          elems.set(String(d.data.id), { data: { ...d.data }, pos: { x: 0, y: 0 } });
      },
      getElementById: (id: string) => makeEl(id),
      elements: () => ({
        forEach: (fn: (e: ReturnType<typeof makeEl>) => void) => {
          for (const k of [...elems.keys()]) fn(makeEl(k));
        },
      }),
      batch: (fn: () => void) => fn(),
      layout: () => ({ run: () => {}, stop: () => {} }),
      on: () => {},
      off: () => {},
      pan: (p?: { x: number; y: number }) => {
        if (p) {
          panState = { ...p };
          return undefined;
        }
        return { ...panState };
      },
      zoom: (z?: number) => {
        if (typeof z === 'number') {
          zoomState = z;
          return undefined;
        }
        return zoomState;
      },
      fit: fitSpy,
      resize: () => {},
      destroy: () => {},
    };
    const handle = mountCytoscape(
      (() => fakeCy) as unknown as Parameters<typeof mountCytoscape>[0],
      { clientWidth: 0, clientHeight: 0 } as unknown as HTMLElement,
      LIGHT_THEME,
      { selectNode: () => {}, selectEdge: () => {}, moveNode: () => {} },
    );
    expect(() =>
      handle.update(
        { nodes: [{ id: 'a', label: 'A', orphan: false }], edges: [] },
        {},
        { x: 10, y: 20, zoom: 0.25 },
      ),
    ).not.toThrow();
    expect(fitSpy).toHaveBeenCalled();
    handle.destroy();
  });
});
