// UI boundary fixtures only. Main/native publisher acceptance is owned by the backend suite.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyPromiseLifecycleActions,
  episodeOutlineSchema,
  promiseRegistrySchema,
  sceneGraphSchema,
  type SourceRef,
} from '@closure/shared-contracts';
import type {
  PromiseAuthorCommitResult,
  PromiseWorkspaceDesktopApi,
  PromiseWorkspaceReadResult,
  PromiseWorkspaceSnapshot,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import {
  ForeshadowAuthorPanel,
  useForeshadowStructureBridge,
} from '../src/features/foreshadow/ForeshadowAuthorPanel';
import { useAppStore } from '../src/shared/store/appStore';
import { useStructureStore } from '../src/shared/store/structureStore';
import { promiseMessageKeys, promiseText } from '../src/features/foreshadow/promiseMessages';

const A = 'C:/synthetic/promise-ui/A',
  B = 'C:/synthetic/promise-ui/B';
const refreshSceneGraph = vi.fn(async () => true);
const originalRefresh = useAppStore.getState().refreshSceneGraph;
function fixture(title = 'Old key'): PromiseWorkspaceSnapshot {
  const source: SourceRef = {
    work: { namespace: 'project', workId: 'ui-boundary', registryId: '10000' },
    domain: 'project-document',
    sourceId: 'project.yaml',
    clock: 'project-document-version',
    revision: '7',
    contentHash: 'a'.repeat(64),
  };
  return snapshot(
    promiseRegistrySchema.parse({
      promises: [
        {
          id: 'p',
          title,
          summary: 'Who opens the door?',
          payoffExpectation: 'A reunion changes its meaning',
        },
      ],
      beats: [{ id: 'legacy', promiseId: 'p', sceneRef: 's', kind: 'payoff' }],
      arrangements: [
        { id: 'first', promiseId: 'p', episodeId: 'e120', kind: 'payoff', note: 'Future plan' },
        {
          id: 'second',
          promiseId: 'p',
          episodeId: 'e100',
          kind: 'advance',
          note: 'Keep the other plan',
        },
      ],
    }),
    source,
  );
}
function snapshot(
  registry: NonNullable<PromiseWorkspaceSnapshot['promiseRegistry']>,
  source: SourceRef,
): PromiseWorkspaceSnapshot {
  return {
    source,
    promiseRegistry: registry,
    episodeOutlines: [
      episodeOutlineSchema.parse({ id: 'e100', index: 0, title: 'Chapter 100' }),
      episodeOutlineSchema.parse({ id: 'e120', index: 1, title: 'Chapter 120' }),
    ],
    graph: sceneGraphSchema.parse({
      nodes: [
        {
          id: 's',
          title: 'Door',
          lineTags: ['line'],
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          episodeId: 'e100',
        },
      ],
      lines: [{ id: 'line', name: 'Main line' }],
      edges: [],
    }),
    progress: {
      status: 'unknown',
      basisRefs: [source],
      gaps: ['actual-coverage-incomplete'],
      entries: registry.promises.map((subject) => ({
        subject,
        disposition:
          subject.status === 'fulfilled' ? 'manual-closed' : subject.paused ? 'paused' : 'active',
        arrangements: [],
        occurrences: [],
        arrangementLinks: [],
        progress: {
          stage: 'unknown',
          fulfillment: 'unknown',
          coverage: 'unknown',
          extent: 'unknown',
          supportOccurrenceIds: [],
        },
      })),
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function boundary(initial = fixture()) {
  let latest = initial;
  const read = vi.fn<PromiseWorkspaceDesktopApi['read']>(async () => ({ ok: true, ...latest }));
  const commit = vi.fn<PromiseWorkspaceDesktopApi['commit']>(async (input) => {
    const registry = applyPromiseLifecycleActions(latest.promiseRegistry!, input.actions, {
      graph: latest.graph!,
      episodes: latest.episodeOutlines!,
    });
    latest = snapshot(registry, {
      ...latest.source,
      revision: String(Number(latest.source.revision) + 1),
      contentHash: 'b'.repeat(64),
    });
    return {
      ok: true,
      status: 'committed',
      ...latest,
      receipt: {
        actionKey: input.actionKey,
        proposalId: 'ui-boundary-result',
        version: 1,
        occurrenceKey: 'ui-boundary-result',
      },
    };
  });
  Object.assign(window, {
    closureDesktop: { setting: { readPromiseWorkspace: read, commitPromiseWorkspace: commit } },
  });
  return {
    read,
    commit,
    get latest() {
      return latest;
    },
    set latest(value: PromiseWorkspaceSnapshot) {
      latest = value;
    },
  };
}
function selectProject(path: string) {
  useAppStore.setState({ currentProject: { path, name: 'UI boundary', type: 'novel' } });
}
function ForeshadowTestHost() {
  const bridge = useForeshadowStructureBridge()!;
  return (
    <div>
      <div role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={!bridge.open}
          onClick={() => bridge.setOpen(false)}
        >
          Chapter order
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={bridge.open}
          onClick={() => bridge.setOpen(true)}
        >
          {bridge.t('title')}
        </button>
      </div>
      <div>
        {bridge.canCreate && (
          <button type="button" onClick={bridge.openCreatePromise}>
            {bridge.t('addSubject')}
          </button>
        )}
        {bridge.showToolbarRetry && (
          <button type="button" disabled={!bridge.canRetry} onClick={bridge.onRetry}>
            {bridge.t('retry')}
          </button>
        )}
        <button
          type="button"
          disabled={!bridge.canCommit || bridge.committing}
          onClick={bridge.onCommit}
        >
          {bridge.committing ? bridge.t('saving') : bridge.t('commit')}
        </button>
      </div>
      <div data-structure-canvas="" hidden={bridge.open} />
      {bridge.renderAuthorView()}
    </div>
  );
}
function mount(initial = fixture()) {
  selectProject(A);
  useAppStore.setState({
    resolvedLocale: 'en-US',
    refreshSceneGraph,
    creativeFields: { scene_graph: initial.graph, episode_outlines: initial.episodeOutlines },
  });
  useStructureStore.setState({
    structureOrder: 'chapter',
    selectedNodeId: null,
  });
  return render(
    <FluentProvider theme={webLightTheme}>
      <ForeshadowAuthorPanel>
        <ForeshadowTestHost />
      </ForeshadowAuthorPanel>
    </FluentProvider>,
  );
}
async function openAuthor() {
  fireEvent.click(screen.getByRole('tab', { name: 'Foreshadowing' }));
  await screen.findByRole('grid', { name: 'Foreshadowing' });
}
function selectPromise(title = 'Old key') {
  fireEvent.click(
    within(screen.getByRole('grid', { name: 'Foreshadowing' }))
      .getByText(title)
      .closest('[data-promise-id]')!,
  );
}
function menuAction(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name }));
}
function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Commit to project' }));
}
function globalSave() {
  return screen.getByRole('button', { name: 'Commit to project' });
}
beforeEach(() => {
  refreshSceneGraph.mockClear();
  useAppStore.setState({ currentProject: null, resolvedLocale: 'en-US', refreshSceneGraph });
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ currentProject: null, refreshSceneGraph: originalRefresh });
  vi.unstubAllGlobals();
});

