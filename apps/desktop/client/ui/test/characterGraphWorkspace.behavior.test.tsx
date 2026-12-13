import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
  CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type {
  GraphContext,
  GraphControllerRecovery,
  GraphLayout,
  GraphRequest,
  QualifiedGraphResult,
} from '../src/features/characterGraph/domain/types';
import type { GraphCanvasProps } from '../src/features/characterGraph/GraphCanvas';
import { CharacterGraphWorkspace } from '../src/features/characterGraph/CharacterGraphWorkspace';
import { characterGraphHost } from '../src/features/characterGraph/characterGraphHost';
import { graphContextKey } from '../src/features/characterGraph/domain/projection';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

vi.mock('../src/features/characterGraph/GraphCanvas', () => ({
  GraphCanvas: ({ callbacks, themeKey }: GraphCanvasProps) => (
    <>
      <button data-theme={themeKey} onClick={() => callbacks.moveNode('node-a', { x: 42, y: 91 })}>
        Move test node
      </button>
      <button onClick={() => callbacks.selectNode('node-a')}>Select canvas node Ada</button>
    </>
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
        domain: 'authored',
        actuality: 'established',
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
      >(async () => {
        throw new Error('selection seam unused by legacy fixture');
      }),
      selectCharacterGraphContext: vi.fn<CharacterGraphElectronAPI['selectCharacterGraphContext']>(
        async () => {
          throw new Error('selection seam unused by legacy fixture');
        },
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

describe('normal character workspace composition', () => {
  it('requires a registered work and an installed complete native bridge', async () => {
    vi.stubGlobal('closureDesktop', {});
    useAppStore.setState({ currentProject: { ...project, projectId: undefined } });
    const ui = mount();
    expect(
      screen.getByText('Select a registered work to view character relationships.'),
    ).toBeInTheDocument();
    act(() => useAppStore.setState({ currentProject: project }));
    expect(
      screen.getByText('Character relationships are not connected to the desktop service yet.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add relationship' })).toBeNull();
    const api = fixture();
    install(api);
    act(() => focusCard());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await ready();
    expect(api.characterGraph.bootstrapCharacterGraph).toHaveBeenCalledTimes(1);
    ui.unmount();
  });

  it('uses actual bootstrap selections and card-to-node mappings with complete nonlocal choices', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
      expect.objectContaining({ context, focusNodeIds: ['node-a'] }),
    );
    expect(api.characterGraph.queryCharacterGraph.mock.calls[0][0].requestId).not.toBe('view-1');
    expect(screen.getByRole('combobox', { name: 'Reading horizon H' })).toHaveValue(
      context.horizonRef,
    );
    expect(screen.getByRole('combobox', { name: 'Story time T' })).toHaveDisplayValue(
      'Story time through 7',
    );
    expect(
      within(screen.getByRole('combobox', { name: 'Focus' })).getByRole('option', { name: 'Cai' }),
    ).toHaveValue('card-c');
    expect(api.characterGraph.resolveCharacterGraphContext).not.toHaveBeenCalled();
  });

  it('waits for an explicit focus and forwards the chosen nonlocal endpoint without inventing a first character', async () => {
    const api = fixture();
    install(api);
    mount();
    const selector = await screen.findByRole('combobox', { name: 'Focus' });
    expect(api.characterGraph.queryCharacterGraph).not.toHaveBeenCalled();
    fireEvent.change(selector, { target: { value: 'card-c' } });
    await waitFor(() =>
      expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledWith(
        expect.objectContaining({ focusNodeIds: ['outside-local-query'] }),
      ),
    );
  });

  it('withdraws unavailable native context and restores retained relationship draft and dirty layout only after a fresh bootstrap', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Relationship description' }), {
      target: { value: 'Retained author draft' },
    });
    // Native selection options / bootstrap, not renderer refs, determine whether this view exists.
    api.characterGraph.readCharacterGraphSelectionOptions.mockRejectedValueOnce(
      new Error('historical-native-owner-unavailable'),
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Relationship source' }), {
      target: { value: 'history' },
    });
    await screen.findByText(
      'This historical or character-knowledge view is unavailable from the native service.',
    );
    expect(screen.queryByRole('button', { name: 'Move test node' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    const calls = api.characterGraph.queryCharacterGraph.mock.calls.length;
    fireEvent.change(screen.getByRole('combobox', { name: 'Relationship source' }), {
      target: { value: 'authored' },
    });
    const resume = await screen.findByRole('button', { name: 'Continue relationship draft' });
    fireEvent.click(resume);
    expect(screen.getByRole('textbox', { name: 'Relationship description' })).toHaveValue(
      'Retained author draft',
    );
    expect(screen.getByText('View changes have not been saved.')).toBeInTheDocument();
    expect(api.characterGraph.queryCharacterGraph.mock.calls.length).toBeGreaterThan(calls);
    expect(api.characterGraph.applyCharacterGraphMutation).not.toHaveBeenCalled();
  });

  it('shows native missing-outline unavailability without querying an invented graph', async () => {
    const api = fixture();
    api.characterGraph.bootstrapCharacterGraph.mockResolvedValue({
      status: 'unavailable',
      projectId: context.projectId,
      mode: 'authored',
      reason: 'author-plan-episode-unavailable',
    });
    install(api);
    focusCard();
    mount();
    await screen.findByText('Add an outline episode before editing author relationships.');
    expect(api.characterGraph.queryCharacterGraph).not.toHaveBeenCalled();
    expect(api.characterGraph.readCharacterGraphRecovery).not.toHaveBeenCalled();
  });

  it('forwards qualified evidence and character navigation to actual Main callbacks', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Open character card: Ada' }));
    await waitFor(() =>
      expect(api.characterGraph.openCharacterGraphCharacter).toHaveBeenCalledWith(
        expect.objectContaining({ context, assetCardId: 'card-a' }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: /Native relation/ }));
    fireEvent.click(screen.getByRole('button', { name: /Open evidence/ }));
    await waitFor(() =>
      expect(api.characterGraph.openCharacterGraphEvidence).toHaveBeenCalledWith(
        expect.objectContaining({
          context,
          evidence: expect.objectContaining({
            navigationRef: 'native-handle-no-renderer-offset',
            qualificationKey: graphContextKey(context),
          }),
        }),
      ),
    );
  });

  it('keeps queried data readable but blocks writes when actual recovery fails', async () => {
    const api = fixture();
    api.characterGraph.readCharacterGraphRecovery.mockRejectedValue(
      new Error('native-recovery-unavailable'),
    );
    install(api);
    focusCard();
    mount();
    expect(await ready()).toBeDisabled();
    expect(
      screen.getByText(
        'Write recovery could not be read. Relationships remain read-only; refresh to retry.',
      ),
    ).toBeInTheDocument();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalled();
    expect(api.characterGraph.applyCharacterGraphMutation).not.toHaveBeenCalled();
  });

  it('rejects missing recovery rather than creating an empty writable controller', async () => {
    const api = fixture();
    api.characterGraph.readCharacterGraphRecovery.mockImplementation(() =>
      Promise.resolve(undefined!),
    );
    install(api);
    focusCard();
    mount();
    expect(await ready()).toBeDisabled();
    expect(
      screen.getByText(
        'Write recovery could not be read. Relationships remain read-only; refresh to retry.',
      ),
    ).toBeInTheDocument();
  });

  it('explicitly admits only selected real card IDs and refreshes qualified context and mappings after receipt', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Dee' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect selected character cards' }));
    await waitFor(() =>
      expect(api.characterGraph.admitCharacterGraphCharacters).toHaveBeenCalledTimes(1),
    );
    expect(api.characterGraph.admitCharacterGraphCharacters.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        context,
        expectedSemanticRevision: 4,
        authority: { kind: 'user', actionId: expect.any(String) },
        assetCardIds: ['unmapped-card'],
      }),
    );
    await waitFor(() =>
      expect(api.characterGraph.bootstrapCharacterGraph.mock.calls.length).toBeGreaterThan(1),
    );
    expect(api.characterGraph.readCharacterGraphCharacters.mock.calls.length).toBeGreaterThan(1);
  });

  it('retains an uncertain admission across route remount and retries the same captured operation only after native not-found', async () => {
    const api = fixture();
    api.characterGraph.admitCharacterGraphCharacters.mockRejectedValueOnce(
      new Error('transport-lost'),
    );
    install(api);
    focusCard();
    const ui = mount();
    await ready();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Dee' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect selected character cards' }));
    await screen.findByRole('button', { name: 'Check save result' });
    const request = api.characterGraph.admitCharacterGraphCharacters.mock.calls[0][0];
    ui.unmount();
    mount();
    await ready();
    expect(screen.getByRole('button', { name: 'Add relationship' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check save result' }));
    await screen.findByRole('button', { name: 'Retry this operation' });
    expect(api.characterGraph.reconcileCharacterGraphCharacterAdmission).toHaveBeenCalledWith({
      projectId: project.projectId,
      operationId: request.operationId,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry this operation' }));
    await waitFor(() =>
      expect(api.characterGraph.admitCharacterGraphCharacters).toHaveBeenCalledTimes(2),
    );
    expect(api.characterGraph.admitCharacterGraphCharacters.mock.calls[1][0]).toEqual(request);
  });

  it('keeps the existing native undo token through route remount and forwards authoritative undo', async () => {
    const api = fixture();
    install(api);
    focusCard();
    const host = characterGraphHost(project.projectId, project.path, api.characterGraph);
    const commands = await host.commands(new AbortController().signal);
    await commands.execute({
      operationId: 'existing-authored-operation',
      context,
      expectedSemanticRevision: 4,
      authority: { kind: 'user', actionId: 'existing-action' },
      delta: { op: 'remove-edge', edgeId: 'authored-edge' },
    });
    const ui = mount();
    await ready();
    ui.unmount();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Undo latest change' }));
    await waitFor(() =>
      expect(api.characterGraph.undoCharacterGraphMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          originalOperationId: 'existing-authored-operation',
          undoToken: 'native-undo-token',
          expectedSemanticRevision: 4,
        }),
      ),
    );
    expect(api.characterGraph.readCharacterGraphRecovery).toHaveBeenCalledTimes(1);
  });

  it('cancels native unique read IDs and discards a late prior-work bootstrap across project reset', async () => {
    const api = fixture();
    let finish!: (value: CharacterGraphBootstrap) => void;
    api.characterGraph.bootstrapCharacterGraph.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    install(api);
    focusCard();
    mount();
    await waitFor(() =>
      expect(api.characterGraph.bootstrapCharacterGraph).toHaveBeenCalledTimes(1),
    );
    act(() =>
      useAppStore.setState({
        currentProject: { ...project, projectId: 'work-b', path: '/private/graph-work-b' },
      }),
    );
    await waitFor(() => expect(api.characterGraph.cancelCharacterGraphRead).toHaveBeenCalled());
    const cancelled = api.characterGraph.cancelCharacterGraphRead.mock.calls[0][0];
    expect(cancelled).toEqual({ projectId: project.projectId, requestId: expect.any(String) });
    await act(async () => {
      finish(bootstrap());
    });
    expect(api.characterGraph.queryCharacterGraph).not.toHaveBeenCalled();
    expect(screen.queryByText('Native relation')).toBeNull();
  });

  it('does not enable layout or semantic saving after a failed canonical layout read', async () => {
    const api = fixture();
    api.characterGraph.readCharacterGraphLayout.mockRejectedValue(new Error('layout-read-failed'));
    install(api);
    focusCard();
    mount();
    expect(await ready()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
    expect(screen.getByRole('button', { name: 'Save view' })).toBeDisabled();
    expect(api.characterGraph.saveCharacterGraphLayout).not.toHaveBeenCalled();
  });

  it('retains author input and dirty project layout when the normal starting-character chooser changes focus', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add relationship' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Relationship description' }), {
      target: { value: 'Keep across focus change' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'Focus' }), {
      target: { value: 'card-b' },
    });
    const resume = await screen.findByRole('button', { name: 'Continue relationship draft' });
    fireEvent.click(resume);
    expect(screen.getByRole('textbox', { name: 'Relationship description' })).toHaveValue(
      'Keep across focus change',
    );
    expect(screen.getByText('View changes have not been saved.')).toBeInTheDocument();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenLastCalledWith(
      expect.objectContaining({ focusNodeIds: ['node-b'] }),
    );
    expect(api.characterGraph.applyCharacterGraphMutation).not.toHaveBeenCalled();
  });

  it('maps only a matched native correlation token and rejects a mismatched query response', async () => {
    const api = fixture();
    api.characterGraph.queryCharacterGraph.mockImplementation(async (request) => ({
      ...result(request),
      requestId: 'unrelated-native-read',
    }));
    const host = characterGraphHost(project.projectId, project.path, api.characterGraph);
    const abort = new AbortController();
    await expect(
      host.producer(abort.signal).query(
        {
          requestId: 'view-1',
          context,
          focusNodeIds: ['node-a'],
          budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
          direction: 'both',
        },
        { signal: abort.signal },
      ),
    ).rejects.toThrow('character-graph:read-correlation-mismatch');
  });

  it('limits explicit character admission to eight actual cards without assigning renderer node IDs', async () => {
    const api = fixture();
    api.characterGraph.readCharacterGraphCharacters.mockResolvedValue({
      ...characters,
      unmappedCharacters: Array.from({ length: 9 }, (_, index) => ({
        id: `card-${index}`,
        name: `Unmapped ${index}`,
        type: 'character',
      })),
    });
    install(api);
    focusCard();
    mount();
    await ready();
    for (let index = 0; index < 8; index++)
      fireEvent.click(screen.getByRole('checkbox', { name: `Unmapped ${index}` }));
    expect(screen.getByRole('checkbox', { name: 'Unmapped 8' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Connect selected character cards' }));
    await waitFor(() =>
      expect(api.characterGraph.admitCharacterGraphCharacters).toHaveBeenCalledTimes(1),
    );
    expect(api.characterGraph.admitCharacterGraphCharacters.mock.calls[0][0].assetCardIds).toEqual(
      Array.from({ length: 8 }, (_, index) => `card-${index}`),
    );
  });

  it('hides internal card IDs in pickers and disambiguates duplicate names by subtitle or clean ordinal', async () => {
    const api = fixture();
    const uuidTeio = '77987b3d-98f1-4627-9d44-112233445566';
    const uuidDup1 = 'aa11bb22-cc33-4444-8888-000000000001';
    const uuidDup2 = 'aa11bb22-cc33-4444-8888-000000000002';
    api.characterGraph.readCharacterGraphCharacters.mockResolvedValue({
      projectId: project.projectId,
      characters: [
        { nodeId: uuidTeio, card: { id: 'card-nwyp5e', name: '东海帝皇', type: 'character' } },
        { nodeId: uuidDup1, card: { id: 'card-dup001', name: '林墨', type: 'character' } },
        { nodeId: uuidDup2, card: { id: 'card-dup002', name: '林墨', type: 'character' } },
      ],
      unmappedCharacters: [
        { id: 'card-1jhbpg', name: '鲁道夫象征', type: 'character' },
        { id: 'card-bare-1', name: '无名氏', type: 'character' },
        { id: 'card-bare-2', name: '无名氏', type: 'character' },
      ],
    });
    api.characterGraph.queryCharacterGraph.mockImplementation(async (request: GraphRequest) => {
      const key = graphContextKey(request.context);
      return {
        requestId: request.requestId,
        context: request.context,
        qualification: { kind: 'producer-qualified', contextKey: key },
        scope: { kind: 'local', focusNodeIds: request.focusNodeIds, depth: 1 },
        completeness: 'complete',
        nodes: [
          {
            id: uuidTeio,
            assetCardId: 'card-nwyp5e',
            label: '东海帝皇',
            type: 'character',
            aliases: [],
            status: 'available',
            locked: false,
            qualificationKey: key,
          },
          {
            id: uuidDup1,
            assetCardId: 'card-dup001',
            label: '林墨',
            type: 'character',
            aliases: [],
            status: 'available',
            locked: false,
            qualificationKey: key,
          },
          {
            id: uuidDup2,
            assetCardId: 'card-dup002',
            label: '林墨',
            type: 'character',
            aliases: [],
            status: 'available',
            locked: false,
            qualificationKey: key,
          },
        ],
        edges: [],
        diagnostics: [],
        work: { visitedNodes: 3, examinedEdges: 0, sourceReads: 1 },
      };
    });
    useAppStore.setState({
      creativeFields: {
        ...useAppStore.getState().creativeFields,
        asset_cards: [
          { id: 'card-nwyp5e', name: '东海帝皇', type: 'character', role: 'Team Spica 王牌' },
          { id: 'card-dup001', name: '林墨', type: 'character', role: '学生会长' },
          { id: 'card-dup002', name: '林墨', type: 'character', role: '终幕书院执事' },
          { id: 'card-1jhbpg', name: '鲁道夫象征', type: 'character' },
          { id: 'card-bare-1', name: '无名氏', type: 'character' },
          { id: 'card-bare-2', name: '无名氏', type: 'character' },
        ],
      },
    });
    install(api);
    focusCard('card-nwyp5e');
    mount();
    await ready();

    const focusSelect = screen.getByRole('combobox', { name: 'Focus' });
    // Unique name shows clean name with zero raw card-xxxx ID
    expect(within(focusSelect).getByRole('option', { name: '东海帝皇' })).toHaveValue(
      'card-nwyp5e',
    );
    // Duplicate names disambiguate via subtitle, never internal card ID
    expect(within(focusSelect).getByRole('option', { name: '林墨 (学生会长)' })).toHaveValue(
      'card-dup001',
    );
    expect(within(focusSelect).getByRole('option', { name: '林墨 (终幕书院执事)' })).toHaveValue(
      'card-dup002',
    );
    // Pending admit checkboxes hide card-1jhbpg and disambiguate bare duplicates via #1 / #2
    expect(screen.getByRole('checkbox', { name: '鲁道夫象征' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '无名氏 (#1)' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '无名氏 (#2)' })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('card-nwyp5e');
    expect(document.body.textContent).not.toContain('card-1jhbpg');
    expect(document.body.textContent).not.toContain('card-dup001');
    expect(document.body.textContent).not.toContain('card-bare-1');
    // Hover action button aria-labels use clean display names and never expose node UUIDs
    expect(
      screen.getByRole('button', { name: 'Open character card: 东海帝皇' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More actions: 东海帝皇' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Open character card: 林墨 (学生会长)' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Open character card: 林墨 (终幕书院执事)' }),
    ).toBeInTheDocument();
    for (const btn of screen.getAllByRole('button')) {
      const label = btn.getAttribute('aria-label') ?? '';
      expect(label).not.toContain(uuidTeio);
      expect(label).not.toContain(uuidDup1);
      expect(label).not.toContain(uuidDup2);
    }
  });

  it('uses the confirmed desktop save seam for the qualified local export', async () => {
    const api = fixture();
    const saveCharacterGraphExport = vi.fn<(contents: string) => Promise<'saved' | 'cancelled'>>(
      async () => 'saved',
    );
    vi.stubGlobal('closureDesktop', {
      ...api,
      characterGraph: { ...(api?.characterGraph ?? {}), saveCharacterGraphExport },
    });
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Export current scope' }));
    await screen.findByText('The current local scope was exported.');
    const exported: unknown = JSON.parse(saveCharacterGraphExport.mock.calls[0][0]);
    expect(exported).toMatchObject({
      format: 'closure-character-graph-projection',
      result: { context },
      layout,
    });
    expect(exported).not.toHaveProperty('operations');
  });

  it('forwards current theme changes while retaining the qualified producer and dirty view', async () => {
    const api = fixture();
    install(api);
    focusCard();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
    const count = api.characterGraph.queryCharacterGraph.mock.calls.length;
    act(() => {
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.palette = 'skyline';
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Move test node' })).toHaveAttribute(
        'data-theme',
        'dark:skyline',
      ),
    );
    expect(screen.getByText('View changes have not been saved.')).toBeInTheDocument();
    expect(api.characterGraph.queryCharacterGraph).toHaveBeenCalledTimes(count);
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.palette;
  });

  it('merges into a single header and toolbar without duplicate refresh buttons and switches Graph/List tabs', async () => {
    const api = fixture();
    install(api);
    focusCard();
    const ui = mount();
    await ready();
    expect(ui.container.querySelector('[data-tour-target="tour-character-graph"]')).not.toBeNull();
    expect(screen.getAllByRole('heading', { name: 'Character relationships' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
    const graphTab = screen.getByRole('tab', { name: 'Graph' });
    const listTab = screen.getByRole('tab', { name: 'List' });
    expect(graphTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Move test node' })).toBeInTheDocument();
    fireEvent.click(listTab);
    expect(listTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('button', { name: 'Move test node' })).toBeNull();
    expect(screen.getByRole('button', { name: /Native relation/ })).toBeInTheDocument();
    fireEvent.click(graphTab);
    expect(graphTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Move test node' })).toBeInTheDocument();
  });

  it('synchronizes focusCardId bidirectionally when clicking a character list row or a graph canvas node', async () => {
    const api = fixture();
    install(api);
    focusCard('card-a');
    mount();
    await ready();
    const people = await screen.findByRole('navigation', { name: 'Characters in scope' });
    expect(screen.getByRole('combobox', { name: 'Focus' })).toHaveValue('card-a');
    expect(within(people).getByRole('button', { name: /^Ada.*Available$/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Click character row Bo -> toolbar Focus selector must immediately sync to card-b
    fireEvent.click(within(people).getByRole('button', { name: /^Bo.*Available$/ }));
    await waitFor(() =>
      expect(api.characterGraph.queryCharacterGraph).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusNodeIds: ['node-b'] }),
      ),
    );
    const refreshedPeople = await screen.findByRole('navigation', { name: 'Characters in scope' });
    expect(screen.getByRole('combobox', { name: 'Focus' })).toHaveValue('card-b');
    expect(
      within(refreshedPeople).getByRole('button', { name: /^Bo.*Available$/ }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      within(refreshedPeople).getByRole('button', { name: /^Ada.*Available$/ }),
    ).toHaveAttribute('aria-pressed', 'false');

    // Click node-a on GraphCanvas -> toolbar Focus selector must immediately sync back to card-a
    fireEvent.click(screen.getByRole('button', { name: 'Select canvas node Ada' }));
    await waitFor(() =>
      expect(api.characterGraph.queryCharacterGraph).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusNodeIds: ['node-a'] }),
      ),
    );
    const finalPeople = await screen.findByRole('navigation', { name: 'Characters in scope' });
    expect(screen.getByRole('combobox', { name: 'Focus' })).toHaveValue('card-a');
    expect(within(finalPeople).getByRole('button', { name: /^Ada.*Available$/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('declutters character rows into one quick action plus compact overflow menu and enforces demoReadOnly guards', async () => {
    const api = fixture();
    install(api);
    focusCard('card-a');
    const ui = mount();
    await ready();
    // Secondary row actions are not rendered inline as crowded row buttons
    expect(screen.queryByRole('button', { name: /Expand connections/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Hide from canvas/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Hide incident lines/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open character card: Bo' })).toBeInTheDocument();

    // Open compact overflow menu for Bo and expand connections
    fireEvent.click(screen.getByRole('button', { name: 'More actions: Bo' }));
    const expandItem = await screen.findByRole('menuitem', { name: 'Expand connections' });
    fireEvent.click(expandItem);
    await waitFor(() =>
      expect(api.characterGraph.queryCharacterGraph).toHaveBeenLastCalledWith(
        expect.objectContaining({ focusNodeIds: ['node-a', 'node-b'] }),
      ),
    );

    // Open overflow menu for Bo and toggle canvas visibility
    fireEvent.click(screen.getByRole('button', { name: 'More actions: Bo' }));
    const hideItem = await screen.findByRole('menuitem', { name: 'Hide from canvas' });
    fireEvent.click(hideItem);
    expect(await screen.findByText('View changes have not been saved.')).toBeInTheDocument();
    ui.unmount();

    // Showcase sandbox demoReadOnly hides write affordances while seeding focus and preserving tour target
    act(() =>
      useAppStore.setState({
        currentProject: { ...project, isSandboxShowcase: true },
        characterGraphTarget: null,
      }),
    );
    const demoUi = mount();
    await screen.findByRole('button', { name: /Native relation/ });
    expect(
      demoUi.container.querySelector('[data-tour-target="tour-character-graph"]'),
    ).not.toBeNull();
    expect(screen.getByRole('combobox', { name: 'Focus' })).toHaveValue('card-a');
    expect(screen.queryByRole('button', { name: 'Add relationship' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Undo latest change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save view' })).toBeNull();
    expect(screen.queryByText('Connect character cards')).toBeNull();
  });

  it('pauses layout autosave while a relationship detail drawer is open and resumes after closing it', async () => {
    const api = fixture();
    install(api);
    focusCard('card-a');
    mount();
    await ready();
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Move test node' }));
      fireEvent.click(screen.getByRole('button', { name: /Native relation/ }));
      expect(screen.getByRole('button', { name: /Open evidence/ })).toBeInTheDocument();

      // Passing the 1.2s debounce while detail drawer is open must not trigger autosave or close the drawer.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(api.characterGraph.saveCharacterGraphLayout).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /Open evidence/ })).toBeInTheDocument();

      // Closing the detail drawer allows the pending layout autosave to run.
      fireEvent.click(screen.getByRole('button', { name: 'Close details' }));
      expect(screen.queryByRole('button', { name: /Open evidence/ })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(api.characterGraph.saveCharacterGraphLayout).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
