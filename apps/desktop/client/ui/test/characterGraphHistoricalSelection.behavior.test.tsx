import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
  CharacterGraphElectronAPI,
  GraphReadSelectionOptions,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type { ReadOrdinalDomainRef } from '@closure/shared-contracts';
import type {
  GraphContext,
  GraphControllerRecovery,
  GraphLayout,
  GraphRequest,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import type { GraphCanvasProps } from '../src/features/characterGraph/GraphCanvas';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/features/characterGraph/GraphCanvas', () => ({
  GraphCanvas: ({ callbacks, themeKey }: GraphCanvasProps) => (
    <button data-theme={themeKey} onClick={() => callbacks.moveNode('node-a', { x: 42, y: 91 })}>
      Move test node
    </button>
  ),
}));
const project = {
  projectId: 'work-a',
  name: 'Work A',
  path: '/private/graph-work-a',
  type: 'novel' as const,
};
const context: GraphContext = {
  projectId: project.projectId,
  mode: 'authored',
  horizonRef: 'native-h',
  storyTimeRef: 'native-t',
  povRef: 'native-pov',
  sourceRevision: 'native-source',
  projectionRevision: 'native-projection',
  semanticRevision: 4,
};
const recovery: GraphControllerRecovery = {
  format: 'closure-character-graph-recovery',
  version: 1,
  operations: [],
  layouts: [],
};
const layout: GraphLayout = {
  version: 1,
  projectId: project.projectId,
  revision: 2,
  positions: {},
  hiddenNodeIds: [],
  collapsedNodeIds: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};
