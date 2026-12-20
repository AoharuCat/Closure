import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Camera2, MapFeature, SpatialObject } from '@closure/shared-contracts/atlas';
import type { RenderItem } from '../src/features/atlas/editorModel';
import { AtlasEditor } from '../src/features/atlas/AtlasEditor';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import {
  paintAtlas,
  truncateAtlasLabel,
  type AtlasPaintColors,
} from '../src/features/atlas/paintAtlas';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

const PALETTE: AtlasPaintColors = {
  background: '#f8fafc',
  line: '#1e293b',
  fill: 'rgba(15, 23, 42, 0.08)',
  accent: '#2563eb',
  text: '#0f172a',
  water: '#38bdf8',
};

interface PaintRecorder {
  ops: string[];
  fillTexts: Array<{ text: string; x: number; y: number; argCount: number; fillStyle: string }>;
  pills: Array<{ x: number; y: number; width: number; height: number }>;
  pillFills: string[];
  context: CanvasRenderingContext2D;
}

function createPaintRecorder(): PaintRecorder {
  const ops: string[] = [];
  const fillTexts: Array<{
    text: string;
    x: number;
    y: number;
    argCount: number;
    fillStyle: string;
  }> = [];
  const pills: Array<{ x: number; y: number; width: number; height: number }> = [];
  const pillFills: string[] = [];
  let pendingPill = false;

  const context = {
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    setTransform: vi.fn(),
    clearRect: vi.fn(() => {
      ops.push('clearRect');
    }),
    fillRect: vi.fn(() => {
      ops.push('fillRect');
    }),
    save: vi.fn(() => {
      ops.push('save');
    }),
    restore: vi.fn(() => {
      ops.push('restore');
    }),
    transform: vi.fn(),
    drawImage: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(() => {
      ops.push('beginPath');
    }),
    moveTo: vi.fn(() => {
      ops.push('moveTo');
    }),
    lineTo: vi.fn(() => {
      ops.push('lineTo');
    }),
    closePath: vi.fn(() => {
      ops.push('closePath');
    }),
    roundRect: vi.fn((x: number, y: number, width: number, height: number) => {
      ops.push('roundRect');
      pills.push({ x, y, width, height });
      pendingPill = true;
    }),
    fill: vi.fn(() => {
      ops.push('fill');
      if (pendingPill) {
        pillFills.push(String(context.fillStyle));
        pendingPill = false;
      }
    }),
    stroke: vi.fn(() => {
      ops.push('stroke');
    }),
    arc: vi.fn(() => {
      ops.push('arc');
    }),
    measureText: vi.fn((text: string) => ({
      width: Array.from(text).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 0x7f ? 12 : 7), 0),
    })),
    fillText: vi.fn(function (...args: [string, number, number, number?]) {
      ops.push(`fillText:${args[0]}`);
      fillTexts.push({
        text: args[0],
        x: args[1],
        y: args[2],
        argCount: args.length,
        fillStyle: String(context.fillStyle),
      });
    }),
  } as unknown as CanvasRenderingContext2D;

  return { ops, fillTexts, pills, pillFills, context };
}

