import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtlasWorkspaceApi } from '@closure/shared-contracts';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

// Automatic saving and unrelated page/agent contents are outside this layout
// lifetime check. The layout, navigation/store, Atlas wrapper/editor and Fluent
// controls are real. Main DTOs and raster availability are external doubles.
vi.mock('../src/shared/hooks/useAutoSave', () => ({
  useAutoSave: () => {},
  AUTOSAVE_RETRY_EVENT: 'closure:autosave-retry',
}));
vi.mock('../src/features/agent-panel/AgentPanel', () => ({
  AgentPanel: () => <div data-testid="unrelated-agent-page" />,
}));
vi.mock('../src/features/overview/OverviewPage', () => ({
  OverviewPage: () => <div data-testid="unrelated-overview" />,
}));
vi.mock('../src/features/editor/FileEditor', () => ({
  FileEditor: () => <div data-testid="unrelated-file-editor" />,
}));

const project = {
  projectId: 'atlas-layout-a',
  path: '/private/atlas-layout-a',
  name: 'Atlas A',
  type: 'novel' as const,
};
const other = {
  ...project,
  projectId: 'atlas-layout-b',
  path: '/private/atlas-layout-b',
  name: 'Atlas B',
};
const contextDescriptor = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;

function mainBridge() {
  const chains = new Map(
    [project, other].map((value) => [
      value.path,
      sharedUiChain(sharedUiWorkspace(value.projectId)),
    ]),
  );
  const read: AtlasWorkspaceApi['read'] = async (input) => {
    const chain = chains.get(input.projectPath);
    if (!chain) throw new Error('Unexpected external Main project');
    return {
      session: {
        projectId: chain.storage.projectId,
        projectPath: input.projectPath,
        sessionId: 'external-slot-' + chain.storage.projectId,
        actorId: 'external-author',
      },
      workspace: await chain.repository.read(chain.storage.projectId),
      sourceRevision: 'external-source',
    };
  };
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected Main method in layout-only acceptance');
  };
  const api: AtlasWorkspaceApi = {
    open: vi.fn<AtlasWorkspaceApi['open']>((input) => read({ ...input, sessionId: '' })),
    read: vi.fn<AtlasWorkspaceApi['read']>(read),
    execute: unused,
    reconcile: unused,
    generate: unused,
    adoptGeneration: unused,
    sourceNavigation: unused,
    query: unused,
    sceneReadback: unused,
    bindingTargets: async () => ({
      sourceRevision: 'external-source',
      mapRevision: 0,
      completeness: 'complete',
      items: [],
    }),
    resolveEntry: unused,
    contextOptions: unused,
    selectContext: unused,
    readQualified: unused,
    queryQualified: unused,
    sceneQualified: unused,
    saveArchive: unused,
    savePng: unused,
    openArchive: unused,
    chooseBaseImage: unused,
    readPreviewImage: unused,
    readManagedImage: unused,
    discardPreview: unused,
    cancel: vi.fn<AtlasWorkspaceApi['cancel']>(async () => {}),
    close: vi.fn<AtlasWorkspaceApi['close']>(async () => {}),
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      atlas: { ...api },
      project: { watchProject: async () => {}, unwatchProject: async () => {} },
      agent: { onToolEvent: () => () => {} },
      git: { gitIsRepo: async () => false },
    },
  });
  return api;
}

function mount() {
  return render(
    <ClosureFluentProvider>
      <WorkspaceLayout />
    </ClosureFluentProvider>,
  );
}
async function openMap() {
  fireEvent.click(await screen.findByRole('button', { name: 'World atlas' }));
  return screen.findByRole('group', { name: 'Objects' });
}
async function dirtyTitle() {
  const objects = await screen.findByRole('group', { name: 'Objects' });
  fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
  const input = screen
    .getAllByLabelText('Place name')
    .find((element) => element instanceof HTMLInputElement && element.value === 'Hall');
  if (!(input instanceof HTMLInputElement)) throw new Error('Missing actual Atlas title input');
  fireEvent.change(input, { target: { value: 'Retained author draft' } });
  return input;
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1500 });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => null,
  });
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    activePage: 'overview',
    mainView: 'page',
    navigationExpanded: true,
    projectTreeOpen: false,
    agentPanelOpen: false,
    agentExpanded: false,
    bottomPanelOpen: false,
    openFiles: [],
    activeFilePath: null,
    worldMapTarget: null,
    splitDirection: 'none',
    splitFilePath: null,
    draftSession: true,
    agentSessionId: null,
    sessionSwitching: false,
    activeSessionRunning: false,
  });
});
afterEach(async () => {
  cleanup();
  await act(async () => {
    await Promise.resolve();
  });
  useAppStore.setState({ currentProject: null, draftSession: false });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', contextDescriptor);
  Reflect.deleteProperty(window, 'closureDesktop');
});

