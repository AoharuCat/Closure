import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAtlasCommand,
  createEmptyAtlas,
  type AtlasWorkspace as Workspace,
  type BaseImagePlacementV1,
  type RepositoryDelivery,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import {
  classifyConnectionStatus,
  pickConnection,
  pickItem,
  projectWorkspaceAtMoment,
  visibleItems,
} from '../src/features/atlas/editorModel';
import { paintAtlas, type AtlasSemanticPaintTokens } from '../src/features/atlas/paintAtlas';
import {
  computeEdgePlacementPositions,
  computeTopologyLayout,
  isTopologyView,
} from '../src/features/atlas/topologyLayout';
import {
  applyBaseImageCornerDrag,
  hitTestBaseImageHandle,
  placementToControlPoints,
  placementToQuad,
  scaleBaseImagePlacement,
} from '../src/features/atlas/baseImageCornerDrag';
import {
  buildBookGrowthDraft,
  detectBookPlacesAndClues,
  filterUnmappedBookPlaces,
} from '../src/features/atlas/AtlasOnboardingGuide';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

const project = {
  projectId: 'atlas-eco-work',
  path: '/private/atlas-eco',
  name: 'Atlas Ecosystem',
  type: 'novel' as const,
};
const session = {
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'eco-author',
  sessionId: 'eco-session',
};

