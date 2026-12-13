import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyAtlas,
  GEOGRAPHY_GENERATOR_VERSION,
  type GeographyCandidate,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasGenerationDelivery,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

// External Main/preload replies only. No renderer generator, native producer,
// native candidate proof, native adoption or App acceptance is exercised here.
const project = {
  projectId: 'generation-work',
  path: '/private/generation-a',
  name: 'Generation A',
  type: 'novel' as const,
};
const session = {
  sessionId: 'main-generation-slot',
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'main-author',
};
const candidateObject: SpatialObject = {
  objectId: 'harbor',
  version: 0,
  title: 'Candidate Harbor',
  kind: 'settlement',
  domainId: 'plane',
  frameId: 'local',
  geometry: { type: 'point', point: { x: 8, y: 8 } },
  sourceRefs: [],
  adoption: 'candidate',
  authored: false,
};
function bridge() {
  const authored = createEmptyAtlas(project.projectId);
  authored.domains.plane = {
    domainId: 'plane',
    version: 0,
    title: 'Local plane',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: {
      read: true,
      write: true,
      render: ['plane'],
      compute: ['geometry'],
      generate: ['geography'],
    },
    ruleRefs: [],
  };
  authored.frames.local = {
    frameId: 'local',
    version: 0,
    domainId: 'plane',
    spaceKind: 'schematic',
    unit: null,
    precision: 'schematic',
  };
  authored.maps.region = {
    mapId: 'region',
    version: 0,
    title: 'Region map',
    viewKind: 'region',
    domainId: 'plane',
    frameId: 'local',
    submapLinks: [],
  };
  authored.layers.land = {
    layerId: 'land',
    version: 0,
    mapId: 'region',
    title: 'Land',
    order: 0,
    visible: true,
    locked: false,
  };
  for (const [id, title, x] of [
    ['willow', 'Willow', 2],
    ['cedar', 'Cedar', 6],
  ] as const) {
    authored.objects[id] = {
      ...candidateObject,
      objectId: id,
      title,
      geometry: { type: 'point', point: { x, y: 4 } },
      authored: true,
      adoption: 'adopted',
      sourceRefs: [{ authority: 'saved-source', id: `source-${id}`, revision: 'exact-field' }],
    };
    authored.features[`view-${id}`] = {
      featureId: `view-${id}`,
      version: 0,
      mapId: 'region',
      layerId: 'land',
      objectId: id,
      presentation: {},
    };
  }
  authored.objects['saved-terrain'] = {
    ...candidateObject,
    objectId: 'saved-terrain',
    title: 'Saved terrain',
    kind: 'terrain',
    authored: true,
    adoption: 'adopted',
    geometry: {
      type: 'terrain',
      width: 8,
      height: 8,
      cellSize: 1,
      origin: { x: 0, y: 0 },
      values: Array.from({ length: 64 }, () => 0.5),
    },
  };
  authored.features.terrain = {
    featureId: 'terrain',
    version: 0,
    mapId: 'region',
    layerId: 'land',
    objectId: 'saved-terrain',
    presentation: {},
  };
  const candidate: GeographyCandidate = {
    status: 'ready',
    generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
    seed: 'native-seed',
    baseRevision: 0,
    deltas: [
      { op: 'put', collection: 'objects', id: 'harbor', value: candidateObject },
      {
        op: 'put',
        collection: 'features',
        id: 'view-harbor',
        value: {
          featureId: 'view-harbor',
          version: 0,
          mapId: 'region',
          layerId: 'land',
          objectId: 'harbor',
          presentation: {},
        },
      },
    ],
    adoptionDeltas: [],
    preconditions: [],
    stages: ['validate', 'terrain', 'candidate'],
    diagnostics: [],
    coverage: {
      terrain: true,
      water: false,
      rivers: false,
      settlements: true,
      roads: false,
      regions: false,
      physicalScale: 'unknown',
    },
  };
  const native = {
    conversationId: 'external-main-double',
    occurrenceKey: 'external-occurrence-double',
  };
  const generation = (): AtlasGenerationDelivery => ({
    status: 'settled',
    candidateId: 'opaque-native-candidate',
    candidate: structuredClone(candidate),
    native,
  });
  const read = () => ({
    session,
    workspace: structuredClone(authored),
    sourceRevision: `external-source-${authored.revision}`,
  });
  let delivered: AtlasAuthorDelivery | undefined;
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => read()),
    read: vi.fn(async () => read()),
    execute: vi.fn(async () => {
      throw new Error('Generation must not use manual execute');
    }),
    generate: vi.fn(async () => generation()),
    adoptGeneration: vi.fn(async (input) => {
      authored.revision++;
      authored.objects.harbor = { ...candidateObject, adoption: 'adopted', version: 1 };
      authored.features['view-harbor'] = {
        featureId: 'view-harbor',
        version: 1,
        mapId: 'region',
        layerId: 'land',
        objectId: 'harbor',
        presentation: {},
      };
      delivered = {
        status: 'settled',
        delivery: {
          receipt: {
            operationId: input.operationId,
            projectId: authored.projectId,
            status: 'applied',
            baseRevision: input.baseRevision,
            revision: authored.revision,
            changes: [],
            diagnostics: [],
          },
          warnings: [
            { code: 'external-warning', message: 'Native secondary refresh needs attention' },
          ],
        },
        native,
      };
      return delivered;
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async (input) =>
      delivered?.status === 'settled' &&
      delivered.delivery.receipt.operationId === input.operationId
        ? delivered
        : { status: 'not-found' },
    ),
    bindingTargets: vi.fn(async () => ({
      sourceRevision: 'source',
      mapRevision: authored.revision,
      items: [],
      completeness: 'complete' as const,
    })),
    resolveEntry: vi.fn(async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'source',
      mapRevision: authored.revision,
      status: 'unmapped' as const,
      matches: [],
    })),
    query: vi.fn(async () => ({})),
    sceneReadback: vi.fn(async () => {
      throw new Error('No scene reading requested');
    }),
    contextOptions: vi.fn(async () => ({
      projectId: authored.projectId,
      sourceRevision: 'source',
      mapRevision: authored.revision,
      optionsRevision: 'options',
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' as const }],
      times: [],
      viewpoints: [],
      completeness: 'complete' as const,
      diagnostics: [],
      sourceVersions: [],
    })),
    selectContext: vi.fn(async () => {
      throw new Error('No selected reading requested');
    }),
    readQualified: vi.fn(async () => {
      throw new Error('No qualified data requested');
    }),
    queryQualified: vi.fn(async () => {
      throw new Error('No qualified query requested');
    }),
    sceneQualified: vi.fn(async () => {
      throw new Error('No qualified scene requested');
    }),
    saveArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
    savePng: vi.fn(async () => ({ status: 'cancelled' as const })),
    openArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
    chooseBaseImage: vi.fn(async () => ({ status: 'cancelled' as const })),
    readPreviewImage: vi.fn(async () => {
      throw new Error('No image requested');
    }),
    readManagedImage: vi.fn(async () => {
      throw new Error('No managed image requested');
    }),
    discardPreview: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { atlas: { ...api }, agent: { onToolEvent } },
  });
  return {
    api,
    authored,
    candidate,
    generation,
    emit() {
      listeners.forEach((listener) =>
        listener({ type: 'file:changed', projectPath: project.path, path: 'maps/atlas.json' }),
      );
    },
  };
}
function mount() {
  return render(
    <ClosureFluentProvider>
      <AtlasWorkspace />
    </ClosureFluentProvider>,
  );
}
async function ready() {
  return screen.findByLabelText('Generation template');
}
function set(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
async function generate() {
  await ready();
  set('Generation template', 'modern');
  fireEvent.click(screen.getByRole('button', { name: 'Generate candidate' }));
}
async function preview() {
  return screen.findByRole('region', { name: 'Candidate' });
}
async function willowDraft() {
  fireEvent.click(
    within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', {
      name: /^Willow ·/,
    }),
  );
  const input = screen
    .getAllByLabelText('Place name')
    .find((element) => element instanceof HTMLInputElement && element.value === 'Willow')!;
  fireEvent.change(input, { target: { value: 'Retained Willow draft' } });
  return input;
}
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
  localStorage.clear();
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'en-US', worldMapTarget: null });
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('atlas native generation renderer', () => {
  it('requires an explicit template before sending generation', async () => {
    const test = bridge();
    mount();
    await ready();
    expect(screen.getByRole('button', { name: 'Generate candidate' })).toBeDisabled();
    expect(test.api.generate).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Generator version')).toHaveValue(GEOGRAPHY_GENERATOR_VERSION);
  });
  it('sends the visible bounded parameters and local rectangle to the actual fixed API', async () => {
    const test = bridge();
    mount();
    await ready();
    set('Seed', 'Author seed');
    set('Grid width (8–96 cells)', '16');
    set('Grid height (8–96 cells)', '24');
    set('Cell size in frame units', '2');
    set('Field origin X', '1.5');
    set('Generation family ID', 'author-family');
    fireEvent.click(screen.getByLabelText('Regenerate only an explicit rectangle'));
    set('Rectangle minimum X', '3');
    set('Rectangle minimum Y', '2');
    set('Rectangle maximum X', '12');
    set('Rectangle maximum Y', '20');
    await generate();
    await preview();
    const call = vi.mocked(test.api.generate).mock.calls[0]![0];
    expect(call).toEqual({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
      request: {
        kind: 'generate',
        operationId: expect.any(String),
        request: {
          generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
          seed: 'Author seed',
          template: 'modern',
          baseRevision: 0,
          mapId: 'region',
          layerId: 'land',
          domainId: 'plane',
          frameId: 'local',
          idPrefix: 'author-family',
          width: 16,
          height: 24,
          cellSize: 2,
          origin: { x: 1.5, y: 0 },
          waterLevel: 0.35,
          settlementCount: 6,
          riverCount: 3,
          regionCount: 3,
          constraints: [],
          sourceRefs: [],
          regeneration: { bounds: { minX: 3, minY: 2, maxX: 12, maxY: 20 } },
        },
      },
    });
    expect(call.requestId).not.toBe(call.request.operationId);
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('rejects out of bounds dimensions without replacing the author map', async () => {
    const test = bridge();
    mount();
    await ready();
    set('Grid width (8–96 cells)', '97');
    await generate();
    await screen.findByText('Check the values before applying.');
    expect(test.api.generate).not.toHaveBeenCalled();
    expect(test.authored.revision).toBe(0);
  });
  it('sends explicit height and forbidden constraints with their selected strengths', async () => {
    const test = bridge();
    mount();
    await ready();
    set('Height cell X', '3');
    set('Minimum height (0–1)', '0.4');
    fireEvent.click(screen.getByRole('button', { name: 'Add constraint' }));
    expect(screen.getByText('Height cell range · Hard requirement · 3, 0: 0.4–1')).toBeVisible();
    set('Constraint kind', 'forbidden');
    set('Constraint strength', 'preference');
    set('Rectangle maximum X', '4');
    fireEvent.click(screen.getByRole('button', { name: 'Add constraint' }));
    expect(screen.getByText('Forbidden rectangle · Preference · 0, 0 → 4, 1')).toBeVisible();
    await generate();
    await preview();
    const input = vi.mocked(test.api.generate).mock.calls[0]![0].request;
    if (input.kind !== 'generate') throw new Error('Expected normal generation');
    expect(input.request.constraints).toEqual([
      { kind: 'height', strength: 'hard', cellX: 3, cellY: 0, min: 0.4, max: 1 },
      { kind: 'forbidden', strength: 'preference', bounds: { minX: 0, minY: 0, maxX: 4, maxY: 1 } },
    ]);
  });
  it('uses actual saved settlement IDs positions and explicitly included source references', async () => {
    const test = bridge();
    mount();
    await ready();
    set('Constraint kind', 'settlement');
    set('Fixed saved settlement', 'willow');
    fireEvent.click(screen.getByRole('button', { name: 'Add constraint' }));
    expect(screen.getByRole('option', { name: 'Willow · willow' })).toBeInTheDocument();
    expect(
      screen.getByText('Keep a saved settlement position · Hard requirement · Willow (2, 4)'),
    ).toBeVisible();
    set('Constraint kind', 'road');
    set('Road starting settlement', 'willow');
    set('Road destination settlement', 'cedar');
    fireEvent.click(screen.getByRole('button', { name: 'Add constraint' }));
    expect(
      screen.getByText('Connect saved settlements · Hard requirement · willow → cedar'),
    ).toBeVisible();
    fireEvent.click(
      screen.getByLabelText('Include source references from constrained saved settlements'),
    );
    await generate();
    await preview();
    const input = vi.mocked(test.api.generate).mock.calls[0]![0].request;
    if (input.kind !== 'generate') throw new Error('Expected generate');
    expect(input.request.constraints).toEqual([
      {
        kind: 'settlement',
        strength: 'hard',
        objectId: 'willow',
        title: 'Willow',
        at: { x: 2, y: 4 },
      },
      { kind: 'road', strength: 'hard', fromObjectId: 'willow', toObjectId: 'cedar' },
    ]);
    expect(input.request.sourceRefs).toEqual([
      ...test.authored.objects.willow!.sourceRefs,
      ...test.authored.objects.cedar!.sourceRefs,
    ]);
  });
  it('preserves unknown narrative requirements and shows the returned unknown candidate', async () => {
    const test = bridge();
    test.candidate.status = 'unknown';
    test.candidate.diagnostics = [
      { code: 'unknown-constraints', message: 'Exit rule has not been verified' },
    ];
    mount();
    await ready();
    set('Constraint kind', 'unknown');
    set('Unmodelled narrative constraint', 'The northern gate is the only exit');
    fireEvent.click(screen.getByRole('button', { name: 'Add constraint' }));
    await generate();
    expect(
      screen.getByText(
        'Unmodelled narrative constraint · Hard requirement · The northern gate is the only exit',
      ),
    ).toBeVisible();
    const region = await preview();
    expect(within(region).getByText('Candidate includes unverified requirements')).toBeVisible();
    expect(within(region).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    const input = vi.mocked(test.api.generate).mock.calls[0]![0].request;
    if (input.kind !== 'generate') throw new Error('Expected generate');
    expect(input.request.constraints).toEqual([
      { kind: 'unknown', strength: 'hard', description: 'The northern gate is the only exit' },
    ]);
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
  });
  it('shows returned conflict diagnostics without offering adoption', async () => {
    const test = bridge();
    test.candidate.status = 'conflict';
    test.candidate.diagnostics = [{ code: 'locked', message: 'Saved terrain is protected' }];
    mount();
    await generate();
    const region = await preview();
    expect(within(region).getByText('locked: Saved terrain is protected')).toBeVisible();
    expect(within(region).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    expect(test.authored.revision).toBe(0);
  });
  it('shows a native cancelled candidate without inventing an applied receipt', async () => {
    const test = bridge();
    test.candidate.status = 'cancelled';
    test.candidate.deltas = [];
    mount();
    await generate();
    const region = await preview();
    expect(within(region).getByText('Generation cancelled without adoption')).toBeVisible();
    expect(within(region).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    expect(document.querySelector('[data-receipt]')).toBeNull();
  });
  it('shows native unsupported without changing the saved map', async () => {
    const test = bridge();
    test.candidate.status = 'unsupported';
    mount();
    await generate();
    const region = await preview();
    expect(within(region).getByText('Generation is unsupported for this input')).toBeVisible();
    expect(within(region).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    expect(test.authored.objects.harbor).toBeUndefined();
  });
  it('previews returned candidate deltas stages and coverage without saving them', async () => {
    const test = bridge();
    mount();
    await generate();
    const region = await preview();
    expect(
      within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', {
        name: /^Candidate Harbor ·/,
      }),
    ).toBeVisible();
    expect(
      within(region).getByText('2 changes · closure-grid-geography/1 · seed native-seed'),
    ).toBeVisible();
    expect(within(region).getByText('Terrain coverage: Included')).toBeVisible();
    expect(within(region).getByText(/Returned completed stages/)).toHaveTextContent(
      'Validate inputs · Terrain · Candidate',
    );
    fireEvent.click(within(region).getByText('Candidate changes'));
    expect(within(region).getByText('put · objects · harbor')).toBeVisible();
    expect(test.authored.objects.harbor).toBeUndefined();
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('adopts only the native candidate locator then reads back and displays actual warnings', async () => {
    const test = bridge();
    mount();
    await generate();
    fireEvent.click(within(await preview()).getByRole('button', { name: 'Adopt candidate' }));
    await screen.findByText('Native secondary refresh needs attention');
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Candidate' })).toBeNull());
    const call = vi.mocked(test.api.adoptGeneration).mock.calls[0]![0];
    expect(call).toEqual({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
      operationId: expect.any(String),
      candidateId: 'opaque-native-candidate',
      baseRevision: 0,
    });
    expect(call.operationId).not.toBe(
      vi.mocked(test.api.generate).mock.calls[0]![0].request.operationId,
    );
    expect(test.api.execute).not.toHaveBeenCalled();
    expect(test.api.read).toHaveBeenCalledTimes(2);
  });
  it('reconciles an unknown adoption using the original operation without resending adoption', async () => {
    const test = bridge();
    const adopt = vi.mocked(test.api.adoptGeneration).getMockImplementation()!;
    vi.mocked(test.api.adoptGeneration).mockImplementation(async (input) => {
      await adopt(input);
      return {
        status: 'unknown',
        operationId: input.operationId,
        reason: 'Adoption acknowledgement lost',
      };
    });
    mount();
    await generate();
    fireEvent.click(within(await preview()).getByRole('button', { name: 'Adopt candidate' }));
    await screen.findByText('Adoption acknowledgement lost');
    expect(document.querySelector('[data-receipt]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText('Native secondary refresh needs attention');
    expect(vi.mocked(test.api.reconcile).mock.calls[0]![0].operationId).toBe(
      vi.mocked(test.api.adoptGeneration).mock.calls[0]![0].operationId,
    );
    expect(test.api.adoptGeneration).toHaveBeenCalledTimes(1);
  });
  it('retains the exact adoption operation for an explicit retry after not found', async () => {
    const test = bridge();
    vi.mocked(test.api.adoptGeneration).mockImplementationOnce(async (input) => ({
      status: 'unknown',
      operationId: input.operationId,
      reason: 'No adoption confirmation',
    }));
    mount();
    await generate();
    fireEvent.click(within(await preview()).getByRole('button', { name: 'Adopt candidate' }));
    await screen.findByText('No adoption confirmation');
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText(
      'No recorded outcome was found. Retry the original action with the same operation identity.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry last action' }));
    await screen.findByText('Native secondary refresh needs attention');
    const calls = vi.mocked(test.api.adoptGeneration).mock.calls;
    expect(calls[1]![0].operationId).toBe(calls[0]![0].operationId);
    expect(calls[1]![0].candidateId).toBe(calls[0]![0].candidateId);
    expect(calls[1]![0].requestId).not.toBe(calls[0]![0].requestId);
  });
  it('replays unknown generation with the exact operation and payload and a fresh RPC ID', async () => {
    const test = bridge();
    vi.mocked(test.api.generate).mockImplementationOnce(async (input) => ({
      status: 'unknown',
      operationId: input.request.operationId,
      reason: 'Compute confirmation unavailable',
    }));
    mount();
    await generate();
    await screen.findByText('Compute confirmation unavailable');
    expect(screen.getByRole('button', { name: 'Generate candidate' })).toBeDisabled();
    expect(test.api.generate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Check original generation' }));
    await preview();
    const calls = vi.mocked(test.api.generate).mock.calls;
    expect(calls[1]![0].request).toEqual(calls[0]![0].request);
    expect(calls[1]![0].requestId).not.toBe(calls[0]![0].requestId);
    expect(test.api.reconcile).not.toHaveBeenCalled();
  });
  it('retains unknown generation and dirty input through unavailable and reconnect', async () => {
    const test = bridge();
    vi.mocked(test.api.generate).mockRejectedValueOnce(
      new Error('Generation transport unavailable'),
    );
    mount();
    await ready();
    const input = await willowDraft();
    await generate();
    await screen.findByText('Generation transport unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Check original generation' })).toBeEnabled(),
    );
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue('Retained Willow draft');
    fireEvent.click(screen.getByRole('button', { name: 'Check original generation' }));
    await preview();
    expect(vi.mocked(test.api.generate).mock.calls[1]![0].request).toEqual(
      vi.mocked(test.api.generate).mock.calls[0]![0].request,
    );
    expect(input.isConnected).toBe(true);
  });
  it('cancels the actual generation RPC and recovers its native cancelled result by replay', async () => {
    const test = bridge();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(test.api.generate).mockImplementationOnce(async () => {
      await waiting;
      return test.generation();
    });
    mount();
    await generate();
    await screen.findByRole('button', { name: 'Cancel generation' });
    const original = vi.mocked(test.api.generate).mock.calls[0]![0];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel generation' }));
    await waitFor(() =>
      expect(
        vi
          .mocked(test.api.cancel)
          .mock.calls.some(
            ([input]) =>
              input.targetRequestId === original.requestId &&
              input.requestId !== original.requestId,
          ),
      ).toBe(true),
    );
    await act(async () => release());
    expect(screen.queryByRole('region', { name: 'Candidate' })).toBeNull();
    test.candidate.status = 'cancelled';
    test.candidate.deltas = [];
    fireEvent.click(await screen.findByRole('button', { name: 'Check original generation' }));
    expect(
      within(await preview()).getByText('Generation cancelled without adoption'),
    ).toBeVisible();
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
  });
  it('drops late generation after a real project lifetime change', async () => {
    const test = bridge();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(test.api.generate).mockImplementation(async () => {
      await waiting;
      return test.generation();
    });
    mount();
    await generate();
    await screen.findByRole('button', { name: 'Cancel generation' });
    const id = vi.mocked(test.api.generate).mock.calls[0]![0].requestId;
    act(() => useAppStore.setState({ currentProject: null }));
    await waitFor(() =>
      expect(
        vi.mocked(test.api.cancel).mock.calls.some(([input]) => input.targetRequestId === id),
      ).toBe(true),
    );
    await act(async () => release());
    expect(screen.queryByRole('region', { name: 'Candidate' })).toBeNull();
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
  });
  it('marks a candidate stale on same project source events even at the same map revision', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await willowDraft();
    await generate();
    await preview();
    act(() => test.emit());
    await screen.findByText('Candidate uses an older revision. Read latest and generate again.');
    expect(within(await preview()).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    expect(input).toHaveValue('Retained Willow draft');
    expect(input.isConnected).toBe(true);
    expect(test.authored.revision).toBe(0);
  });
  it('sends only the actual saved terrain ID for native rebuild', async () => {
    const test = bridge();
    mount();
    await ready();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', {
        name: /^Saved terrain ·/,
      }),
    );
    set('Grid width (8–96 cells)', '99');
    set('Seed', 'Do not substitute into saved field');
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild geography' }));
    await preview();
    expect(vi.mocked(test.api.generate).mock.calls[0]![0].request).toEqual({
      kind: 'rebuild',
      operationId: expect.any(String),
      terrainObjectId: 'saved-terrain',
    });
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('keeps unsaved geometry out of generation and rebuild', async () => {
    const test = bridge();
    mount();
    await ready();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', {
        name: /^Saved terrain ·/,
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Point' }));
    fireEvent.click(screen.getByRole('button', { name: 'Drawing coordinates' }));
    const geometry = screen.getByLabelText('Drawing coordinates');
    fireEvent.change(geometry, { target: { value: '{ incomplete' } });
    set('Generation template', 'game');
    expect(screen.getByRole('button', { name: 'Generate candidate' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rebuild geography' })).toBeDisabled();
    expect(test.api.generate).not.toHaveBeenCalled();
    expect(geometry).toHaveValue('{ incomplete');
  });
  it('discards only the candidate while retaining the author input and mounted canvas', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await willowDraft(),
      canvas = screen.getByLabelText('Atlas canvas');
    await generate();
    fireEvent.click(within(await preview()).getByRole('button', { name: 'Discard candidate' }));
    expect(screen.queryByRole('region', { name: 'Candidate' })).toBeNull();
    expect(input).toHaveValue('Retained Willow draft');
    expect(input.isConnected).toBe(true);
    expect(screen.getByLabelText('Atlas canvas')).toBe(canvas);
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
  });
  it('keeps author preview and input mounted while selected reading remains separate', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await willowDraft();
    await generate();
    await preview();
    fireEvent.click(screen.getByRole('button', { name: 'Qualified audit' }));
    expect(input.isConnected).toBe(true);
    expect(test.api.readQualified).not.toHaveBeenCalled();
    expect(test.api.adoptGeneration).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    expect(input).toHaveValue('Retained Willow draft');
    expect(await preview()).toBeVisible();
  });
  it('retains a confirmed adoption through failed readback without allowing another adoption', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await willowDraft();
    await generate();
    const region = await preview();
    vi.mocked(test.api.read).mockRejectedValueOnce(new Error('Readback unavailable'));
    fireEvent.click(within(region).getByRole('button', { name: 'Adopt candidate' }));
    await screen.findByRole('button', { name: 'Reconnect atlas' });
    expect(within(region).getByRole('button', { name: 'Adopt candidate' })).toBeDisabled();
    expect(input).toHaveValue('Retained Willow draft');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Candidate' })).toBeNull());
    expect(test.api.adoptGeneration).toHaveBeenCalledTimes(1);
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue('Retained Willow draft');
  });
  it('shows a rejected adoption receipt without discarding or saving the candidate', async () => {
    const test = bridge();
    vi.mocked(test.api.adoptGeneration).mockImplementation(async (input) => ({
      status: 'settled',
      native: { conversationId: 'external-double', occurrenceKey: 'external-rejected' },
      delivery: {
        receipt: {
          operationId: input.operationId,
          projectId: session.projectId,
          status: 'conflict',
          baseRevision: 0,
          revision: 0,
          changes: [],
          diagnostics: [{ code: 'source-changed', message: 'Original generation source changed' }],
        },
        warnings: [],
      },
    }));
    mount();
    await generate();
    fireEvent.click(within(await preview()).getByRole('button', { name: 'Adopt candidate' }));
    await screen.findByText('Original generation source changed');
    expect(await preview()).toBeVisible();
    expect(test.authored.revision).toBe(0);
    expect(test.api.adoptGeneration).toHaveBeenCalledTimes(1);
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('keeps generation unavailable for a transformed frame instead of flattening it', async () => {
    const test = bridge();
    test.authored.frames.local!.transform = {
      schemaVersion: 1,
      translation: ['0', '0', '0'],
      rotation: ['0', '0', '0'],
      scale: ['1', '1', '1'],
    };
    mount();
    await ready();
    set('Generation template', 'game');
    expect(screen.getByRole('button', { name: 'Generate candidate' })).toBeDisabled();
    expect(
      screen.getByText(
        'Choose a region map with an unlocked layer in a static local plane, outside any floor.',
      ),
    ).toBeVisible();
    expect(test.api.generate).not.toHaveBeenCalled();
  });
});
