import cytoscape, { type CytoscapeOptions } from 'cytoscape';
import { describe, expect, it, vi } from 'vitest';
import {
  computeParallelEdgeLabelLayout,
  edgeLabelBoxesOverlap,
  mountCytoscape,
  type CanvasEdge,
  type CanvasGraph,
  type CyCore,
  type Point,
} from '../src/features/characterGraph/engine/cytoscapeAdapter';

describe('characterGraph parallel & bidirectional edge label layout', () => {
  it('separates vertical bidirectional A->B and B->A parallel edge labels with zero overlap', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'edge-a-to-b',
        from: 'char-rice-shower',
        to: 'char-mihono-bourbon',
        label: '单向误判 · 暗: 表面疏离实则暗护…',
        uncertain: false,
        trackStyle: 'actual_tension',
      },
      {
        id: 'edge-b-to-a',
        from: 'char-mihono-bourbon',
        to: 'char-rice-shower',
        label: '明: 识破“蓝蔷薇”后仍守约…',
        uncertain: true,
        trackStyle: 'belief_dashed',
      },
    ];
    const positions = new Map<string, Point>([
      ['char-rice-shower', { x: 0, y: 0 }],
      ['char-mihono-bourbon', { x: 0, y: 260 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const ab = layouts.get('edge-a-to-b')!;
    const ba = layouts.get('edge-b-to-a')!;

    expect(ab.parallelCount).toBe(2);
    expect(ba.parallelCount).toBe(2);
    // Curves must bow toward opposite horizontal sides of the centerline (x = 0)
    expect(Math.sign(ab.anchorX)).not.toBe(0);
    expect(Math.sign(ab.anchorX)).toBe(-Math.sign(ba.anchorX));
    // Curve apexes themselves are vertically staggered so labels sit on their own arcs without colliding
    expect(Math.abs(ab.anchorY - ba.anchorY)).toBeGreaterThanOrEqual(38);
    expect(edgeLabelBoxesOverlap(ab.labelBox, ba.labelBox, 10, 12)).toBe(false);
  });

  it('separates vertical same-direction dual-track edges (米浴 ↔ 美浦波旁 actual + belief) cleanly without overlap', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'rel-bourbon-rice::actual',
        selectDomainId: 'rel-bourbon-rice',
        from: 'char-mihono-bourbon',
        to: 'char-rice-shower',
        label: '单向误判 · 暗: 暗中观察并护短…',
        uncertain: false,
        trackStyle: 'actual_tension',
      },
      {
        id: 'rel-bourbon-rice::belief',
        selectDomainId: 'rel-bourbon-rice',
        from: 'char-mihono-bourbon',
        to: 'char-rice-shower',
        label: '明: 识破“蓝蔷薇”的执纪前辈…',
        uncertain: true,
        trackStyle: 'belief_dashed',
      },
      {
        id: 'rel-aoi-rice-1',
        from: 'char-hoshino-aoi',
        to: 'char-rice-shower',
        label: '304室白昼室友·留…',
        uncertain: false,
        trackStyle: 'standard',
      },
      {
        id: 'rel-aoi-rice-2',
        from: 'char-rice-shower',
        to: 'char-hoshino-aoi',
        label: '需要照顾的柔弱园…',
        uncertain: false,
        trackStyle: 'standard',
      },
    ];
    const positions = new Map<string, Point>([
      ['char-rice-shower', { x: 0, y: 0 }],
      ['char-mihono-bourbon', { x: 0, y: 260 }],
      ['char-hoshino-aoi', { x: -320, y: 260 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const actual = layouts.get('rel-bourbon-rice::actual')!;
    const belief = layouts.get('rel-bourbon-rice::belief')!;
    const aoi1 = layouts.get('rel-aoi-rice-1')!;
    const aoi2 = layouts.get('rel-aoi-rice-2')!;

    expect(actual.cpDist).toBe(-belief.cpDist);
    expect(actual.cpWeight).not.toBe(belief.cpWeight);
    expect(actual.anchorX).toBeLessThan(0);
    expect(belief.anchorX).toBeGreaterThan(0);

    // Zero pairwise overlap across ALL four label pills in the scene (with safety padding)
    const boxes = [actual.labelBox, belief.labelBox, aoi1.labelBox, aoi2.labelBox];
    for (let i = 0; i < boxes.length; i += 1) {
      for (let j = i + 1; j < boxes.length; j += 1) {
        expect(edgeLabelBoxesOverlap(boxes[i], boxes[j], 10, 12)).toBe(false);
      }
    }
  });

  it('applies deterministic Y-axis label offset avoidance on very short vertical parallel edges', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'short-1',
        from: 'n1',
        to: 'n2',
        label: '明盟暗敌 · 暗: 表面合作…',
        uncertain: false,
        trackStyle: 'actual_tension',
      },
      {
        id: 'short-2',
        from: 'n2',
        to: 'n1',
        label: '明: 互信盟友关系…',
        uncertain: true,
        trackStyle: 'belief_dashed',
      },
    ];
    // Span between node borders is only 110 - 54 = 56px, too short for curve weight stagger alone
    const positions = new Map<string, Point>([
      ['n1', { x: 0, y: 0 }],
      ['n2', { x: 0, y: 110 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const e1 = layouts.get('short-1')!;
    const e2 = layouts.get('short-2')!;

    expect(e1.hasLabelOffset === 1 || e2.hasLabelOffset === 1).toBe(true);
    expect(edgeLabelBoxesOverlap(e1.labelBox, e2.labelBox, 10, 12)).toBe(false);
  });

  it('separates horizontal bidirectional edges cleanly via opposing curve arcs without unnecessary text offsets', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'h-ab',
        from: 'left',
        to: 'right',
        label: '前辈指导',
        uncertain: false,
        trackStyle: 'standard',
      },
      {
        id: 'h-ba',
        from: 'right',
        to: 'left',
        label: '暗中戒备',
        uncertain: false,
        trackStyle: 'standard',
      },
    ];
    const positions = new Map<string, Point>([
      ['left', { x: 0, y: 0 }],
      ['right', { x: 320, y: 0 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const ab = layouts.get('h-ab')!;
    const ba = layouts.get('h-ba')!;

    expect(Math.sign(ab.anchorY)).toBe(-Math.sign(ba.anchorY));
    expect(ab.cpWeight).toBe(0.5);
    expect(ba.cpWeight).toBe(0.5);
    expect(ab.hasLabelOffset).toBe(0);
    expect(ba.hasLabelOffset).toBe(0);
    expect(edgeLabelBoxesOverlap(ab.labelBox, ba.labelBox, 10, 12)).toBe(false);
  });

  it('wires unbundled-bezier control points and label offsets into real headless Cytoscape', () => {
    let core!: cytoscape.Core;
    const factory = (options: CytoscapeOptions): CyCore => {
      core = cytoscape({ ...options, container: undefined, headless: true, styleEnabled: true });
      return core as unknown as CyCore;
    };

    const handle = mountCytoscape(
      factory,
      {} as HTMLElement,
      {
        text: '#111111',
        surface: '#ffffff',
        cardSurface: '#faf9f7',
        line: '#777777',
        accent: '#222222',
        font: 'sans-serif',
        tension: '#b52b2b',
        belief: '#1d5699',
      },
      { selectNode: vi.fn(), selectEdge: vi.fn(), moveNode: vi.fn() },
    );

    const graph: CanvasGraph = {
      nodes: [
        { id: 'char-rice-shower', label: '米浴', orphan: false },
        { id: 'char-mihono-bourbon', label: '美浦波旁', orphan: false },
      ],
      edges: [
        {
          id: 'rel-1::actual',
          selectDomainId: 'rel-1',
          from: 'char-mihono-bourbon',
          to: 'char-rice-shower',
          label: '单向误判 · 暗: 护短…',
          uncertain: false,
          trackStyle: 'actual_tension',
        },
        {
          id: 'rel-1::belief',
          selectDomainId: 'rel-1',
          from: 'char-mihono-bourbon',
          to: 'char-rice-shower',
          label: '明: 识破“蓝蔷薇”…',
          uncertain: true,
          trackStyle: 'belief_dashed',
        },
      ],
    };

    handle.update(
      graph,
      {
        'char-rice-shower': { x: 0, y: 0 },
        'char-mihono-bourbon': { x: 0, y: 260 },
      },
      undefined,
      false,
    );

    const actualEdge = core.getElementById('edge:rel-1::actual');
    const beliefEdge = core.getElementById('edge:rel-1::belief');
    expect(actualEdge.style('curve-style')).toBe('unbundled-bezier');
    expect(beliefEdge.style('curve-style')).toBe('unbundled-bezier');
    expect(actualEdge.data('cpDist')).toBe(-beliefEdge.data('cpDist'));
    expect(actualEdge.data('cpWeight')).not.toBe(beliefEdge.data('cpWeight'));

    // Move bottom node very close vertically and trigger dragfree -> collision offset activates dynamically
    core.getElementById('node:char-mihono-bourbon').position({ x: 0, y: 105 });
    core.getElementById('node:char-mihono-bourbon').emit('dragfree');
    expect(actualEdge.data('hasLabelOffset') === 1 || beliefEdge.data('hasLabelOffset') === 1).toBe(
      true,
    );
    expect(actualEdge.data('labelOffsetY')).not.toBe(beliefEdge.data('labelOffsetY'));

    handle.destroy();
  });

  it('curves a single edge smoothly outward around a collinear intermediate card while keeping clear edges straight', () => {
    const edges: CanvasEdge[] = [
      {
        id: 'teio-mcqueen',
        from: 'teio',
        to: 'mcqueen',
        label: '赛场宿敌兼挚友',
        uncertain: false,
        trackStyle: 'standard',
      },
      {
        id: 'teio-vespera',
        from: 'teio',
        to: 'vespera',
        label: '终幕书院低阶蚀界',
        uncertain: false,
        trackStyle: 'standard',
      },
      {
        id: 'teio-rudolf',
        from: 'teio',
        to: 'rudolf',
        label: '最憧憬的「皇帝」',
        uncertain: false,
        trackStyle: 'standard',
      },
      {
        id: 'rudolf-mcqueen',
        from: 'rudolf',
        to: 'mcqueen',
        label: '学生会与名门默契',
        uncertain: false,
        trackStyle: 'standard',
      },
    ];
    const positions = new Map<string, Point>([
      ['teio', { x: 300, y: 0 }],
      ['mcqueen', { x: 0, y: 260 }],
      ['vespera', { x: 300, y: 260 }],
      ['rudolf', { x: 600, y: 260 }],
    ]);

    const layouts = computeParallelEdgeLabelLayout(edges, positions);
    const direct1 = layouts.get('teio-mcqueen')!;
    const direct2 = layouts.get('teio-vespera')!;
    const direct3 = layouts.get('teio-rudolf')!;
    const spanning = layouts.get('rudolf-mcqueen')!;

    // Unobstructed edges stay crisp straight lines
    expect(direct1.curved).toBe(0);
    expect(direct1.cpDist).toBe(0);
    expect(direct2.curved).toBe(0);
    expect(direct2.cpDist).toBe(0);
    expect(direct3.curved).toBe(0);
    expect(direct3.cpDist).toBe(0);

    // Spanning edge bows smoothly outward (below Vespera, away from top Teio centroid) with t=0.5 label clear of card
    expect(spanning.parallelCount).toBe(1);
    expect(spanning.curved).toBe(1);
    expect(spanning.cpWeight).toBe(0.5);
    expect(Math.abs(spanning.cpDist)).toBeGreaterThanOrEqual(88);
    expect(spanning.anchorY).toBeGreaterThan(260 + 27 + 12);
    expect(
      edgeLabelBoxesOverlap(
        spanning.labelBox,
        { edgeId: 'vespera-card', x: 300, y: 260, width: 152, height: 54 },
        8,
        8,
      ),
    ).toBe(false);

    // Verify real headless Cytoscape applies unbundled-bezier only to the occluded edge and restores straight on dragfree
    let core!: cytoscape.Core;
    const factory = (options: CytoscapeOptions): CyCore => {
      core = cytoscape({ ...options, container: undefined, headless: true, styleEnabled: true });
      return core as unknown as CyCore;
    };
    const handle = mountCytoscape(
      factory,
      {} as HTMLElement,
      {
        text: '#111111',
        surface: '#ffffff',
        cardSurface: '#faf9f7',
        line: '#777777',
        accent: '#222222',
        font: 'sans-serif',
      },
      { selectNode: vi.fn(), selectEdge: vi.fn(), moveNode: vi.fn() },
    );

    handle.update(
      {
        nodes: [
          { id: 'teio', label: '东海帝皇', orphan: false },
          { id: 'mcqueen', label: '目白麦昆', orphan: false },
          { id: 'vespera', label: '维斯佩拉', orphan: false },
          { id: 'rudolf', label: '鲁道夫象征', orphan: false },
        ],
        edges,
      },
      {
        teio: { x: 300, y: 0 },
        mcqueen: { x: 0, y: 260 },
        vespera: { x: 300, y: 260 },
        rudolf: { x: 600, y: 260 },
      },
      undefined,
      false,
    );

    expect(core.getElementById('edge:teio-mcqueen').style('curve-style')).toBe('bezier');
    expect(core.getElementById('edge:rudolf-mcqueen').style('curve-style')).toBe(
      'unbundled-bezier',
    );
    expect(core.getElementById('edge:rudolf-mcqueen').data('curved')).toBe(1);

    // Move intermediate card out of the segment path -> snaps cleanly back to straight
    core.getElementById('node:vespera').position({ x: 300, y: 120 });
    core.getElementById('node:vespera').emit('dragfree');
    expect(core.getElementById('edge:rudolf-mcqueen').data('curved')).toBe(0);
    expect(core.getElementById('edge:rudolf-mcqueen').data('cpDist')).toBe(0);
    expect(core.getElementById('edge:rudolf-mcqueen').style('curve-style')).toBe('bezier');

    handle.destroy();
  });
});