function createRichWorkspace(viewKind: 'region' | 'topology' | 'floor' = 'topology'): Workspace {
  const ws = createEmptyAtlas(project.projectId);
  ws.domains.d1 = {
    domainId: 'd1',
    version: 0,
    title: 'Main World',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: {
      read: true,
      write: true,
      compute: ['geometry', 'route', 'finite-route'],
      generate: ['geography'],
      render: ['plane', 'topology'],
    },
    ruleRefs: [],
  };
  ws.frames.f1 = {
    frameId: 'f1',
    domainId: 'd1',
    version: 0,
    spaceKind: 'schematic',
    unit: null,
    precision: 'schematic',
  };
  ws.maps.m1 = {
    mapId: 'm1',
    domainId: 'd1',
    frameId: 'f1',
    version: 0,
    title: 'City Grid',
    viewKind,
    submapLinks: [],
  };
  ws.layers.l1 = {
    layerId: 'l1',
    mapId: 'm1',
    version: 0,
    title: 'Main Layer',
    order: 0,
    visible: true,
    locked: false,
  };
  ws.objects.hq = {
    objectId: 'hq',
    version: 0,
    title: 'Headquarters',
    kind: 'building',
    domainId: 'd1',
    frameId: 'f1',
    locationId: 'card-hq',
    geometry: { type: 'point', point: { x: 100, y: 100 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    extensions: [
      {
        namespace: 'closure:narrative-spatial',
        schemaVersion: 1,
        payload: {
          controllingFactionId: 'fac-blue',
          controlStatus: 'contested',
          damageSummary: 'North gate breached',
        },
      },
    ],
  };
  ws.objects.vault = {
    objectId: 'vault',
    version: 0,
    title: 'Secret Vault',
    kind: 'room',
    domainId: 'd1',
    frameId: 'f1',
    locationId: 'card-vault',
    geometry: { type: 'point', point: { x: 320, y: 100 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    extensions: [
      {
        namespace: 'closure:spatial-fog',
        schemaVersion: 1,
        payload: {
          defaultVisibility: 'secret_author_only',
          discoveredByCharacterIds: ['char-detective'],
          surfaceFacadeTitle: 'Abandoned Shack',
          linkedPromiseId: 'promise-vault',
        },
      },
    ],
  };
  ws.objects.harbor = {
    objectId: 'harbor',
    version: 0,
    title: 'Harbor Pier',
    kind: 'landmark',
    domainId: 'd1',
    frameId: 'f1',
    locationId: 'card-harbor',
    geometry: { type: 'point', point: { x: 210, y: 240 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  ws.features['feat-hq'] = {
    featureId: 'feat-hq',
    version: 0,
    mapId: 'm1',
    layerId: 'l1',
    objectId: 'hq',
    presentation: {},
  };
  ws.features['feat-vault'] = {
    featureId: 'feat-vault',
    version: 0,
    mapId: 'm1',
    layerId: 'l1',
    objectId: 'vault',
    presentation: {},
  };
  ws.features['feat-harbor'] = {
    featureId: 'feat-harbor',
    version: 0,
    mapId: 'm1',
    layerId: 'l1',
    objectId: 'harbor',
    presentation: {},
  };
  ws.connections.c1 = {
    connectionId: 'c1',
    version: 0,
    from: { objectId: 'hq' },
    destination: { kind: 'object', objectId: 'harbor' },
    direction: 'bidirectional',
    passageKind: 'road',
    condition: { kind: 'constant', value: 'true' },
    duration: { value: 20, unit: 'minutes' },
    sourceRefs: [],
    adoption: 'adopted',
  };
  ws.connections.c2 = {
    connectionId: 'c2',
    version: 0,
    from: { objectId: 'hq' },
    destination: { kind: 'object', objectId: 'vault' },
    direction: 'forward',
    passageKind: 'door',
    condition: { kind: 'constant', value: 'false' },
    sourceRefs: [],
    adoption: 'adopted',
    extensions: [
      {
        namespace: 'closure:spatial-fog',
        schemaVersion: 1,
        payload: {
          defaultVisibility: 'secret_author_only',
          discoveredByCharacterIds: ['char-detective'],
          linkedPromiseId: 'promise-vault',
        },
      },
    ],
  };
  return ws;
}

function setupBridge(initial: Workspace) {
  let workspace = structuredClone(initial);
  let delivery: RepositoryDelivery | undefined;
  const read = () => ({
    session: { ...session },
    workspace: structuredClone(workspace),
    sourceRevision: `src-${workspace.revision}`,
  });
  const settled = (): AtlasAuthorDelivery => ({
    status: 'settled',
    delivery: delivery!,
    native: { conversationId: 'eco-conv', occurrenceKey: 'eco-occ' },
  });
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => read()),
    read: vi.fn(async () => read()),
    execute: vi.fn(async (input) => {
      const req = input.request;
      if (req.kind !== 'edit') throw new Error('Expected edit');
      const result = applyAtlasCommand(workspace, req.command);
      workspace = result.workspace;
      delivery = { receipt: result.receipt, warnings: [] };
      return settled();
    }),
    reconcile: vi.fn(async () => ({ status: 'not-found' as const })),
    query: vi.fn(async () => ({})),
    sceneReadback: vi.fn(async () => {
      throw new Error('Unused');
    }),
    bindingTargets: vi.fn(async () => ({
      sourceRevision: 'src',
      mapRevision: workspace.revision,
      items: [],
      completeness: 'complete' as const,
    })),
    resolveEntry: vi.fn(async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'src',
      mapRevision: workspace.revision,
      status: 'unmapped' as const,
      matches: [],
    })),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { atlas: { ...api } },
  });
  return {
    api,
    get workspace() {
      return workspace;
    },
  };
}

function mockCanvasContext() {
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    transform: vi.fn(),
    drawImage: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    roundRect: vi.fn(),
    clip: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  };
}

const originalGetContext = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => mockCanvasContext(),
  });
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    activePage: 'world_map',
    mainView: 'page',
    worldMapTarget: null,
    worldMapFocusTarget: null,
    atlasReturnOrigin: null,
    creativeFields: {},
    novelChapters: [],
    sceneGraphCommitted: null,
  });
});

afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalGetContext);
});