const characters: CharacterGraphCharacterChoices = {
  projectId: project.projectId,
  characters: [
    { nodeId: 'node-a', card: { id: 'card-a', name: 'Ada', type: 'character' } },
    { nodeId: 'node-b', card: { id: 'card-b', name: 'Bo', type: 'character' } },
    { nodeId: 'outside-local-query', card: { id: 'card-c', name: 'Cai', type: 'character' } },
  ],
  unmappedCharacters: [{ id: 'unmapped-card', name: 'Dee', type: 'character' }],
};
function bootstrap(c = context): CharacterGraphBootstrap {
  return {
    status: 'available',
    projectId: c.projectId,
    context: c,
    options: {
      horizons: [{ ref: c.horizonRef, value: { kind: 'whole-book-author-plan' } }],
      times: [{ ref: c.storyTimeRef, value: { kind: 'ordinal-bound', ceiling: 7 } }],
      viewpoints: [{ ref: c.povRef, value: { kind: 'author' } }],
    },
  };
}
function result(request: GraphRequest): QualifiedGraphResult {
  const key = graphContextKey(request.context);
  return {
    requestId: request.requestId,
    context: request.context,
    qualification: { kind: 'producer-qualified', contextKey: key },
    scope: { kind: 'local', focusNodeIds: request.focusNodeIds, depth: 1 },
    completeness: 'complete',
    nodes: characters.characters
      .filter((item, index) => index < 2 || request.focusNodeIds.includes(item.nodeId))
      .map((item) => ({
        id: item.nodeId,
        assetCardId: item.card.id,
        label: item.card.name,
        type: 'character',
        aliases: [],
        status: 'available',
        locked: false,
        qualificationKey: key,
      })),
    edges: [
      {
        id: 'authored-edge',
        from: 'node-a',
        to: 'node-b',
        relationType: 'alliance',
        label: 'Native relation',
        locked: false,
        sourceRefs: ['source-native'],
        qualificationKey: key,
        domain: request.context.mode,
        actuality: request.context.mode === 'authored' ? 'established' : 'unknown',
        evidenceState: 'supported',
        evidence: [
          {
            id: 'evidence-native',
            sourceRef: 'source-native',
            sourceRevision: 'revision-native',
            qualificationKey: key,
            role: 'support',
            status: 'current',
            navigationRef: 'native-handle-no-renderer-offset',
            excerpt: 'Actual qualified excerpt',
          },
        ],
      },
    ],
    diagnostics: [],
    work: { visitedNodes: 2, examinedEdges: 1, sourceReads: 1 },
  };
}
function fixture() {
  return {
    characterGraph: {
      readCardTemporalState: vi.fn<CharacterGraphElectronAPI['readCardTemporalState']>(async () => {
        throw new Error('card temporal seam unused by graph workspace fixture');
      }),
      readCharacterGraphSelectionOptions: vi.fn<
        CharacterGraphElectronAPI['readCharacterGraphSelectionOptions']
      >(async (input) => selectionOptions(input.mode, input.horizonId)),
      selectCharacterGraphContext: vi.fn<CharacterGraphElectronAPI['selectCharacterGraphContext']>(
        async (input) => selectedBootstrap(input.mode),
      ),
      bootstrapCharacterGraph: vi.fn<CharacterGraphElectronAPI['bootstrapCharacterGraph']>(
        async () => bootstrap(),
      ),
      resolveCharacterGraphContext: vi.fn<
        CharacterGraphElectronAPI['resolveCharacterGraphContext']
      >(async () => context),
      queryCharacterGraph: vi.fn(async (request: GraphRequest) => result(request)),
      cancelCharacterGraphRead: vi.fn<CharacterGraphElectronAPI['cancelCharacterGraphRead']>(
        async () => {},
      ),
      openCharacterGraphEvidence: vi.fn<CharacterGraphElectronAPI['openCharacterGraphEvidence']>(
        async () => ({ status: 'unavailable' as const }),
      ),
      openCharacterGraphCharacter: vi.fn<CharacterGraphElectronAPI['openCharacterGraphCharacter']>(
        async () => ({ status: 'unavailable' as const }),
      ),
      readCharacterGraphLayout: vi.fn<CharacterGraphElectronAPI['readCharacterGraphLayout']>(
        async () => layout,
      ),
      readCharacterGraphCharacters: vi.fn<
        CharacterGraphElectronAPI['readCharacterGraphCharacters']
      >(async () => characters),
      readCharacterGraphRecovery: vi.fn<CharacterGraphElectronAPI['readCharacterGraphRecovery']>(
        async () => recovery,
      ),
      inspectCharacterGraphMutation: vi.fn<
        CharacterGraphElectronAPI['inspectCharacterGraphMutation']
      >(async () => ({
        projectId: context.projectId,
        semanticRevision: context.semanticRevision,
        fieldLocked: false,
        blockedByLock: false,
        authorized: true,
        targetDomain: 'authored' as const,
      })),
      applyCharacterGraphMutation: vi.fn<CharacterGraphElectronAPI['applyCharacterGraphMutation']>(
        async (request) => ({
          status: 'applied',
          projectId: context.projectId,
          operationId: request.operationId,
          semanticRevision: 5,
          undoToken: 'native-undo-token',
        }),
      ),
      undoCharacterGraphMutation: vi.fn<CharacterGraphElectronAPI['undoCharacterGraphMutation']>(
        async (request) => ({
          status: 'applied',
          projectId: context.projectId,
          operationId: request.operationId,
          semanticRevision: 6,
        }),
      ),
      reconcileCharacterGraphMutation: vi.fn<
        CharacterGraphElectronAPI['reconcileCharacterGraphMutation']
      >(async (request) => ({ ...request, status: 'not-found' })),
      saveCharacterGraphLayout: vi.fn<CharacterGraphElectronAPI['saveCharacterGraphLayout']>(
        async (request) => ({
          status: 'saved',
          projectId: request.projectId,
          operationId: request.operationId,
          layoutRevision: 3,
        }),
      ),
      reconcileCharacterGraphLayout: vi.fn<
        CharacterGraphElectronAPI['reconcileCharacterGraphLayout']
      >(async (request) => ({ ...request, status: 'not-found' })),
      admitCharacterGraphCharacters: vi.fn<
        CharacterGraphElectronAPI['admitCharacterGraphCharacters']
      >(async (request) => ({
        status: 'applied',
        projectId: context.projectId,
        operationId: request.operationId,
        semanticRevision: 5,
      })),
      reconcileCharacterGraphCharacterAdmission: vi.fn<
        CharacterGraphElectronAPI['reconcileCharacterGraphCharacterAdmission']
      >(async (request) => ({ ...request, status: 'not-found' })),
    },
  } satisfies CharacterGraphElectronAPI;
}
type API = ReturnType<typeof fixture>;
function install(api: API) {
  vi.stubGlobal('closureDesktop', api);
}
function mount() {
  return render(
    <ClosureFluentProvider>
      <CharacterGraphWorkspace />
    </ClosureFluentProvider>,
  );
}
function focusCard(id = 'card-a') {
  useAppStore.setState({
    characterGraphTarget: { projectPath: project.path, assetCardId: id, requestId: 1 },
  });
}
const ready = () => screen.findByRole('button', { name: 'Add relationship' });
const refresh = () => screen.getAllByRole('button', { name: 'Refresh' })[0];
const sourceControl = () => screen.getByRole('combobox', { name: 'Relationship source' });
const openView = () => screen.getByRole('button', { name: 'Open selected view' });
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    characterGraphTarget: null,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Transport fixtures implement the frozen nineteen-method contract. They are
// UI composition fixtures, not native context issuance or App acceptance proof.
function selectionOptions(
  mode: 'history' | 'belief',
  horizonId?: string,
): GraphReadSelectionOptions {
  return {
    projectId: project.projectId,
    mode,
    sourceRevision: 'catalog-source-current',
    optionsRevision: `catalog-${mode}-${horizonId ?? 'unselected'}`,
    horizons: [
      {
        id: 'h-choice-a',
        episodeId: 'episode-a',
        chapterId: 'chapter-a',
        ordinal: 4,
        boundary: 'before-episode',
      },
      {
        id: 'h-choice-b',
        episodeId: 'episode-b',
        chapterId: 'chapter-b',
        ordinal: 9,
        boundary: 'before-episode',
      },
    ],
    ...(horizonId ? { selectedHorizonId: horizonId } : {}),
    times: horizonId
      ? [
          {
            id: `${horizonId}-record`,
            kind: 'legacy-record-order',
            ceiling: horizonId === 'h-choice-a' ? 7 : 12,
          },
        ]
      : [],
    viewpoints:
      mode === 'history'
        ? [{ id: 'reader-choice', kind: 'reader' }]
        : [
            {
              id: 'own-character-choice',
              kind: 'character',
              cardId: 'card-a',
              subjectId: 'subject-a',
            },
          ],
    actualStoryTime: {
      status: 'unavailable',
      reason: 'qualified-relation-actual-time-producer-unavailable',
    },
    unavailable: horizonId ? [] : [{ axis: 'horizon', reason: 'selection-horizon-required' }],
  };
}
function selectedBootstrap(mode: 'history' | 'belief'): CharacterGraphBootstrap {
  const c: GraphContext = {
    ...context,
    mode,
    horizonRef: `${mode}-issued-h`,
    storyTimeRef: `${mode}-issued-t`,
    povRef: `${mode}-issued-pov`,
    sourceRevision: 'selected-source-not-options-revision',
    projectionRevision: `${mode}-exact-native-original`,
  };
  return {
    status: 'available',
    projectId: c.projectId,
    context: c,
    options: {
      horizons: [
        {
          ref: c.horizonRef,
          value: { kind: 'chapter-bounded', targetOrdinal: 4, includeTargetPreEdit: false },
        },
      ],
      times: [{ ref: c.storyTimeRef, value: { kind: 'ordinal-bound', ceiling: 7 } }],
      viewpoints: [
        {
          ref: c.povRef,
          value:
            mode === 'history'
              ? { kind: 'reader' }
              : { kind: 'character', cardId: 'card-a', subjectId: 'subject-a' },
        },
      ],
    },
  };
}
async function authored(api: API) {
  install(api);
  focusCard();
  mount();
  await ready();
}
async function choose(mode: 'history' | 'belief', horizon = 'h-choice-a') {
  fireEvent.change(sourceControl(), { target: { value: mode } });
  await screen.findByRole('option', { name: 'Before chapter 4 (chapter-a)' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Reading horizon H' }), {
    target: { value: horizon },
  });
  await screen.findByRole('option', {
    name: horizon === 'h-choice-a' ? 'Records through 7' : 'Records through 12',
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Source record order' }), {
    target: { value: `${horizon}-record` },
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Viewpoint POV' }), {
    target: { value: mode === 'history' ? 'reader-choice' : 'own-character-choice' },
  });
}
async function selected(api: API, mode: 'history' | 'belief' = 'history') {
  await choose(mode);
  fireEvent.click(openView());
  await waitFor(() =>
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ mode }) }),
    ),
  );
  await screen.findByRole('button', { name: /Native relation/ });
}