describe('atlas actual workspace layout', () => {
  it('mounts the real Atlas only after its ordinary navigation item is selected', async () => {
    const api = mainBridge();
    mount();
    await screen.findByTestId('unrelated-overview');
    expect(api.open).not.toHaveBeenCalled();
    await openMap();
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('unrelated-overview')).not.toBeInTheDocument();
  });
  it('keeps the same dirty Atlas input and session while an ordinary file tab is active', async () => {
    const api = mainBridge();
    mount();
    await openMap();
    const input = await dirtyTitle();
    act(() =>
      useAppStore
        .getState()
        .openFile(project.path + '/chapters/source.md', 'source.md', 'Checked chapter'),
    );
    await screen.findByTestId('unrelated-file-editor', {}, { timeout: 5000 });
    expect(input.isConnected).toBe(true);
    expect(input).not.toBeVisible();
    expect(api.close).not.toHaveBeenCalled();
    await openMap();
    expect(input).toBeVisible();
    expect(input).toHaveValue('Retained author draft');
    expect(api.open).toHaveBeenCalledTimes(1);
  });
  it('retains the Atlas draft through the expanded workbench without an interactive hidden map', async () => {
    const api = mainBridge();
    mount();
    await openMap();
    const input = await dirtyTitle();
    act(() => useAppStore.setState({ agentPanelOpen: true, agentExpanded: true }));
    expect(input.isConnected).toBe(true);
    expect(input).not.toBeVisible();
    expect(input.closest('#main-content')).toHaveAttribute('inert');
    expect(api.close).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ agentExpanded: false }));
    expect(input).toBeVisible();
    expect(input).toHaveValue('Retained author draft');
    expect(api.open).toHaveBeenCalledTimes(1);
  });
  it('retains only the Atlas surface while ordinary pages continue to change normally', async () => {
    const api = mainBridge();
    mount();
    await openMap();
    const input = await dirtyTitle();
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('unrelated-overview');
    expect(input.isConnected).toBe(true);
    expect(input).not.toBeVisible();
    await openMap();
    expect(input).toBeVisible();
    expect(input).toHaveValue('Retained author draft');
    expect(api.open).toHaveBeenCalledTimes(1);
  });
  it('shows the real Map page when file view has no remaining open file', async () => {
    const api = mainBridge();
    useAppStore.setState({
      activePage: 'world_map',
      mainView: 'files',
      openFiles: [],
      activeFilePath: null,
    });
    mount();
    await screen.findByRole('group', { name: 'Objects' });
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('unrelated-file-editor')).not.toBeInTheDocument();
  });
  it('ends the retained Map lifetime at a real project change including A B A', async () => {
    const api = mainBridge();
    mount();
    await openMap();
    const original = await dirtyTitle();
    act(() => useAppStore.setState({ currentProject: other }));
    await screen.findByRole('group', { name: 'Objects' });
    expect(original.isConnected).toBe(false);
    await waitFor(() => expect(api.close).toHaveBeenCalledTimes(1));
    act(() => useAppStore.setState({ currentProject: project }));
    const objects = await screen.findByRole('group', { name: 'Objects' });
    fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
    expect(
      screen
        .getAllByLabelText('Place name')
        .some(
          (element) =>
            element instanceof HTMLInputElement && element.value === 'Retained author draft',
        ),
    ).toBe(false);
    expect(api.open).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(api.close).toHaveBeenCalledTimes(2));
  });
  it('uses the actual bilingual world map status label', async () => {
    mainBridge();
    mount();
    await openMap();
    expect(screen.queryByText('nav.world_map')).not.toBeInTheDocument();
    act(() => useAppStore.setState({ resolvedLocale: 'zh-CN' }));
    expect(screen.getAllByText('世界图册').length).toBeGreaterThan(0);
    expect(screen.queryByText('nav.world_map')).not.toBeInTheDocument();
  });
});