describe('Wave 8B Atlas Ecosystem Canvas & Live Sandbox', () => {
  it('merges the old 2 siloed tabs and supports ← Back to origin page via panelsSlice', async () => {
    setupBridge(createRichWorkspace('region'));
    useAppStore.setState({ atlasReturnOrigin: { page: 'writing' } });
    render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    const backBtn = await screen.findByRole('button', { name: 'Back to Writing' });
    expect(backBtn).toBeVisible();
    // Live temporal bar dual tabs appear once AtlasEditor finishes its initial read
    expect(await screen.findByRole('tab', { name: 'Design baseline' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Story playback' })).toBeVisible();
    // Old siloed top mode tabs ("Selected reading") are replaced by live unified sandbox
    expect(screen.queryByRole('tab', { name: 'Selected reading' })).toBeNull();

    fireEvent.click(backBtn);
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().atlasReturnOrigin).toBeNull();
  });

  it('projects Dual Fog-of-War across author / reader / character views and lifts fog when promise resolves', async () => {
    const ws = createRichWorkspace('topology');
    const promiseMap = new Map<string, number | undefined>([['promise-vault', 4]]);

    // Author omniscient at Ch 2: sees secret badge, NOT hidden
    const authorProj = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 2,
      horizonMode: 'author',
      promiseRevealOrdinalById: promiseMap,
    });
    expect(authorProj.objectMeta.vault?.fog?.state).toBe('secret-author-badge');
    expect(authorProj.connectionMeta.c2?.hiddenByFog).toBe(false);

    // Reader at Ch 2 (before promise resolves at Ch 4): secret hidden with surface facade title
    const readerEarly = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 2,
      horizonMode: 'reader',
      promiseRevealOrdinalById: promiseMap,
    });
    expect(readerEarly.objectMeta.vault?.fog?.state).toBe('secret-hidden');
    expect(readerEarly.objectMeta.vault?.fog?.facadeTitle).toBe('Abandoned Shack');
    expect(readerEarly.connectionMeta.c2?.hiddenByFog).toBe(true);

    // Reader at Ch 4 (promise resolved): fog lifts automatically!
    const readerLate = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 4,
      horizonMode: 'reader',
      promiseRevealOrdinalById: promiseMap,
    });
    expect(readerLate.objectMeta.vault?.fog).toBeUndefined();
    expect(readerLate.connectionMeta.c2?.hiddenByFog).toBe(false);

    // Character POV at Ch 2: detective knows it, outsider sees facade
    const detectiveProj = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 2,
      horizonMode: 'character',
      viewpointId: 'char-detective',
      promiseRevealOrdinalById: promiseMap,
    });
    expect(detectiveProj.objectMeta.vault?.fog).toBeUndefined();

    const outsiderProj = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 2,
      horizonMode: 'character',
      viewpointId: 'char-outsider',
      promiseRevealOrdinalById: promiseMap,
    });
    expect(outsiderProj.objectMeta.vault?.fog?.state).toBe('secret-hidden');
    expect(outsiderProj.objectMeta.vault?.fog?.facadeTitle).toBe('Abandoned Shack');

    // Also verify interactive AtlasTemporalBar scrubbing inside AtlasWorkspace
    setupBridge(ws);
    useAppStore.setState({
      novelChapters: [
        { id: 'ch1', title: 'Opening', sortOrder: 0, status: 'draft', sections: [] },
        { id: 'ch2', title: 'Clue', sortOrder: 1, status: 'draft', sections: [] },
        { id: 'ch3', title: 'Pursuit', sortOrder: 2, status: 'draft', sections: [] },
        { id: 'ch4', title: 'Reveal', sortOrder: 3, status: 'draft', sections: [] },
      ],
      sceneGraphCommitted: {
        source: { authority: 'test', id: 'sg', revision: '1' },
        promiseRegistry: {
          promises: [{ id: 'promise-vault', status: 'paid_off', resolvedAtOrdinal: 4 }],
        } as never,
      },
    });
    render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    const objectsGroup = await screen.findByRole('group', { name: 'Objects' });
    // Initially in Author mode -> real title visible
    expect(within(objectsGroup).getByRole('button', { name: /^Secret Vault ·/ })).toBeVisible();

    // Switch to Reader Unlocked & scrub to Chapter 2 -> facade title substitutes
    fireEvent.click(screen.getByRole('radio', { name: 'Reader unlocked' }));
    const chapterSelect = screen.getByLabelText('Current moment');
    fireEvent.change(chapterSelect, { target: { value: '2' } });
    expect(within(objectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ })).toBeVisible();

    // Advance to Chapter 4 -> promise resolved, real title returns
    fireEvent.change(chapterSelect, { target: { value: '4' } });
    expect(within(objectsGroup).getByRole('button', { name: /^Secret Vault ·/ })).toBeVisible();
  });

  it('computes deterministic non-overlapping topology layouts and adapts tools for topology mode', async () => {
    const nodes = [
      { objectId: 'n1', title: 'Office', kind: 'building' as const, degree: 2 },
      { objectId: 'n2', title: 'Subway', kind: 'landmark' as const, degree: 1 },
      { objectId: 'n3', title: 'Rooftop', kind: 'room' as const, degree: 2 },
      { objectId: 'n4', title: 'Lab', kind: 'room' as const, degree: 1 },
    ];
    const edges = [
      { connectionId: 'e1', fromObjectId: 'n1', toObjectId: 'n2' },
      { connectionId: 'e2', fromObjectId: 'n1', toObjectId: 'n3' },
      { connectionId: 'e3', fromObjectId: 'n3', toObjectId: 'n4' },
    ];

    for (const algo of ['force', 'grid', 'hierarchy'] as const) {
      const a = computeTopologyLayout(nodes, edges, algo);
      const b = computeTopologyLayout(nodes, edges, algo);
      expect(a).toEqual(b); // Zero randomness
      const pts = Object.values(a);
      expect(pts).toHaveLength(4);
      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          expect(Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y)).toBeGreaterThan(40);
        }
      }
    }

    // Geometry-less topology workspace synthesizes display coords & supports card + connection picking
    const ws = createRichWorkspace('topology');
    delete ws.objects.hq!.geometry;
    delete ws.objects.harbor!.geometry;
    delete ws.objects.vault!.geometry;
    expect(isTopologyView(ws, ws.maps.m1)).toBe(true);
    const rendered = visibleItems(ws, 'm1');
    expect(rendered).toHaveLength(3);
    expect(rendered.every((item) => item.syntheticPosition === true)).toBe(true);

    const camera = { x: 400, y: 300, zoom: 1, rotation: 0 };
    const hqItem = rendered.find((r) => r.object?.objectId === 'hq')!;
    expect(hqItem.geometry.type).toBe('point');
    if (hqItem.geometry.type === 'point') {
      // Hit 55px right of center (inside 156px Mode B card, outside 7px point radius)
      const hit = pickItem(
        rendered,
        { x: camera.x + hqItem.geometry.point.x + 55, y: camera.y + hqItem.geometry.point.y },
        camera,
        'topology',
      );
      expect(hit?.object?.objectId).toBe('hq');
    }

    // Connection picking
    const fullWs = createRichWorkspace('topology');
    const fullItems = visibleItems(fullWs, 'm1');
    const hitConn = pickConnection(
      Object.values(fullWs.connections),
      fullItems,
      { x: camera.x + 155, y: camera.y + 170 },
      camera,
      undefined,
      20,
    );
    expect(hitConn?.connectionId).toBe('c1');
    expect(classifyConnectionStatus(fullWs.connections.c2!, true)).toBe('blocked');

    // UI hides geographic-only tools (Terrain brush / Hole) in topology mode and offers Tidy layout
    setupBridge(fullWs);
    render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );
    expect(await screen.findByRole('button', { name: 'Tidy layout' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Terrain brush' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hole' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add place card' })).toBeVisible();
  });

  it('offers 3-way zero-map onboarding with candidate book-growth preview and unmapped places pill', async () => {
    const emptyWs = createEmptyAtlas(project.projectId);
    const test = setupBridge(emptyWs);
    useAppStore.setState({
      creativeFields: {
        asset_cards: [
          { id: 'loc-academy', type: 'location', name: 'Starlight Academy' },
          { id: 'loc-market', type: 'location', name: 'Night Market' },
        ],
        outline: {
          phases: [
            {
              id: 'p1',
              title: 'Arc 1',
              units: [{ id: 'u1', map_location_refs: ['loc-academy', 'loc-market'] }],
            },
          ],
        },
      },
    });

    const detected = detectBookPlacesAndClues(useAppStore.getState().creativeFields);
    expect(detected.places.map((p) => p.title)).toEqual(['Starlight Academy', 'Night Market']);
    expect(detected.clues).toHaveLength(1);

    const draft = buildBookGrowthDraft({
      workspace: emptyWs,
      starterMode: 'topology',
      detected,
      mapTitle: 'Book Atlas',
      layerTitle: 'Main',
      fallbackPlaceTitles: ['A', 'B', 'C'],
    });
    expect(draft.placeCount).toBe(2);
    expect(draft.clueCount).toBe(1);

    render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    const growBtn = await screen.findByRole('button', {
      name: 'Grow first draft map from places in this book',
    });
    expect(screen.getByRole('button', { name: /New blank place network/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /New blank territory map/ })).toBeVisible();

    // Preview draft without mutating workspace yet
    fireEvent.click(growBtn);
    expect(await screen.findByRole('region', { name: 'First draft preview' })).toBeVisible();
    expect(test.api.execute).not.toHaveBeenCalled();

    // Adopt candidate draft -> commits official map + objects
    fireEvent.click(screen.getByRole('button', { name: 'Adopt as map' }));
    await waitFor(() => expect(test.workspace.revision).toBe(1));
    expect(Object.values(test.workspace.objects)).toHaveLength(2);
    expect(Object.values(test.workspace.objects).every((o) => o.adoption === 'adopted')).toBe(true);

    // Unmapped places pill test: add a new location card not on the map
    const unmapped = filterUnmappedBookPlaces(
      [
        ...detected.places,
        { key: 'loc:loc-tower', title: 'Watchtower', locationId: 'loc-tower', kind: 'building' },
      ],
      test.workspace,
    );
    expect(unmapped.map((u) => u.title)).toEqual(['Watchtower']);
    expect(computeEdgePlacementPositions([{ x: 0, y: 0 }], 2)).toHaveLength(2);
  });

  it('recomputes BaseImagePlacementV1 via 4-corner drag without degenerate collapses', () => {
    const initial: BaseImagePlacementV1 = {
      schemaVersion: 1,
      frameId: 'f1',
      origin: { x: 10, y: 20 },
      xAxis: { x: 200, y: 0 },
      yAxis: { x: 0, y: 100 },
    };
    const camera = { x: 0, y: 0, zoom: 1, rotation: 0 };
    const quad = placementToQuad(initial);
    expect(quad.br).toEqual({ x: 210, y: 120 });

    // Hit test BR handle
    expect(hitTestBaseImageHandle({ x: 210, y: 120 }, initial, camera)).toBe('br');
    // Hit test interior move
    expect(hitTestBaseImageHandle({ x: 110, y: 70 }, initial, camera)).toBe('move');

    // Drag BR corner +50,+40 -> TL stays anchored, axes scale cleanly
    const stretched = applyBaseImageCornerDrag(
      initial,
      'br',
      { x: 210, y: 120 },
      { x: 260, y: 160 },
    );
    expect(stretched.origin).toEqual({ x: 10, y: 20 });
    expect(stretched.xAxis).toEqual({ x: 250, y: 0 });
    expect(stretched.yAxis).toEqual({ x: 0, y: 140 });

    // Drag TL corner +20,+10 -> BR stays anchored!
    const tlDragged = applyBaseImageCornerDrag(initial, 'tl', { x: 10, y: 20 }, { x: 30, y: 30 });
    expect(placementToQuad(tlDragged).br).toEqual(quad.br);

    // Extreme collapse attempt is clamped safely (never singular)
    const collapsed = applyBaseImageCornerDrag(
      initial,
      'br',
      { x: 210, y: 120 },
      { x: -500, y: -500 },
    );
    expect(collapsed.xAxis.x).toBeGreaterThan(0);
    expect(collapsed.yAxis.y).toBeGreaterThan(0);

    // Move & center scale
    const moved = applyBaseImageCornerDrag(initial, 'move', { x: 100, y: 70 }, { x: 130, y: 95 });
    expect(moved.origin).toEqual({ x: 40, y: 45 });

    const scaled = scaleBaseImagePlacement(initial, 1.5);
    expect(placementToQuad(scaled).center).toEqual(quad.center);
    expect(scaled.xAxis.x).toBeCloseTo(300, 4);

    // Control points conversion
    const pts = placementToControlPoints(initial, { width: 800, height: 400 });
    expect(pts[0]).toEqual({ pixel: { x: 0, y: 0 }, plane: { x: 10, y: 20 } });
    expect(pts[1]).toEqual({ pixel: { x: 800, y: 0 }, plane: { x: 210, y: 20 } });
    expect(pts[2]).toEqual({ pixel: { x: 0, y: 400 }, plane: { x: 10, y: 120 } });
  });

  it('paints all Wave 8B semantic overlay channels using --atlas-* tokens with balanced canvas state', () => {
    const ws = createRichWorkspace('topology');
    const items = visibleItems(ws, 'm1');
    const ctx = mockCanvasContext();
    const tokens: AtlasSemanticPaintTokens = {
      canvasBg: 'var(--atlas-canvas-bg)',
      gridStroke: 'var(--atlas-grid-stroke)',
      nodeCardBg: 'var(--atlas-node-card-bg)',
      nodeCardStroke: 'var(--atlas-node-card-stroke)',
      candidateBg: 'var(--atlas-candidate-bg)',
      candidateStroke: 'var(--atlas-candidate-stroke)',
      candidateText: 'var(--atlas-candidate-text)',
      passageOpen: 'var(--atlas-passage-open)',
      passageSecret: 'var(--atlas-passage-secret)',
      passageBlocked: 'var(--atlas-passage-blocked)',
      routeHighlight: 'var(--atlas-route-highlight)',
      routeFootprint: 'var(--atlas-route-footprint)',
      pawnProtagonist: 'var(--atlas-pawn-protagonist)',
      pawnAlly: 'var(--atlas-pawn-ally)',
      pawnRival: 'var(--atlas-pawn-rival)',
      threatBg: 'var(--atlas-threat-bg)',
      threatStroke: 'var(--atlas-threat-stroke)',
      threatText: 'var(--atlas-threat-text)',
      damageBg: 'var(--atlas-damage-bg)',
      damageStroke: 'var(--atlas-damage-stroke)',
      damageText: 'var(--atlas-damage-text)',
      fogFill: 'var(--atlas-fog-fill)',
      fogStroke: 'var(--atlas-fog-stroke)',
      fogHatch: 'var(--atlas-fog-hatch)',
      fogText: 'var(--atlas-fog-text)',
      overrideBg: 'var(--atlas-override-bg)',
      overrideStroke: 'var(--atlas-override-stroke)',
      overrideFg: 'var(--atlas-override-fg)',
      factions: Array.from({ length: 6 }, (_, i) => ({
        fill: `var(--atlas-faction-${i}-fill)`,
        stroke: `var(--atlas-faction-${i}-stroke)`,
      })),
    };

    const proj = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 1,
      horizonMode: 'reader',
    });

    const failure = paintAtlas(
      ctx as unknown as CanvasRenderingContext2D,
      items,
      { x: 40, y: 40, zoom: 1, rotation: 0 },
      ['feat-hq'],
      {},
      [],
      {
        background: 'bg',
        line: 'line',
        text: 'text',
        fill: 'fill',
        accent: 'accent',
        water: 'water',
        tokens,
      },
      900,
      600,
      false,
      undefined,
      {
        viewMode: 'topology',
        connections: [
          {
            connectionId: 'c1',
            fromObjectId: 'hq',
            toObjectId: 'harbor',
            direction: 'bidirectional',
            passageKind: 'road',
            status: 'open',
            durationLabel: '20 minutes',
          },
          {
            connectionId: 'c2',
            fromObjectId: 'hq',
            toObjectId: 'vault',
            direction: 'forward',
            passageKind: 'door',
            status: 'blocked',
            hiddenByFog: false,
          },
        ],
        routes: [
          { objectIds: ['hq', 'harbor'], connectionIds: ['c1'], kind: 'route', numbered: true },
          { objectIds: ['harbor', 'vault'], kind: 'inquiry-preview', numbered: true },
        ],
        pawns: [
          { id: 'p1', name: 'Hero', initial: 'H', objectId: 'hq', role: 'protagonist' },
          { id: 'p2', name: 'Ally1', initial: 'A', objectId: 'hq', role: 'ally' },
          { id: 'p3', name: 'Ally2', initial: 'B', objectId: 'hq', role: 'ally' },
          { id: 'p4', name: 'Ally3', initial: 'C', objectId: 'hq', role: 'ally' },
          { id: 'p5', name: 'Rival', initial: 'R', objectId: 'harbor', role: 'rival' },
        ],
        threats: [{ fromObjectId: 'harbor', toObjectId: 'hq', label: 'Rival approaching' }],
        objectMeta: proj.objectMeta,
        cornerAlign: {
          placement: {
            schemaVersion: 1,
            frameId: 'f1',
            origin: { x: 0, y: 0 },
            xAxis: { x: 400, y: 0 },
            yAxis: { x: 0, y: 300 },
          },
          activeHandle: 'br',
        },
        fogUnknownLabel: 'Unknown Area',
        secretBadgeLabel: 'Secret · Unrevealed',
      },
    );

    expect(failure).toBeUndefined();
    expect(ctx.save.mock.calls.length).toBe(ctx.restore.mock.calls.length);
    const drawnTexts = ctx.fillText.mock.calls.map((c) => String(c[0]));
    expect(drawnTexts.some((txt) => txt.includes('Abandoned Shack'))).toBe(true);
    expect(drawnTexts.some((txt) => txt.includes('+2'))).toBe(true); // 4 pawns on hq -> 2 avatars + "+2" cluster (max 3 badges)
    expect(drawnTexts.some((txt) => txt.includes('Rival approaching'))).toBe(true);
  });

  it('consumes worldMapFocusTarget variants and mounts single-layer right drawer without nested PanelShell', async () => {
    const ws = createRichWorkspace('topology');
    setupBridge(ws);
    useAppStore.getState().focusWorldMap(project.path, {
      kind: 'inquiry-route-preview',
      objectIds: ['hq', 'harbor'],
      label: 'Escape Plan',
    });

    const { container } = render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    await screen.findByText(/Escape Plan/);
    // Focus request consumed & cleared from panelsSlice
    await waitFor(() => expect(useAppStore.getState().worldMapFocusTarget).toBeNull());

    // Single-layer architecture: old nested .atlas-properties wrapper is completely removed
    expect(container.querySelector('.atlas-properties')).toBeNull();
    expect(container.querySelector('.atlas-body.closure-detail-host')).not.toBeNull();

    // Also test system-table-metric focus target
    act(() => {
      useAppStore.getState().focusWorldMap(project.path, {
        kind: 'system-table-metric',
        tableId: 'tbl-garrison',
        metricColumn: 'garrison',
      });
    });
    expect(await screen.findByText(/Projected metric: garrison/)).toBeVisible();
    await waitFor(() => expect(useAppStore.getState().worldMapFocusTarget).toBeNull());

    // Test phase-stage highlight target
    act(() => {
      useAppStore.getState().focusWorldMap(project.path, {
        kind: 'phase-stage',
        phaseId: 'phase-1',
        locationRefs: ['card-hq', 'card-harbor'],
      });
    });
    expect(await screen.findByText(/Highlighted volume stage \(2 places\)/)).toBeVisible();
  });

  it('fails closed on future-chapter secrets when switching baseline to reader/character view (Major-5)', async () => {
    const ws = createRichWorkspace('topology');
    ws.objects.vault!.extensions = [
      {
        namespace: 'closure:spatial-fog',
        schemaVersion: 1,
        payload: {
          defaultVisibility: 'secret_author_only',
          discoveredByCharacterIds: ['char-detective'],
          surfaceFacadeTitle: 'Abandoned Shack',
          readerUnlockedAtOrdinal: 20,
        },
      },
      {
        namespace: 'closure:narrative-spatial',
        schemaVersion: 1,
        payload: {
          controllingFactionId: 'fac-shadow',
          controlStatus: 'occupied',
          damageSummary: 'Hidden armory',
        },
      },
    ];
    ws.connections.c2!.extensions = [
      {
        namespace: 'closure:spatial-fog',
        schemaVersion: 1,
        payload: {
          defaultVisibility: 'secret_author_only',
          discoveredByCharacterIds: ['char-detective'],
          readerUnlockedAtOrdinal: 20,
        },
      },
    ];

    // 1. Pure projection in baseline (asOfChapterOrdinal === undefined) must fail closed for reader & outsider character
    const baselineReader = projectWorkspaceAtMoment(ws, {
      mode: 'baseline',
      asOfChapterOrdinal: undefined,
      horizonMode: 'reader',
    });
    expect(baselineReader.objectMeta.vault?.fog?.state).toBe('secret-hidden');
    expect(baselineReader.objectMeta.vault?.fog?.facadeTitle).toBe('Abandoned Shack');
    expect(baselineReader.objectMeta.vault?.factionId).toBeUndefined();
    expect(baselineReader.objectMeta.vault?.damageState).toBeUndefined();
    expect(baselineReader.connectionMeta.c2?.hiddenByFog).toBe(true);

    const baselineOutsider = projectWorkspaceAtMoment(ws, {
      mode: 'baseline',
      asOfChapterOrdinal: undefined,
      horizonMode: 'character',
      viewpointId: 'char-outsider',
    });
    expect(baselineOutsider.objectMeta.vault?.fog?.state).toBe('secret-hidden');
    expect(baselineOutsider.connectionMeta.c2?.hiddenByFog).toBe(true);

    // Character who explicitly discovered it still sees it; playback at chapter 0 keeps it locked; chapter 20 unlocks it
    const baselineDetective = projectWorkspaceAtMoment(ws, {
      mode: 'baseline',
      asOfChapterOrdinal: undefined,
      horizonMode: 'character',
      viewpointId: 'char-detective',
    });
    expect(baselineDetective.objectMeta.vault?.fog).toBeUndefined();
    expect(baselineDetective.connectionMeta.c2?.hiddenByFog).toBe(false);

    const zeroChapterLocked = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 0,
      horizonMode: 'reader',
    });
    expect(zeroChapterLocked.objectMeta.vault?.fog?.state).toBe('secret-hidden');
    expect(zeroChapterLocked.connectionMeta.c2?.hiddenByFog).toBe(true);

    const unlockedAt20 = projectWorkspaceAtMoment(ws, {
      mode: 'playback',
      asOfChapterOrdinal: 20,
      horizonMode: 'reader',
    });
    expect(unlockedAt20.objectMeta.vault?.fog).toBeUndefined();
    expect(unlockedAt20.connectionMeta.c2?.hiddenByFog).toBe(false);

    // 2. Interactive AtlasWorkspace: switching baseline -> Reader unlocked with activeChapterId = ch5 binds chapter 5 (not fail-open)
    setupBridge(ws);
    useAppStore.setState({
      activeChapterId: 'ch5',
      novelChapters: Array.from({ length: 20 }, (_, i) => ({
        id: `ch${i + 1}`,
        title: `Chapter ${i + 1}`,
        sortOrder: i,
        status: 'draft' as const,
        sections: [],
      })),
      creativeFields: {
        asset_cards: [
          { id: 'char-outsider', type: 'character', name: 'Outsider' },
          { id: 'char-detective', type: 'character', name: 'Detective' },
        ],
      },
    });
    const firstView = render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    const objectsGroup = await screen.findByRole('group', { name: 'Objects' });
    expect(within(objectsGroup).getByRole('button', { name: /^Secret Vault ·/ })).toBeVisible();

    fireEvent.click(screen.getByRole('radio', { name: 'Reader unlocked' }));
    const chapterSelect = screen.getByLabelText('Current moment') as HTMLSelectElement;
    expect(chapterSelect.value).toBe('5');
    expect(within(objectsGroup).queryByRole('button', { name: /^Secret Vault ·/ })).toBeNull();
    expect(within(objectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ })).toBeVisible();

    // Switching back to Design baseline while staying in Reader mode still stays fail-closed
    fireEvent.click(screen.getByRole('tab', { name: 'Design baseline' }));
    expect(within(objectsGroup).queryByRole('button', { name: /^Secret Vault ·/ })).toBeNull();
    expect(within(objectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ })).toBeVisible();

    // Switching baseline -> Character view (auto-selects first character: Outsider) also stays fail-closed at chapter 5
    fireEvent.click(screen.getByRole('radio', { name: 'Character view' }));
    expect(within(objectsGroup).queryByRole('button', { name: /^Secret Vault ·/ })).toBeNull();
    expect(within(objectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ })).toBeVisible();
    firstView.unmount();

    // 3. Zero-chapter project: switching baseline -> Reader / Character keeps future secrets strictly locked (ordinal 0)
    setupBridge(ws);
    useAppStore.setState({
      activeChapterId: null,
      novelChapters: [],
      creativeFields: {
        asset_cards: [{ id: 'char-outsider', type: 'character', name: 'Outsider' }],
      },
    });
    render(
      <ClosureFluentProvider>
        <AtlasWorkspace />
      </ClosureFluentProvider>,
    );

    const zeroObjectsGroup = await screen.findByRole('group', { name: 'Objects' });
    expect(within(zeroObjectsGroup).getByRole('button', { name: /^Secret Vault ·/ })).toBeVisible();

    fireEvent.click(screen.getByRole('radio', { name: 'Reader unlocked' }));
    expect(within(zeroObjectsGroup).queryByRole('button', { name: /^Secret Vault ·/ })).toBeNull();
    expect(
      within(zeroObjectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole('radio', { name: 'Character view' }));
    expect(within(zeroObjectsGroup).queryByRole('button', { name: /^Secret Vault ·/ })).toBeNull();
    expect(
      within(zeroObjectsGroup).getByRole('button', { name: /^Abandoned Shack ·/ }),
    ).toBeVisible();
  });
});