// Actual-time transport members remain display data. Only their native IDs and
// revisions cross select-context; these fixtures do not issue native authority.
const actualPoint = '9007199254740993123456';
const actualDomain: ReadOrdinalDomainRef = {
  workId: project.projectId,
  domainId: 'native-domain',
  revision: 'domain-revision',
  registrationSource: {
    work: { namespace: 'project', workId: project.projectId, registryId: '12345' },
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: 'registration-revision',
    contentHash: 'registration-content-hash',
  },
};
function actualOptions(
  mode: 'history' | 'belief',
  horizonId?: string,
  point = actualPoint,
): GraphReadSelectionOptions {
  const legacy = selectionOptions(mode, horizonId);
  return {
    ...legacy,
    horizons: legacy.horizons.map((item) =>
      item.id === 'h-choice-b' ? { ...item, boundary: 'through-published-episode' } : item,
    ),
    times: horizonId
      ? [
          {
            id: `${horizonId}-actual`,
            kind: 'actual-ordinal',
            ordinalDomainRef: actualDomain,
            point,
          },
          ...legacy.times,
        ]
      : [],
    actualStoryTime: { status: 'available' },
  };
}
function actualBootstrap(mode: 'history' | 'belief', point = actualPoint): CharacterGraphBootstrap {
  const base = selectedBootstrap(mode);
  if (base.status !== 'available') throw new Error('fixture selection unavailable');
  const c = {
    ...base.context,
    storyTimeRef: `${mode}-actual-issued-t`,
    projectionRevision: `${mode}-actual-native-original`,
  };
  return {
    ...base,
    context: c,
    options: {
      ...base.options,
      horizons: [
        {
          ref: c.horizonRef,
          value: {
            kind: 'chapter-bounded',
            targetOrdinal: 9,
            includeTargetPreEdit: false,
            includeTargetPublished: true,
          },
        },
      ],
      times: [
        {
          ref: c.storyTimeRef,
          value: { kind: 'actual-ordinal-bound', ordinalDomainRef: actualDomain, point },
        },
      ],
    },
  };
}
function actualFixture(point = actualPoint) {
  const api = fixture();
  api.characterGraph.readCharacterGraphSelectionOptions.mockImplementation(async (input) =>
    actualOptions(input.mode, input.horizonId, point),
  );
  api.characterGraph.selectCharacterGraphContext.mockImplementation(async (input) =>
    input.timeId.endsWith('-actual')
      ? actualBootstrap(input.mode, point)
      : selectedBootstrap(input.mode),
  );
  return api;
}
async function actualHorizon(mode: 'history' | 'belief', point = actualPoint) {
  fireEvent.change(sourceControl(), { target: { value: mode } });
  await screen.findByRole('option', { name: 'Through published chapter 9 (chapter-b)' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Reading horizon H' }), {
    target: { value: 'h-choice-b' },
  });
  await screen.findByRole('option', { name: `Qualified story time ${point}` });
}
async function actualSelected(
  api: API,
  mode: 'history' | 'belief' = 'history',
  point = actualPoint,
) {
  await actualHorizon(mode, point);
  fireEvent.change(screen.getByRole('combobox', { name: 'Story time T' }), {
    target: { value: 'h-choice-b-actual' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Viewpoint POV' }), {
    target: { value: mode === 'history' ? 'reader-choice' : 'own-character-choice' },
  });
  fireEvent.click(openView());
  await waitFor(() =>
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ mode }) }),
    ),
  );
  await screen.findByRole('button', { name: /Native relation/ });
}

