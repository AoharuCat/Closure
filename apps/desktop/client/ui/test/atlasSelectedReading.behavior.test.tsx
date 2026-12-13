import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AtlasWorkspace as Workspace,
  CollectionName,
  ReadPage,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasContextOptions,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasSelectedRead,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { qualifiedCanvasItems } from '../src/features/atlas/atlasReadingModel';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiWorkspace } from './atlasSharedUiFixture';

// Only the external Main API is substituted. Native context/original proof and
// pixels are NOT claimed by these renderer tests; the real wrapper/store/editor
// and Canvas component run, with jsdom's unavailable 2D context left unavailable.
vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
const project = {
  projectId: '10001',
  path: '/private/selected-reading-a',
  name: 'Reading A',
  type: 'novel' as const,
};
const session = {
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'test-main-author',
  sessionId: 'test-main-session',
};
const proof = {
  authority: 'test-native-evidence',
  id: 'qualified-field',
  revision: 'source-version-7',
};
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
function valuesOf<T>(value: Record<string, T>): T[] {
  return Object.keys(value).map((key) => value[key]!);
}

function bridge() {
  const authored = sharedUiWorkspace(project.projectId);
  authored.objects.hall!.title = 'AUTHOR ONLY FUTURE';
  const qualified: { [C in CollectionName]: Record<string, Workspace[C][string]> } =
    structuredClone(authored);
  qualified.objects.hall!.title = 'Past hall';
  qualified.maps.inn!.title = 'Past inn';
  const horizons: AtlasContextOptions['horizons'] = [
    { id: 'whole-h', kind: 'whole-book-author-plan' },
    {
      id: 'before-h',
      kind: 'before-episode',
      episodeId: 'episode-actual-8',
      chapterId: 'chapter-actual-2',
      ordinal: 17,
      title: 'Before arrival',
    },
    {
      id: 'through-h',
      kind: 'through-published-episode',
      episodeId: 'episode-actual-8',
      chapterId: 'chapter-actual-2',
      ordinal: 17,
      title: 'Published arrival',
    },
  ];
  const choices = (horizonId?: string): AtlasContextOptions => ({
    projectId: project.projectId,
    sourceRevision: 'native-source',
    mapRevision: 0,
    optionsRevision: horizonId ? `options-for-${horizonId}` : 'options-unselected',
    horizons,
    ...(horizonId ? { selectedHorizonId: horizonId } : {}),
    times: horizonId
      ? [
          { id: `unknown-${horizonId}`, kind: 'unknown', reason: 'explicit-unknown-time' },
          {
            id: `actual-${horizonId}`,
            kind: 'actual-ordinal',
            point: '9007199254740993',
            ordinalDomainRef: {
              workId: 'test-work-id',
              domainId: 'actual-domain',
              revision: 'domain-version',
              registrationSource: {
                work: {
                  namespace: 'project',
                  workId: 'test-work-id',
                  registryId: project.projectId,
                },
                domain: 'project-document',
                sourceId: 'project.yaml',
                clock: 'project-document-version',
                revision: 'document-version',
                contentHash: 'test-document-bytes',
              },
            },
          },
        ]
      : [],
    viewpoints: horizonId
      ? [
          { id: `author-${horizonId}`, kind: 'author' },
          { id: `reader-${horizonId}`, kind: 'reader' },
          {
            id: `character-${horizonId}`,
            kind: 'character',
            cardId: 'card-actual-6',
            subjectId: 'subject-actual-91',
            title: 'Mira',
          },
        ]
      : [],
    completeness: 'incomplete',
    diagnostics: [{ code: 'coverage-gap', message: 'Some publications have no accepted time.' }],
    sourceVersions: [proof],
  });
  let selected: AtlasSelectedRead = {
    selectionId: 'test-selection-unset',
    contextRevision: 'unset',
    scope: { projectId: project.projectId },
  };
  let count = 0;
  const qualifiedCalls =
    vi.fn<
      (
        input: AtlasSelectedCall & { collection: CollectionName; limit?: number; cursor?: string },
      ) => void
    >();
  const controls: { objectsGate?: ReturnType<typeof gate>; pagedObjects: boolean } = {
    pagedObjects: false,
  };
  const readQualified = async <K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>> => {
    qualifiedCalls(input);
    const captured = structuredClone(selected);
    if (input.collection === 'objects' && controls.objectsGate) await controls.objectsGate.wait;
    const collection: Record<string, Workspace[K][string]> = qualified[input.collection];
    const values = valuesOf<Workspace[K][string]>(collection);
    const paged = input.collection === 'objects' && controls.pagedObjects;
    const page: ReadPage<Workspace[K][string]> = {
      revision: 0,
      evaluatedScope: captured.scope,
      items: paged ? values.slice(input.cursor ? 1 : 0, input.cursor ? 2 : 1) : values,
      completeness: paged && !input.cursor ? 'incomplete' : 'complete',
      diagnostics: [],
      sourceVersions: [proof],
      ...(paged && !input.cursor ? { nextCursor: 'opaque-native-objects-cursor' } : {}),
    };
    return { selected: captured, page };
  };
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => ({ session, workspace: authored, sourceRevision: 'author-source' })),
    read: vi.fn(async () => ({ session, workspace: authored, sourceRevision: 'author-source' })),
    execute: vi.fn(async () => {
      throw new Error('No write belongs in selected reading');
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async () => ({ status: 'not-found' })),
    query: vi.fn(async () => {
      throw new Error('Raw authored query is not selected reading');
    }),
    sceneReadback: vi.fn(async () => {
      throw new Error('Raw scene readback is not selected reading');
    }),
    bindingTargets: vi.fn<AtlasWorkspaceApi['bindingTargets']>(async () => ({
      sourceRevision: 'source',
      mapRevision: 0,
      items: [],
      completeness: 'complete',
    })),
    resolveEntry: vi.fn(async () => {
      throw new Error('No entry request in this reading test');
    }),
    contextOptions: vi.fn(async (input) => choices(input.horizonId)),
    selectContext: vi.fn(async (input) => {
      selected = {
        selectionId: `test-selection-${++count}`,
        contextRevision: `native-cut-${count}`,
        scope: {
          projectId: project.projectId,
          includePlans: input.selection.includePlans,
          includeCandidates: input.selection.includeCandidates,
        },
      };
      return structuredClone(selected);
    }),
    readQualified,
    queryQualified: vi.fn(async () => ({
      selected: structuredClone(selected),
      value: {
        status: 'unknown',
        completeness: 'incomplete',
        diagnostics: [{ code: 'unresolved-condition', message: 'A passage condition is unknown.' }],
        sourceVersions: [proof],
      },
    })),
    sceneQualified: vi.fn<AtlasWorkspaceApi['sceneQualified']>(async () => ({
      selected: structuredClone(selected),
      scene: {
        revision: 0,
        mapRevision: 0,
        evaluatedScope: selected.scope,
        items: [],
        passages: [],
        unknowns: [],
        usedRefs: [proof],
        characterKnowledge: 'qualified' as const,
        completeness: 'complete' as const,
        diagnostics: [],
        sourceVersions: [proof],
      },
      beliefFields: [],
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
    qualifiedCalls,
    authored,
    qualified,
    choices,
    controls,
    get selected() {
      return selected;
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
async function enterReading() {
  fireEvent.click(await screen.findByRole('button', { name: 'Qualified audit' }));
  await screen.findByRole('option', { name: /Before episode.*Before arrival/ });
}
async function choose(h = 'before-h', time = 'actual', pov = 'reader') {
  fireEvent.change(screen.getByLabelText('Chapter horizon (H)'), { target: { value: h } });
  await screen.findByRole('option', { name: 'actual-domain · point 9007199254740993' });
  fireEvent.change(screen.getByLabelText('Story time (T)'), { target: { value: `${time}-${h}` } });
  fireEvent.change(screen.getByLabelText('Viewpoint (POV)'), { target: { value: `${pov}-${h}` } });
}
async function read() {
  fireEvent.click(screen.getByRole('button', { name: 'Read selected context' }));
  return screen.findByRole('region', { name: 'Qualified atlas reading' });
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'en-US', worldMapTarget: null });
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.unstubAllGlobals();
});

describe('atlas selected reading', () => {
  it('requires explicit H T and POV choices before selecting or reading', async () => {
    const test = bridge();
    mount();
    await enterReading();
    expect(screen.getByLabelText('Chapter horizon (H)')).toHaveValue('');
    expect(screen.getByLabelText('Story time (T)')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Read selected context' })).toBeDisabled();
    expect(test.api.selectContext).not.toHaveBeenCalled();
    expect(test.qualifiedCalls).not.toHaveBeenCalled();
    await choose();
    expect(screen.getByRole('button', { name: 'Read selected context' })).toBeEnabled();
  });

  it('refreshes options for the explicit horizon and preserves actual T as an exact string', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    expect(vi.mocked(test.api.contextOptions).mock.calls.map((call) => call[0].horizonId)).toEqual([
      undefined,
      'before-h',
    ]);
    expect(
      screen.getByRole('option', { name: 'actual-domain · point 9007199254740993' }),
    ).toBeVisible();
    await read();
    expect(vi.mocked(test.api.selectContext).mock.calls[0]![0].selection).toEqual({
      optionsRevision: 'options-for-before-h',
      horizonId: 'before-h',
      timeId: 'actual-before-h',
      viewpointId: 'reader-before-h',
      includePlans: false,
      includeCandidates: false,
    });
  });

  it('shows whole before and through members with actual chapter episode and ordinal labels', async () => {
    bridge();
    mount();
    await enterReading();
    expect(screen.getByRole('option', { name: "Whole book · author's plan" })).toHaveValue(
      'whole-h',
    );
    expect(
      screen.getByRole('option', {
        name: 'Before episode · Before arrival · episode episode-actual-8 · chapter chapter-actual-2 · ordinal 17',
      }),
    ).toHaveValue('before-h');
    expect(
      screen.getByRole('option', {
        name: 'Through published episode · Published arrival · episode episode-actual-8 · chapter chapter-actual-2 · ordinal 17',
      }),
    ).toHaveValue('through-h');
  });

  it('uses the returned character card subject pair and explicit plan candidate toggles', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose('before-h', 'actual', 'character');
    expect(
      screen.getByRole('option', { name: 'Mira · card card-actual-6 · subject subject-actual-91' }),
    ).toHaveValue('character-before-h');
    fireEvent.click(screen.getByLabelText('Include plans'));
    fireEvent.click(screen.getByLabelText('Include candidates'));
    await read();
    expect(vi.mocked(test.api.selectContext).mock.calls[0]![0].selection).toMatchObject({
      viewpointId: 'character-before-h',
      includePlans: true,
      includeCandidates: true,
    });
  });

  it('keeps unknown T explicit instead of selecting a latest or numeric substitute', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose('before-h', 'unknown');
    expect(
      screen.getByRole('option', { name: 'Unknown time · explicit-unknown-time' }),
    ).toHaveValue('unknown-before-h');
    await read();
    expect(vi.mocked(test.api.selectContext).mock.calls[0]![0].selection.timeId).toBe(
      'unknown-before-h',
    );
  });

  it('passes only the Main selection locator to bounded qualified reads with distinct RPC IDs', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    await read();
    const calls = test.qualifiedCalls.mock.calls.map((call) => call[0]);
    expect(calls).toHaveLength(7);
    expect(new Set(calls.map((call) => call.requestId)).size).toBe(7);
    calls.forEach((call) => {
      expect(call).toMatchObject({
        selectionId: test.selected.selectionId,
        sessionId: session.sessionId,
        limit: 100,
      });
      expect(call).not.toHaveProperty('scope');
      expect(call).not.toHaveProperty('context');
    });
    expect(test.api.query).not.toHaveBeenCalled();
    expect(test.api.sceneReadback).not.toHaveBeenCalled();
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('renders the historical canvas only from returned qualified entities', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.change(within(result).getByLabelText('Qualified map'), { target: { value: 'inn' } });
    const list = within(result).getByRole('list', { name: 'Returned objects shown on the map' });
    expect(within(list).getByText('Past hall')).toBeVisible();
    expect(within(result).queryByText('AUTHOR ONLY FUTURE')).toBeNull();
    const page = <T,>(items: T[]): ReadPage<T> => ({
      items,
      revision: 0,
      evaluatedScope: test.selected.scope,
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [proof],
    });
    expect(
      qualifiedCanvasItems(
        {
          maps: page(Object.values(test.qualified.maps)),
          features: page(Object.values(test.qualified.features)),
          layers: page(Object.values(test.qualified.layers)),
          floors: page(Object.values(test.qualified.floors)),
          objects: page([]),
        },
        'inn',
      ),
    ).toEqual([]);
  });

  it('invalidates evidence and resets T POV when the horizon changes', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    await read();
    fireEvent.change(screen.getByLabelText('Chapter horizon (H)'), {
      target: { value: 'through-h' },
    });
    expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull();
    await screen.findByRole('option', { name: 'actual-domain · point 9007199254740993' });
    expect(screen.getByLabelText('Story time (T)')).toHaveValue('');
    expect(screen.getByLabelText('Viewpoint (POV)')).toHaveValue('');
    expect(test.api.selectContext).toHaveBeenCalledTimes(1);
  });

  it('displays actual option completeness diagnostics and source versions without absence claims', async () => {
    bridge();
    mount();
    await enterReading();
    expect(
      screen.getByText('Some publications have no accepted time.', { exact: false }),
    ).toBeVisible();
    expect(
      screen.getByText('test-native-evidence · qualified-field · source-version-7'),
    ).toBeVisible();
    expect(screen.getByText('Coverage: Incomplete')).toBeVisible();
  });

  it('pages qualified entities with the exact returned cursor and stable selected locator', async () => {
    const test = bridge();
    test.controls.pagedObjects = true;
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.click(within(result).getByRole('button', { name: 'Load more Spatial objects' }));
    await waitFor(() =>
      expect(
        test.qualifiedCalls.mock.calls.some(
          (call) => call[0].cursor === 'opaque-native-objects-cursor',
        ),
      ).toBe(true),
    );
    const call = test.qualifiedCalls.mock.calls.find((call) => call[0].cursor)!;
    expect(call[0]).toMatchObject({
      selectionId: test.selected.selectionId,
      collection: 'objects',
      limit: 100,
      cursor: 'opaque-native-objects-cursor',
    });
  });

  it('shows only proven property domain and evidence for a belief without creating its object', async () => {
    const test = bridge();
    vi.mocked(test.api.sceneQualified).mockImplementation(async () => ({
      selected: test.selected,
      scene: {
        revision: 0,
        mapRevision: 0,
        evaluatedScope: test.selected.scope,
        items: [],
        passages: [],
        unknowns: [],
        usedRefs: [proof],
        characterKnowledge: 'qualified',
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [proof],
      },
      beliefFields: [
        {
          target: {
            collection: 'objects',
            id: 'belief-only-object',
            locationId: 'actual-location-9',
          },
          field: { kind: 'property', key: 'doorStatus' },
          value: 'believed locked',
          domain: 'character-belief',
          sourceVersions: [proof],
        },
      ],
    }));
    mount();
    await enterReading();
    await choose('before-h', 'actual', 'character');
    const result = await read();
    fireEvent.click(within(result).getByRole('button', { name: 'Read qualified scene' }));
    const belief = await screen.findByRole('region', { name: 'Proven property belief' });
    expect(
      within(belief).getByText('Location actual-location-9 · property doorStatus'),
    ).toBeVisible();
    expect(within(belief).getByText('Character belief')).toBeVisible();
    expect(within(belief).getByText('"believed locked"')).toBeVisible();
    expect(within(result).queryByRole('option', { name: 'belief-only-object' })).toBeNull();
  });

  it('does not display a property belief without source evidence', async () => {
    const test = bridge();
    vi.mocked(test.api.sceneQualified).mockImplementation(async () => ({
      selected: test.selected,
      scene: {
        revision: 0,
        mapRevision: 0,
        evaluatedScope: test.selected.scope,
        items: [],
        passages: [],
        unknowns: [],
        usedRefs: [],
        characterKnowledge: 'unknown',
        completeness: 'incomplete',
        diagnostics: [],
        sourceVersions: [],
      },
      beliefFields: [
        {
          target: { collection: 'objects', id: 'unproven', locationId: 'location-unproven' },
          field: { kind: 'property', key: 'key' },
          value: 'unproven-value',
          domain: 'character-belief',
          sourceVersions: [],
        },
      ],
    }));
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.click(within(result).getByRole('button', { name: 'Read qualified scene' }));
    await screen.findByRole('region', { name: 'Qualified scene reading' });
    expect(screen.queryByText('"unproven-value"')).toBeNull();
  });

  it('pages scene results only with the qualified scene locator and returned cursor', async () => {
    const test = bridge();
    const implementation = vi.mocked(test.api.sceneQualified).getMockImplementation()!;
    vi.mocked(test.api.sceneQualified).mockImplementationOnce(async (input) => {
      const value = await implementation(input);
      return {
        ...value,
        scene: { ...value.scene, completeness: 'incomplete', nextCursor: 'opaque-scene-page' },
      };
    });
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.click(within(result).getByRole('button', { name: 'Read qualified scene' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Next scene page' }));
    await waitFor(() => expect(test.api.sceneQualified).toHaveBeenCalledTimes(2));
    expect(vi.mocked(test.api.sceneQualified).mock.calls[1]![0]).toMatchObject({
      selectionId: test.selected.selectionId,
      cursor: 'opaque-scene-page',
      limit: 100,
    });
  });

  it('uses qualified route and geometry check methods without raw reference inputs', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.change(within(result).getByLabelText('From'), { target: { value: 'hall' } });
    fireEvent.change(within(result).getByLabelText('To'), { target: { value: 'kitchen' } });
    fireEvent.click(within(result).getByRole('button', { name: 'Query route' }));
    await waitFor(() => expect(test.api.queryQualified).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(within(result).getByRole('button', { name: 'Check geometry' })).toBeEnabled(),
    );
    fireEvent.click(within(result).getByRole('button', { name: 'Check geometry' }));
    await waitFor(() => expect(test.api.queryQualified).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(test.api.queryQualified).mock.calls.map((call) => call[0]);
    expect(calls.map((call) => call.kind)).toEqual(['route', 'check']);
    calls.forEach((call) => {
      expect(call.selectionId).toBe(test.selected.selectionId);
      expect(call).not.toHaveProperty('scope');
    });
    expect(test.api.query).not.toHaveBeenCalled();
    expect(within(result).queryByRole('textbox')).toBeNull();
  });

  it('retains the same dirty author input node through reading unavailable and reconnect', async () => {
    const test = bridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^AUTHOR ONLY FUTURE ·/ }));
    const input = screen.getByLabelText('Place name');
    fireEvent.change(input, { target: { value: 'Keep author draft' } });
    await enterReading();
    expect(input.closest('.atlas-workspace-mode-pane')).toHaveAttribute('hidden');
    await choose();
    await read();
    vi.mocked(test.api.sceneQualified).mockRejectedValueOnce(
      new Error('Selected original unavailable'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Read qualified scene' }));
    await screen.findByRole('button', { name: 'Reconnect atlas' });
    expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await screen.findByRole('option', { name: /Before episode.*Before arrival/ });
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    await waitFor(() => expect(input).toBeEnabled());
    expect(screen.getByLabelText('Place name')).toBe(input);
    expect(input).toHaveValue('Keep author draft');
  });

  it('does not carry selected reading or author drafts across actual project lifetimes', async () => {
    const test = bridge();
    mount();
    await enterReading();
    await choose();
    await read();
    act(() =>
      useAppStore.setState({
        currentProject: { ...project, projectId: '10002', path: '/private/selected-reading-b' },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull(),
    );
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('keeps unknown query diagnostics and incomplete coverage visible', async () => {
    bridge();
    mount();
    await enterReading();
    await choose();
    const result = await read();
    fireEvent.change(within(result).getByLabelText('From'), { target: { value: 'hall' } });
    fireEvent.change(within(result).getByLabelText('To'), { target: { value: 'kitchen' } });
    fireEvent.click(within(result).getByRole('button', { name: 'Query route' }));
    const query = await within(result).findByRole('region', { name: 'Query result' });
    expect(
      within(query).getByText('unresolved-condition: A passage condition is unknown.'),
    ).toBeVisible();
    expect(within(query).getByText('Coverage: Incomplete')).toBeVisible();
  });

  it('cancels exact pending selected RPCs and never resurrects late qualified evidence', async () => {
    const test = bridge();
    test.controls.objectsGate = gate();
    mount();
    await enterReading();
    await choose();
    fireEvent.click(screen.getByRole('button', { name: 'Read selected context' }));
    await waitFor(() => expect(test.qualifiedCalls).toHaveBeenCalledTimes(7));
    const pending = test.qualifiedCalls.mock.calls.find(
      (call) => call[0].collection === 'objects',
    )![0];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel query' }));
    await waitFor(() =>
      expect(
        vi
          .mocked(test.api.cancel)
          .mock.calls.some((call) => call[0].targetRequestId === pending.requestId),
      ).toBe(true),
    );
    await act(async () => test.controls.objectsGate!.release());
    expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull();
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('reveals the retained author view for a real card entry without focusing the historical canvas', async () => {
    const test = bridge();
    vi.mocked(test.api.resolveEntry).mockImplementation(async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'native-source',
      mapRevision: 0,
      status: 'ready',
      matches: [{ mapId: 'inn', objectId: 'hall', featureId: 'view-hall', floorId: 'one' }],
    }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /^AUTHOR ONLY FUTURE ·/ }));
    const input = screen.getByLabelText('Place name');
    fireEvent.change(input, { target: { value: 'Keep draft across native entry' } });
    await enterReading();
    await choose();
    await read();
    act(() =>
      useAppStore
        .getState()
        .openWorldMap(project.path, { kind: 'location-card', assetCardId: 'actual-entry-card' }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Back to live sandbox' })).toBeNull(),
    );
    await waitFor(() => expect(test.api.resolveEntry).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull();
    expect(screen.getByLabelText('Place name')).toBe(input);
    expect(input).toHaveValue('Keep draft across native entry');
    expect(vi.mocked(test.api.resolveEntry).mock.calls[0]![0].target).toEqual({
      kind: 'location-card',
      assetCardId: 'actual-entry-card',
    });
  });
});