function makeItem(input: {
  id: string;
  label: string;
  kind?: SpatialObject['kind'];
  geometry: RenderItem['geometry'];
  adoption?: SpatialObject['adoption'];
}): RenderItem {
  const feature: MapFeature = {
    featureId: input.id,
    version: 0,
    mapId: 'map-1',
    layerId: 'layer-1',
    objectId: input.id,
    presentation: {},
  };
  const object: SpatialObject | undefined = input.kind
    ? {
        objectId: input.id,
        version: 0,
        title: input.label,
        kind: input.kind,
        domainId: 'domain-1',
        frameId: 'frame-1',
        geometry: input.geometry,
        authored: true,
        adoption: input.adoption ?? 'adopted',
        sourceRefs: [],
      }
    : undefined;
  return {
    feature,
    object,
    geometry: input.geometry,
    label: input.label,
    editable: true,
  };
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('paintAtlas cartographic label collision avoidance & second-pass halo rendering', () => {
  it('truncates overly long unselected labels cleanly with ellipsis without squishing via fillText maxWidth', () => {
    expect(truncateAtlasLabel('旧钟楼（停摆时隙震中）· 已采用', false)).toBe(
      '旧钟楼（停摆时隙震中）· 已采用',
    );
    const longLabel = '圣翠特学园都市北防波堤第七结界观测塔核心枢纽 · 已采用';
    const truncatedUnselected = truncateAtlasLabel(longLabel, false);
    const truncatedSelected = truncateAtlasLabel(longLabel, true);
    expect(Array.from(truncatedUnselected)).toHaveLength(19);
    expect(truncatedUnselected.endsWith('…')).toBe(true);
    expect(truncatedSelected).toBe(longLabel);

    const recorder = createPaintRecorder();
    const camera: Camera2 = { x: 300, y: 220, zoom: 0.38, rotation: 0 };
    paintAtlas(
      recorder.context,
      [
        makeItem({
          id: 'tower',
          label: longLabel,
          kind: 'landmark',
          geometry: { type: 'point', point: { x: 0, y: 0 } },
        }),
      ],
      camera,
      [],
      {},
      [],
      PALETTE,
      900,
      600,
      false,
    );
    expect(recorder.fillTexts).toHaveLength(1);
    expect(recorder.fillTexts[0]!.text).toBe(truncatedUnselected);
    expect(recorder.fillTexts[0]!.argCount).toBe(3);
  });

  it('eliminates 38%-zoom center-map label soup by prioritizing selected > landmarks/regions > minor features and suppressing excess collisions', () => {
    const recorder = createPaintRecorder();
    const camera: Camera2 = { x: 420, y: 300, zoom: 0.38, rotation: 0 };

    // 8 dense features clustered within a few world units at 38% zoom (reproducing dense-cluster screenshot)
    const denseItems: RenderItem[] = [
      makeItem({
        id: 'minor-bench',
        label: '学园中庭北侧石凳巡逻点',
        kind: 'building',
        geometry: { type: 'point', point: { x: 0, y: 0 } },
      }),
      makeItem({
        id: 'minor-gate',
        label: '旧钟楼地下排水暗渠入口',
        kind: 'building',
        geometry: { type: 'point', point: { x: 2, y: 1 } },
      }),
      makeItem({
        id: 'minor-lamp',
        label: '守夜人第三街区路灯桩',
        kind: 'building',
        geometry: { type: 'point', point: { x: -2, y: -1 } },
      }),
      makeItem({
        id: 'clocktower',
        label: '旧钟楼（停摆时隙震中）· 已采用',
        kind: 'landmark',
        geometry: { type: 'point', point: { x: 1, y: 0 } },
      }),
      makeItem({
        id: 'breakwater',
        label: '北防波堤第七结界观测塔',
        kind: 'landmark',
        geometry: { type: 'point', point: { x: 3, y: 2 } },
      }),
      makeItem({
        id: 'campus-ring',
        label: '圣翠特学园主校区环岛',
        kind: 'region',
        geometry: {
          type: 'polygon',
          exterior: [
            { x: -4, y: -4 },
            { x: 4, y: -4 },
            { x: 4, y: 4 },
            { x: -4, y: 4 },
          ],
          holes: [],
        },
      }),
      makeItem({
        id: 'harbor-town',
        label: '圣翠特外港守夜聚落',
        kind: 'settlement',
        geometry: { type: 'point', point: { x: -1, y: 2 } },
      }),
      makeItem({
        id: 'minor-alley',
        label: '旧钟楼西侧狭窄步道连接线',
        kind: 'road',
        geometry: {
          type: 'polyline',
          points: [
            { x: -3, y: 0 },
            { x: 3, y: 0 },
          ],
        },
      }),
    ];

    paintAtlas(recorder.context, denseItems, camera, [], {}, [], PALETTE, 900, 600, false);

    // Every placed pill AABB must be strictly non-overlapping with every other placed pill AABB!
    expect(recorder.pills.length).toBe(recorder.fillTexts.length);
    for (let i = 0; i < recorder.pills.length; i += 1) {
      for (let j = i + 1; j < recorder.pills.length; j += 1) {
        expect(boxesOverlap(recorder.pills[i]!, recorder.pills[j]!)).toBe(false);
      }
    }

    // Major landmarks/regions win priority over minor buildings/polylines even though minor items came first in input order
    const placedTexts = recorder.fillTexts.map((entry) => entry.text);
    expect(placedTexts).toContain('旧钟楼（停摆时隙震中）· 已采用');
    expect(placedTexts.length).toBeLessThan(denseItems.length);

    // Second pass guarantee: all geometry arcs/strokes happen BEFORE any fillText call
    const lastArcIndex = recorder.ops.lastIndexOf('arc');
    const firstTextIndex = recorder.ops.findIndex((op) => op.startsWith('fillText:'));
    expect(lastArcIndex).toBeGreaterThan(-1);
    expect(firstTextIndex).toBeGreaterThan(lastArcIndex);

    // Selecting a previously suppressed minor feature immediately promotes it to priority #1 so its full label is visible!
    const selectedRecorder = createPaintRecorder();
    paintAtlas(
      selectedRecorder.context,
      denseItems,
      camera,
      ['minor-alley'],
      {},
      [],
      PALETTE,
      900,
      600,
      false,
    );
    expect(selectedRecorder.fillTexts.map((entry) => entry.text)).toContain(
      '旧钟楼西侧狭窄步道连接线',
    );
  });

  it('preserves the exact 50% polyline arc-length midpoint anchor for road/river labels', () => {
    const recorder = createPaintRecorder();
    const camera: Camera2 = { x: 100, y: 100, zoom: 1, rotation: 0 };
    // Total length = 60 (vertical) + 140 (horizontal) = 200.
    // Halfway (100 units along polyline) is 40 units along the second segment => world (40, 60) => screen (140, 160).
    // First candidate slot is right-top [+10, -10], so textX = 140 + 10 = 150, textY = 160 - 10 = 150, pillLeft = 150 - 6 = 144.
    paintAtlas(
      recorder.context,
      [
        makeItem({
          id: 'polyline-road',
          label: '守夜大道',
          kind: 'road',
          geometry: {
            type: 'polyline',
            points: [
              { x: 0, y: 0 },
              { x: 0, y: 60 },
              { x: 140, y: 60 },
            ],
          },
        }),
      ],
      camera,
      [],
      {},
      [],
      PALETTE,
      800,
      600,
      false,
    );
    expect(recorder.fillTexts).toHaveLength(1);
    expect(recorder.fillTexts[0]!.x).toBeCloseTo(150, 3);
    expect(recorder.fillTexts[0]!.y).toBeCloseTo(150, 3);
    expect(recorder.pills[0]!.x).toBeCloseTo(144, 3);
  });

  it('wraps and clips long CJK topology card titles strictly inside the dashed/solid card bounds across zoom levels', () => {
    const longTitle = '特雷森学园与旧训练场（东京都府中市中央特雷森学园夜间蚀界相位共振区）';
    for (const zoom of [0.5, 1, 8]) {
      const recorder = createPaintRecorder();
      const rectSpy = vi.fn();
      const clipSpy = vi.fn();
      (recorder.context as unknown as { rect: typeof rectSpy; clip: typeof clipSpy }).rect =
        rectSpy;
      (recorder.context as unknown as { rect: typeof rectSpy; clip: typeof clipSpy }).clip =
        clipSpy;

      const camera: Camera2 = { x: 400, y: 300, zoom, rotation: 0 };
      paintAtlas(
        recorder.context,
        [
          makeItem({
            id: 'teio-campus',
            label: longTitle,
            kind: 'landmark',
            adoption: 'candidate',
            geometry: { type: 'point', point: { x: 0, y: 0 } },
          }),
        ],
        camera,
        [],
        {},
        [],
        PALETTE,
        900,
        600,
        false,
        undefined,
        { viewMode: 'topology' },
      );

      // Card width matches buildCardBox: scale = clamp(sqrt(zoom), 0.68, 1.25), baseWidth = 156
      const scale = Math.max(0.68, Math.min(1.25, Math.sqrt(Math.max(0.2, zoom))));
      const cardWidth = Math.round(156 * scale);
      const cardRight = 400 + cardWidth / 2;
      const maxTextWidth = Math.max(24, cardWidth - 22);

      expect(recorder.fillTexts.length).toBeGreaterThanOrEqual(1);
      expect(recorder.fillTexts.length).toBeLessThanOrEqual(2);
      for (const drawn of recorder.fillTexts) {
        const measuredWidth = recorder.context.measureText(drawn.text).width;
        expect(measuredWidth).toBeLessThanOrEqual(maxTextWidth);
        expect(drawn.x + measuredWidth).toBeLessThanOrEqual(cardRight - 8);
      }
      expect(recorder.fillTexts[recorder.fillTexts.length - 1]!.text.endsWith('…')).toBe(true);
      expect(clipSpy).toHaveBeenCalled();
    }
  });

  it('skips canvas backdrop fillRect when transparentBackdrop is true while keeping pawn initials, route numbers, and label pills opaque', () => {
    const items: RenderItem[] = [
      makeItem({
        id: 'loc-a',
        label: '旧钟楼',
        kind: 'landmark',
        geometry: { type: 'point', point: { x: 0, y: 0 } },
      }),
      makeItem({
        id: 'loc-b',
        label: '北防波堤',
        kind: 'landmark',
        geometry: { type: 'point', point: { x: 180, y: 0 } },
      }),
    ];
    const camera: Camera2 = { x: 260, y: 240, zoom: 1, rotation: 0 };
    const pawns = [
      { id: 'p1', name: '米浴', initial: '米', objectId: 'loc-a', role: 'protagonist' as const },
      { id: 'p2', name: '帝王', initial: '帝', objectId: 'loc-a', role: 'ally' as const },
      { id: 'p3', name: '麦昆', initial: '麦', objectId: 'loc-a', role: 'ally' as const },
      { id: 'p4', name: '波旁', initial: '波', objectId: 'loc-a', role: 'rival' as const },
    ];
    const routes = [{ objectIds: ['loc-a', 'loc-b'], kind: 'route' as const, numbered: true }];

    const opaqueRecorder = createPaintRecorder();
    paintAtlas(
      opaqueRecorder.context,
      items,
      camera,
      [],
      {},
      [],
      PALETTE,
      900,
      600,
      false,
      undefined,
      { pawns, routes },
    );
    expect(opaqueRecorder.ops).toContain('fillRect');

    const transparentRecorder = createPaintRecorder();
    paintAtlas(
      transparentRecorder.context,
      items,
      camera,
      [],
      {},
      [],
      PALETTE,
      900,
      600,
      false,
      undefined,
      { pawns, routes, transparentBackdrop: true },
    );

    // Backdrop fillRect skipped so wallpaper shows cleanly underneath
    expect(transparentRecorder.ops).not.toContain('fillRect');

    // Route waypoint numbers, pawn initials, and overflow "+2" badge stay opaque solid colors
    const routeOne = transparentRecorder.fillTexts.find((entry) => entry.text === '1');
    const routeTwo = transparentRecorder.fillTexts.find((entry) => entry.text === '2');
    const pawnInitial = transparentRecorder.fillTexts.find((entry) => entry.text === '米');
    const overflowBadge = transparentRecorder.fillTexts.find((entry) => entry.text === '+2');
    expect(routeOne?.fillStyle).toBe(PALETTE.background);
    expect(routeTwo?.fillStyle).toBe(PALETTE.background);
    expect(pawnInitial?.fillStyle).toBe(PALETTE.background);
    expect(overflowBadge?.fillStyle).toBe(PALETTE.background);
    for (const style of [
      routeOne?.fillStyle,
      routeTwo?.fillStyle,
      pawnInitial?.fillStyle,
      overflowBadge?.fillStyle,
    ]) {
      expect(style).not.toBe('transparent');
      expect(style).toBeTruthy();
    }

    // Location label pills also stay opaque solid colors (not transparent)
    expect(transparentRecorder.pillFills.length).toBeGreaterThanOrEqual(2);
    for (const fill of transparentRecorder.pillFills) {
      expect(fill).toBe(PALETTE.background);
      expect(fill).not.toBe('transparent');
    }
  });

  it('suppresses duplicate connection duration pills when a nearby route label already displays that duration and avoids overlapping other labels', () => {
    const camera: Camera2 = { x: 200, y: 120, zoom: 1, rotation: 0 };
    const items: RenderItem[] = [
      makeItem({
        id: 'obj-dorm3',
        label: '第三宿舍',
        kind: 'building',
        geometry: { type: 'point', point: { x: 100, y: 300 } },
      }),
      makeItem({
        id: 'obj-greenhouse',
        label: '第三温室',
        kind: 'building',
        geometry: { type: 'point', point: { x: 100, y: 40 } },
      }),
      makeItem({
        id: 'feat-route-dorm-greenhouse',
        label: '紫阳花后廊小径（185m · 步行3分钟）',
        kind: 'road',
        geometry: {
          type: 'polyline',
          points: [
            { x: 100, y: 300 },
            { x: 92, y: 170 },
            { x: 100, y: 40 },
          ],
        },
      }),
      makeItem({
        id: 'obj-tower',
        label: '北防波堤观测塔',
        kind: 'landmark',
        geometry: { type: 'point', point: { x: 340, y: 40 } },
      }),
      makeItem({
        id: 'feat-route-unnamed-dur',
        label: '石板坡道',
        kind: 'road',
        geometry: {
          type: 'polyline',
          points: [
            { x: 100, y: 40 },
            { x: 220, y: 40 },
            { x: 340, y: 40 },
          ],
        },
      }),
    ];
    const recorder = createPaintRecorder();
    paintAtlas(recorder.context, items, camera, [], {}, [], PALETTE, 900, 600, false, undefined, {
      connections: [
        {
          connectionId: 'conn-dorm-greenhouse',
          fromObjectId: 'obj-dorm3',
          toObjectId: 'obj-greenhouse',
          status: 'open',
          direction: 'bidirectional',
          durationLabel: '3 min',
        },
        {
          connectionId: 'conn-greenhouse-tower',
          fromObjectId: 'obj-greenhouse',
          toObjectId: 'obj-tower',
          status: 'open',
          direction: 'bidirectional',
          durationLabel: '6 min',
        },
      ],
    });
    const texts = recorder.fillTexts.map((t) => t.text);
    // Route already embeds "步行3分钟" -> duplicate "3 min" capsule is suppressed cleanly
    expect(texts.some((t) => t.startsWith('紫阳花后廊小径'))).toBe(true);
    expect(texts).not.toContain('3 min');
    // Route without duration ("石板坡道") keeps "6 min", strictly non-overlapping with every pill!
    expect(texts).toContain('6 min');
    expect(texts).toContain('石板坡道');
    for (let i = 0; i < recorder.pills.length; i += 1) {
      for (let j = i + 1; j < recorder.pills.length; j += 1) {
        expect(boxesOverlap(recorder.pills[i]!, recorder.pills[j]!)).toBe(false);
      }
    }
  });
});

describe('World Atlas 6-layer header collapse, on-demand hierarchy add, and Fluent a11y overhaul', () => {
  it('collapses workspace + editor chrome into a single header + single-row canvas toolstrip with accessible Fluent TabList and no duplicate template select', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const workspace = sharedUiWorkspace('atlas-overhaul');
    const chain = sharedUiChain(workspace);

    const { container } = render(
      <ClosureFluentProvider>
        <AtlasEditor
          projectId="atlas-overhaul"
          projectEpoch="epoch-1"
          actorId="author-1"
          port={chain.port}
          locale="zh-CN"
          workspaceMode={{
            value: 'author',
            onSelect: () => {},
            label: '世界图册',
            authoredLabel: '作者当前设计',
            readingLabel: '按范围阅读',
          }}
        />
      </ClosureFluentProvider>,
    );

    await screen.findByRole('button', { name: /^Hall ·/ });

    // 1. Single unified header bar; legacy `.atlas-view-controls` and bottom `<footer>` are gone
    expect(container.querySelectorAll('header.atlas-header')).toHaveLength(1);
    expect(container.querySelector('.atlas-view-controls')).toBeNull();
    expect(container.querySelector('footer.atlas-footer')).toBeNull();
    expect(container.querySelector('.atlas-toolstrip .atlas-toolstrip__stage')).not.toBeNull();

    // 2. Right inspector is an on-demand single-layer AtlasInspectorDrawer (no legacy .atlas-properties / ghost tablist)
    expect(container.querySelector('[role="tablist"][aria-hidden="true"]')).toBeNull();
    expect(container.querySelector('.atlas-properties')).toBeNull();
    expect(container.querySelector('[data-atlas-inspector-drawer="true"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Hall ·/ }));
    const inspectorDrawer = await screen.findByRole('complementary', {
      name: /地点与关联详情|Place and links inspector/i,
    });
    expect(inspectorDrawer.getAttribute('data-atlas-inspector-drawer')).toBe('true');
    const inspectorTabs = inspectorDrawer.querySelector('[role="tablist"]');
    expect(inspectorTabs).not.toBeNull();
    expect(within(inspectorTabs as HTMLElement).getAllByRole('tab')).toHaveLength(3);

    // 3. Exactly ONE template selector (no duplicate `.atlas-template-cards` + `<Select>`)
    expect(container.querySelector('.atlas-template-cards')).toBeNull();
    expect(screen.getAllByLabelText('生成模板')).toHaveLength(1);

    // 4. Left panel inline-add rows are collapsed by default and toggle on demand via '+' buttons + Escape
    const inlineAdds = Array.from(container.querySelectorAll('.atlas-inline-add'));
    expect(inlineAdds).toHaveLength(3);
    expect(
      inlineAdds.every((node) => node.classList.contains('atlas-drawer-body--collapsed')),
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '楼层 +' }));
    expect(inlineAdds[1]!.classList.contains('atlas-drawer-body--collapsed')).toBe(false);
    fireEvent.keyDown(screen.getByLabelText('新楼层名称'), { key: 'Escape' });
    expect(inlineAdds[1]!.classList.contains('atlas-drawer-body--collapsed')).toBe(true);
  });

  it('preserves [data-tour-target="tour-world-atlas"] and clean demoReadOnly showcase mode', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useAppStore.setState({ currentProject: null, resolvedLocale: 'zh-CN' });

    const workspaceView = render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );
    expect(
      workspaceView.container.querySelector('[data-tour-target="tour-world-atlas"]'),
    ).not.toBeNull();
    workspaceView.unmount();

    const chain = sharedUiChain(sharedUiWorkspace('demo-atlas'));
    const demoView = render(
      <ClosureFluentProvider>
        <AtlasEditor
          projectId="demo-atlas"
          projectEpoch="demo-1"
          actorId="demo"
          port={chain.port}
          readOnly
          demoReadOnly
          locale="zh-CN"
        />
      </ClosureFluentProvider>,
    );
    await screen.findByRole('button', { name: /^Hall ·/ });
    expect(demoView.container.querySelector('.atlas-header-actions')).toBeNull();
    expect(demoView.container.querySelector('.atlas-inline-add')).toBeNull();
  });
});