describe('actual story time selection', () => {
  it('requires explicit actual-time members and displays the exact canonical integer string', async () => {
    const api = actualFixture();
    await authored(api);
    await actualHorizon('history');
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Viewpoint POV' })).toHaveValue('');
    expect(screen.getByRole('option', { name: `Qualified story time ${actualPoint}` })).toHaveValue(
      'h-choice-b-actual',
    );
    expect(screen.getByRole('option', { name: 'Source records through 12 (legacy)' })).toHaveValue(
      'h-choice-b-record',
    );
    expect(
      screen.queryByText(
        'Actual story time is unavailable for this view. These choices use source record order.',
      ),
    ).toBeNull();
    expect(
      screen.getByText(
        'Choose a reading horizon, then a qualified story time and viewpoint. Open the selected view to load relationships.',
      ),
    ).toBeInTheDocument();
    expect(openView()).toBeDisabled();
    expect(api.characterGraph.selectCharacterGraphContext).not.toHaveBeenCalled();
  });

  it('sends only IDs and revisions and retains the actual native context for query navigation and export', async () => {
    const api = actualFixture(),
      save = vi.fn(async (_contents: string) => 'saved' as const);
    vi.stubGlobal('closureDesktop', {
      ...api,
      characterGraph: { ...(api?.characterGraph ?? {}), saveCharacterGraphExport: save },
    });
    focusCard();
    mount();
    await ready();
    await actualSelected(api);
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledWith({
      projectId: project.projectId,
      requestId: expect.any(String),
      mode: 'history',
      sourceRevision: 'catalog-source-current',
      optionsRevision: 'catalog-history-h-choice-b',
      horizonId: 'h-choice-b',
      timeId: 'h-choice-b-actual',
      viewpointId: 'reader-choice',
    });
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    expect(response.options.times[0].value).toEqual({
      kind: 'actual-ordinal-bound',
      ordinalDomainRef: actualDomain,
      point: actualPoint,
    });
    expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.at(-1)?.[0].context).toBe(
      response.context,
    );
    expect(api.characterGraph.queryCharacterGraph.mock.calls.at(-1)?.[0].context).toStrictEqual(
      response.context,
    );
    fireEvent.click(screen.getByRole('button', { name: /Native relation/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open evidence' }));
    await waitFor(() =>
      expect(api.characterGraph.openCharacterGraphEvidence).toHaveBeenCalledWith(
        expect.objectContaining({ context: response.context }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export current scope' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(JSON.parse(save.mock.calls[0][0]).result.context).toEqual(response.context);
  });

  it('keeps belief own-character POV and negative actual points exactly as supplied', async () => {
    const point = '-9007199254740993123456',
      api = actualFixture(point);
    await authored(api);
    await actualSelected(api, 'belief', point);
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toHaveDisplayValue(
      `Qualified story time ${point}`,
    );
    expect(screen.getByRole('combobox', { name: 'Viewpoint POV' })).toHaveDisplayValue(
      'Character: Ada',
    );
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'belief',
        timeId: 'h-choice-b-actual',
        viewpointId: 'own-character-choice',
      }),
    );
    expect(
      within(screen.getByRole('combobox', { name: 'Viewpoint POV' })).queryByRole('option', {
        name: 'Reader',
      }),
    ).toBeNull();
  });

  it('labels a mixed legacy bound separately and forwards its own member ID unchanged', async () => {
    const api = actualFixture();
    await authored(api);
    await actualHorizon('history');
    fireEvent.change(screen.getByRole('combobox', { name: 'Story time T' }), {
      target: { value: 'h-choice-b-record' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Viewpoint POV' }), {
      target: { value: 'reader-choice' },
    });
    fireEvent.click(openView());
    await screen.findByRole('button', { name: /Native relation/ });
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toHaveDisplayValue(
      'Source records through 12 (legacy)',
    );
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledWith(
      expect.objectContaining({ timeId: 'h-choice-b-record' }),
    );
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    expect(response.options.times[0].value.kind).toBe('ordinal-bound');
    expect(api.characterGraph.queryCharacterGraph.mock.calls.at(-1)?.[0].context).toStrictEqual(
      response.context,
    );
  });

  it('refreshes and restores the exact actual-time original without another native selection', async () => {
    const api = actualFixture();
    await authored(api);
    await actualSelected(api);
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    const reads = api.characterGraph.readCharacterGraphCharacters.mock.calls.length;
    fireEvent.click(refresh());
    await waitFor(() =>
      expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.length).toBeGreaterThan(
        reads,
      ),
    );
    expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.at(-1)?.[0].context).toBe(
      response.context,
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Story time T' }), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore current view' }));
    await screen.findByRole('button', { name: /Native relation/ });
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toHaveDisplayValue(
      `Qualified story time ${actualPoint}`,
    );
    expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.at(-1)?.[0].context).toBe(
      response.context,
    );
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledTimes(1);
    expect(
      api.characterGraph.bootstrapCharacterGraph.mock.calls.every(
        ([input]) => input.mode === 'authored',
      ),
    ).toBe(true);
  });

  it('withdraws stale actual-time sources and shows legacy unavailable state only from fresh native options', async () => {
    const api = actualFixture();
    await authored(api);
    await actualSelected(api);
    api.characterGraph.readCharacterGraphCharacters.mockRejectedValueOnce(
      new Error('character-graph:selection-time-source-changed'),
    );
    fireEvent.click(refresh());
    await screen.findByText(
      'The qualified view is unavailable: character-graph:selection-time-source-changed',
    );
    expect(screen.queryByRole('button', { name: /Native relation/ })).toBeNull();
    expect(openView()).toBeDisabled();
    api.characterGraph.readCharacterGraphSelectionOptions.mockImplementation(async (input) =>
      selectionOptions(input.mode, input.horizonId),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh available choices' }));
    await screen.findByText(
      'Actual story time is unavailable for this view. These choices use source record order.',
    );
    expect(
      screen.queryByRole('option', { name: `Qualified story time ${actualPoint}` }),
    ).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Source record order' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Reading horizon H' })).toHaveValue('');
    expect(openView()).toBeDisabled();
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledTimes(1);
  });
});