describe('StructurePage author workspace', () => {
  it('opens the actual entry, keeps the timeline mounted and separates future plans from unknown actual progress', async () => {
    const port = boundary(),
      view = mount();
    const canvas = view.container.querySelector('[data-structure-canvas]');
    expect(canvas).toBeTruthy();
    await openAuthor();
    expect(port.read).toHaveBeenCalledWith({ projectDir: A });
    expect(
      screen.getByText(
        'Actual progress is unverified. Plans and historical records are not textual evidence.',
      ),
    ).toBeTruthy();
    const row = document.querySelector('[data-promise-id="p"]') as HTMLElement;
    expect(within(row).getByText('Chapter 120', { exact: false })).toBeTruthy();
    expect(within(row).queryByText('Paid off')).toBeNull();
    expect(globalSave()).toBeDisabled();
    expect(view.container.querySelector('[data-structure-canvas]')).toBe(canvas);
    expect(document.querySelector('.closure-foreshadow__session-footer')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Chapter order' }));
    expect(view.container.querySelector('[data-structure-canvas]')).toBe(canvas);
  });

  it('commits a new manual subject from the global action without requiring a selected detail', async () => {
    const port = boundary();
    mount();
    await openAuthor();
    fireEvent.click(screen.getByRole('button', { name: 'New local promise' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'A new promise' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create local preview' }));
    expect(screen.queryByRole('complementary', { name: 'Promise details' })).toBeNull();
    expect(globalSave()).toBeEnabled();
    save();
    await screen.findByRole('complementary', { name: 'Promise details' });
    expect(
      within(screen.getByRole('grid', { name: 'Foreshadowing' })).getByText('A new promise'),
    ).toBeTruthy();
    expect(port.commit).toHaveBeenCalledTimes(1);
    expect(port.commit.mock.calls[0][0]).toMatchObject({
      projectDir: A,
      expectedSource: fixture().source,
      actions: [
        { type: 'add_promise', promise: { title: 'A new promise', source_type: 'manual' } },
      ],
    });
    expect(refreshSceneGraph).toHaveBeenCalledTimes(1);
    expect(globalSave()).toBeDisabled();
  });

  it('edits a subject and one arrangement, pauses it and sends the actual author actions with the source baseline', async () => {
    const port = boundary();
    mount();
    await openAuthor();
    selectPromise();
    menuAction('Edit subject');
    fireEvent.change(screen.getByRole('textbox', { name: 'Reader expectation' }), {
      target: { value: 'The author expectation' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply local preview' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Plans' }));
    const plan = document.querySelector('[data-arrangement-id="first"]') as HTMLElement;
    fireEvent.click(within(plan).getByRole('button', { name: 'Edit local arrangement' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Local instruction' }), {
      target: { value: 'Changed first plan' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply local preview' }));
    menuAction('Preview pause');
    save();
    await vi.waitFor(() => expect(refreshSceneGraph).toHaveBeenCalledTimes(1));
    const request = port.commit.mock.calls[0][0];
    expect(request).toMatchObject({
      expectedSource: fixture().source,
      actions: [
        { type: 'add_promise', promise: { id: 'p', summary: 'The author expectation' } },
        { type: 'author_control', promiseId: 'p', operation: 'pause' },
        { type: 'set_arrangement', arrangementId: 'first', next: { note: 'Changed first plan' } },
      ],
    });
    expect(
      port.latest.promiseRegistry!.arrangements!.find((row) => row.id === 'second')!.note,
    ).toBe('Keep the other plan');
    menuAction('Preview author closure');
    save();
    await vi.waitFor(() => expect(port.commit).toHaveBeenCalledTimes(2));
    expect(port.commit.mock.calls[1][0].actions).toEqual([
      expect.objectContaining({ type: 'author_control', operation: 'close' }),
    ]);
  });

  it('shows in-flight and conflict failures, retains drafts and requires explicit source reconciliation', async () => {
    const port = boundary(),
      pending = deferred<PromiseAuthorCommitResult>();
    port.commit.mockImplementationOnce(() => pending.promise);
    mount();
    await openAuthor();
    selectPromise();
    menuAction('Edit subject');
    fireEvent.change(screen.getByRole('textbox', { name: 'Reader expectation' }), {
      target: { value: 'Local expectation' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply local preview' }));
    save();
    expect(
      screen
        .getAllByRole('button', { name: 'Committing' })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    await act(async () =>
      pending.resolve({
        ok: false,
        code: 'source-conflict',
        message: 'Document changed outside this view',
        effect: 'none',
      }),
    );
    expect(
      screen.getByText('Commit failed. Changes are retained; check the source before retrying.'),
    ).toBeTruthy();
    const changed = promiseRegistrySchema.parse(port.latest.promiseRegistry);
    changed.promises[0].summary = 'External expectation';
    port.latest = snapshot(changed, {
      ...port.latest.source,
      revision: '8',
      contentHash: 'c'.repeat(64),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await screen.findByRole('button', { name: 'Reconcile and resume local editing' });
    expect(globalSave()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reconcile and resume local editing' }));
    expect(screen.getByText('Local expectation', { exact: false })).toBeTruthy();
    for (const button of screen.getAllByRole('button', { name: 'Keep local version' }))
      fireEvent.click(button);
    expect(globalSave()).toBeEnabled();
    save();
    await vi.waitFor(() => expect(port.commit).toHaveBeenCalledTimes(2));
    expect(port.commit.mock.calls[1][0].expectedSource.revision).toBe('8');
  });

  it('keeps unknown write effects blocked across refresh and structure view switches', async () => {
    const port = boundary();
    port.commit.mockResolvedValue({
      ok: false,
      code: 'unknown',
      message: 'Awaiting native reconciliation',
      effect: 'unknown',
    });
    mount();
    await openAuthor();
    selectPromise();
    menuAction('Preview author closure');
    save();
    await screen.findByText(
      'The write effect is unknown. Changes are retained and another commit is blocked to avoid duplicate writes.',
    );
    expect(globalSave()).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Chapter order' }));
    await openAuthor();
    expect(globalSave()).toBeDisabled();
    expect(port.commit).toHaveBeenCalledTimes(1);
    expect(refreshSceneGraph).not.toHaveBeenCalled();
    expect(screen.getAllByText('Local preview, not saved').length).toBeGreaterThan(0);
  });

  it('isolates project changes, rejects late reads and restores the original project input', async () => {
    const port = boundary(),
      late = deferred<PromiseWorkspaceReadResult>();
    mount();
    await openAuthor();
    selectPromise();
    menuAction('Edit subject');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Retained A input' },
    });
    port.read.mockImplementationOnce(() => late.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
    port.read.mockResolvedValue({ ok: true, ...fixture('B promise') });
    act(() => selectProject(B));
    await screen.findByText('B promise');
    expect(screen.queryByDisplayValue('Retained A input')).toBeNull();
    await act(async () => late.resolve({ ok: true, ...fixture('Stale A response') }));
    expect(screen.queryByText('Stale A response')).toBeNull();
    port.read.mockResolvedValue({ ok: true, ...fixture() });
    act(() => selectProject(A));
    await vi.waitFor(() =>
      expect(
        within(screen.getByRole('grid', { name: 'Foreshadowing' })).getByText('Old key'),
      ).toBeTruthy(),
    );
    menuAction('Edit subject');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Retained A input');
    expect(port.read).toHaveBeenCalledWith({ projectDir: B });
  });

  it('offers a real retry after read failure and keeps both locale catalogs complete', async () => {
    const port = boundary();
    port.latest.progress.status = 'partial';
    port.read.mockResolvedValueOnce({
      ok: false,
      code: 'source-unavailable',
      message: 'Registered source temporarily unavailable',
      effect: 'none',
    });
    mount();
    await screen.findByText('Read failed', {}, { timeout: 3000 });
    fireEvent.click(screen.getByRole('tab', { name: 'Foreshadowing' }));
    await screen.findByText('Old key');
    expect(
      screen.getByText(
        'The author overview shows partial qualified textual evidence. It does not establish whole-book progress or character knowledge.',
      ),
    ).toBeTruthy();
    expect(port.read.mock.calls.length).toBe(2);
    for (const locale of ['zh-CN', 'en-US'])
      for (const key of promiseMessageKeys) expect(promiseText(locale)(key)).not.toBe(key);
    act(() => useAppStore.setState({ resolvedLocale: 'zh-CN' }));
    expect(screen.getByRole('tab', { name: '伏笔清单' })).toBeTruthy();
  });
});