describe('native historical selection composition', () => {
  it('keeps authored bootstrap and its original context controls unchanged', async () => {
    const api = fixture();
    await authored(api);
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toBeInTheDocument();
    expect(api.characterGraph.bootstrapCharacterGraph).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'authored' }),
    );
    expect(api.characterGraph.readCharacterGraphSelectionOptions).not.toHaveBeenCalled();
    expect(api.characterGraph.selectCharacterGraphContext).not.toHaveBeenCalled();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
      expect.objectContaining({ context }),
    );
  });

  it('requires explicit horizon then native record-order and viewpoint choices without defaults', async () => {
    const api = fixture();
    await authored(api);
    const queries = api.characterGraph.queryCharacterGraph.mock.calls.length;
    fireEvent.change(sourceControl(), { target: { value: 'history' } });
    await screen.findByRole('option', { name: 'Before chapter 4 (chapter-a)' });
    expect(api.characterGraph.readCharacterGraphSelectionOptions.mock.calls[0][0]).toEqual({
      projectId: project.projectId,
      requestId: expect.any(String),
      mode: 'history',
    });
    expect(screen.getByRole('combobox', { name: 'Reading horizon H' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Source record order' })).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Viewpoint POV' })).toHaveValue('');
    expect(openView()).toBeDisabled();
    expect(api.characterGraph.selectCharacterGraphContext).not.toHaveBeenCalled();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledTimes(queries);
    expect(
      screen.getByText(
        'Actual story time is unavailable for this view. These choices use source record order.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Story time T' })).toBeNull();
  });

  it('forwards exact second-read revisions and member IDs and preserves the returned native context', async () => {
    const api = fixture();
    await authored(api);
    await selected(api);
    expect(api.characterGraph.readCharacterGraphSelectionOptions.mock.calls[1][0]).toEqual({
      projectId: project.projectId,
      requestId: expect.any(String),
      mode: 'history',
      horizonId: 'h-choice-a',
    });
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledWith({
      projectId: project.projectId,
      requestId: expect.any(String),
      mode: 'history',
      sourceRevision: 'catalog-source-current',
      optionsRevision: 'catalog-history-h-choice-a',
      horizonId: 'h-choice-a',
      timeId: 'h-choice-a-record',
      viewpointId: 'reader-choice',
    });
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    expect(api.characterGraph.readCharacterGraphCharacters).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: response.context }),
    );
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: response.context }),
    );
    expect(
      api.characterGraph.bootstrapCharacterGraph.mock.calls.every(
        ([input]) => input.mode === 'authored',
      ),
    ).toBe(true);
  });

  it('uses the exact selected context for evidence navigation and local export', async () => {
    const api = fixture(),
      save = vi.fn(async (_contents: string) => 'saved' as const);
    vi.stubGlobal('closureDesktop', {
      ...api,
      characterGraph: { ...(api?.characterGraph ?? {}), saveCharacterGraphExport: save },
    });
    focusCard();
    mount();
    await ready();
    await selected(api);
    fireEvent.click(screen.getByRole('button', { name: /Native relation/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open evidence' }));
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    await waitFor(() =>
      expect(api.characterGraph.openCharacterGraphEvidence).toHaveBeenCalledWith(
        expect.objectContaining({ context: response.context }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export current scope' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(JSON.parse(save.mock.calls[0][0]).result.context).toEqual(response.context);
  });

  it('offers only native own-character viewpoint members for belief and keeps legacy time explicit', async () => {
    const api = fixture();
    await authored(api);
    await selected(api, 'belief');
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'belief', viewpointId: 'own-character-choice' }),
    );
    expect(
      within(screen.getByRole('combobox', { name: 'Viewpoint POV' })).queryByRole('option', {
        name: 'Reader',
      }),
    ).toBeNull();
    expect(screen.getByRole('option', { name: 'Character: Ada' })).toHaveValue(
      'own-character-choice',
    );
    expect(screen.getByRole('combobox', { name: 'Source record order' })).toHaveDisplayValue(
      'Records through 7',
    );
    expect(screen.queryByRole('combobox', { name: 'Story time T' })).toBeNull();
  });

  it('clears dependent selections and reads a newly selected horizon before enabling apply', async () => {
    const api = fixture();
    await authored(api);
    await choose('history');
    expect(openView()).toBeEnabled();
    fireEvent.change(screen.getByRole('combobox', { name: 'Reading horizon H' }), {
      target: { value: 'h-choice-b' },
    });
    await screen.findByRole('option', { name: 'Records through 12' });
    expect(screen.getByRole('combobox', { name: 'Source record order' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Viewpoint POV' })).toHaveValue('');
    expect(screen.queryByRole('option', { name: 'Records through 7' })).toBeNull();
    expect(openView()).toBeDisabled();
    expect(api.characterGraph.selectCharacterGraphContext).not.toHaveBeenCalled();
  });

  it('cancels native option reads and ignores late results after a mode change', async () => {
    const api = fixture();
    await authored(api);
    let finish!: (value: GraphReadSelectionOptions) => void;
    api.characterGraph.readCharacterGraphSelectionOptions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.change(sourceControl(), { target: { value: 'history' } });
    await waitFor(() =>
      expect(api.characterGraph.readCharacterGraphSelectionOptions).toHaveBeenCalledTimes(1),
    );
    const nativeRead = api.characterGraph.readCharacterGraphSelectionOptions.mock.calls[0][0];
    fireEvent.change(sourceControl(), { target: { value: 'authored' } });
    await ready();
    await act(async () => {
      finish(selectionOptions('history'));
    });
    expect(api.characterGraph.cancelCharacterGraphRead).toHaveBeenCalledWith({
      projectId: project.projectId,
      requestId: nativeRead.requestId,
    });
    expect(sourceControl()).toHaveValue('authored');
    expect(screen.queryByRole('combobox', { name: 'Source record order' })).toBeNull();
  });

  it('discards a late selection after project reset and cancels its exact native read ID', async () => {
    const api = fixture();
    await authored(api);
    await choose('history');
    let finish!: (value: CharacterGraphBootstrap) => void;
    api.characterGraph.selectCharacterGraphContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(openView());
    await waitFor(() =>
      expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledTimes(1),
    );
    const nativeRead = api.characterGraph.selectCharacterGraphContext.mock.calls[0][0];
    act(() => useAppStore.setState({ currentProject: null }));
    await act(async () => {
      finish(selectedBootstrap('history'));
    });
    expect(api.characterGraph.cancelCharacterGraphRead).toHaveBeenCalledWith({
      projectId: project.projectId,
      requestId: nativeRead.requestId,
    });
    expect(
      screen.getByText('Select a registered work to view character relationships.'),
    ).toBeInTheDocument();
    expect(
      api.characterGraph.queryCharacterGraph.mock.calls.every(
        ([input]) => input.context.mode === 'authored',
      ),
    ).toBe(true);
  });

  it('shows missing qualified record-order sources without presenting an empty historical graph', async () => {
    const api = fixture();
    await authored(api);
    api.characterGraph.readCharacterGraphSelectionOptions.mockImplementation(async (input) => ({
      ...selectionOptions(input.mode, input.horizonId),
      times: [],
      unavailable: [{ axis: 'time', reason: 'selection-qualified-source-time-unavailable' }],
    }));
    fireEvent.change(sourceControl(), { target: { value: 'history' } });
    await screen.findByRole('option', { name: 'Before chapter 4 (chapter-a)' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Reading horizon H' }), {
      target: { value: 'h-choice-a' },
    });
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Reading horizon H' })).toBeEnabled(),
    );
    expect(
      screen.getByText(
        'Source record order is unavailable: selection-qualified-source-time-unavailable',
      ),
    ).toBeInTheDocument();
    expect(openView()).toBeDisabled();
    expect(screen.queryByText('No relationships in this scope')).toBeNull();
    expect(api.characterGraph.selectCharacterGraphContext).not.toHaveBeenCalled();
  });

  it('refreshes and restores the exact selected original instead of using a latest-per-mode bootstrap', async () => {
    const api = fixture();
    await authored(api);
    await selected(api);
    const response = await api.characterGraph.selectCharacterGraphContext.mock.results[0].value;
    if (response.status !== 'available') throw new Error('fixture selection unavailable');
    const reads = api.characterGraph.readCharacterGraphCharacters.mock.calls.length;
    fireEvent.click(refresh());
    await waitFor(() =>
      expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.length).toBeGreaterThan(
        reads,
      ),
    );
    expect(api.characterGraph.readCharacterGraphCharacters).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: response.context }),
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Source record order' }), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore current view' }));
    await screen.findByRole('button', { name: /Native relation/ });
    expect(api.characterGraph.readCharacterGraphCharacters).toHaveBeenLastCalledWith(
      expect.objectContaining({ context: response.context }),
    );
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledTimes(1);
    expect(
      api.characterGraph.bootstrapCharacterGraph.mock.calls.every(
        ([input]) => input.mode === 'authored',
      ),
    ).toBe(true);
  });

  it('withdraws a stale selected source until explicit fresh choices are read', async () => {
    const api = fixture();
    await authored(api);
    await selected(api);
    api.characterGraph.readCharacterGraphCharacters.mockRejectedValueOnce(
      new Error('character-graph:selection-time-source-changed'),
    );
    fireEvent.click(refresh());
    await screen.findByText(
      'The qualified view is unavailable: character-graph:selection-time-source-changed',
    );
    expect(screen.queryByRole('button', { name: /Native relation/ })).toBeNull();
    expect(openView()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh available choices' }));
    await screen.findByRole('option', { name: 'Before chapter 4 (chapter-a)' });
    expect(screen.getByRole('combobox', { name: 'Reading horizon H' })).toHaveValue('');
    expect(openView()).toBeDisabled();
    expect(api.characterGraph.selectCharacterGraphContext).toHaveBeenCalledTimes(1);
  });

  it('retains authored relationship input and dirty layout while native selection is unavailable', async () => {
    const api = fixture();
    await authored(api);
    fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Relationship description' }), {
      target: { value: 'Retained across native selection' },
    });
    await choose('history');
    api.characterGraph.selectCharacterGraphContext.mockResolvedValueOnce({
      status: 'unavailable',
      projectId: project.projectId,
      mode: 'history',
      reason: 'selection-options-source-changed',
    });
    fireEvent.click(openView());
    await screen.findByText('The qualified view is unavailable: selection-options-source-changed');
    fireEvent.change(sourceControl(), { target: { value: 'authored' } });
    await screen.findByRole('button', { name: 'Continue relationship draft' });
    expect(screen.getByText('View changes have not been saved.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue relationship draft' }));
    expect(screen.getByRole('textbox', { name: 'Relationship description' })).toHaveValue(
      'Retained across native selection',
    );
    expect(api.characterGraph.applyCharacterGraphMutation).not.toHaveBeenCalled();
    expect(api.characterGraph.saveCharacterGraphLayout).not.toHaveBeenCalled();
  });
});
