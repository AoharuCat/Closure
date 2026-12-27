import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyAtlasCommand,
  createEmptyAtlas,
  redoAtlasCommand,
  undoAtlasCommand,
  type AtlasWorkspace as Workspace,
  type RepositoryDelivery,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasEntryResolution,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { createAtlasWorkspaceHost } from '../src/features/atlas/atlasWorkspaceHost';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiWorkspace } from './atlasSharedUiFixture';

// Main/preload is the explicit external substitute. Its native envelope is a
// typed DTO fixture only: these are renderer tests, not native write/proof tests.
const project = {
  projectId: 'registered-work',
  path: '/private/atlas-author-a',
  name: 'A',
  type: 'novel' as const,
};
const session = {
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'actual-api-actor',
  sessionId: 'actual-main-slot',
};
const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);

function bridge(initial: Workspace = createEmptyAtlas(project.projectId)) {
  let workspace = initial;
  let delivery: RepositoryDelivery | undefined;
  const read = () => ({
    session: { ...session },
    workspace: structuredClone(workspace),
    sourceRevision: `opaque-main-source-${workspace.revision}`,
  });
  const settled = (): AtlasAuthorDelivery => ({
    status: 'settled',
    delivery: delivery!,
    native: { conversationId: 'test-main-conversation', occurrenceKey: 'test-main-occurrence' },
  });
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => read()),
    read: vi.fn(async () => read()),
    execute: vi.fn(async (input) => {
      const request = input.request;
      const result =
        request.kind === 'edit'
          ? applyAtlasCommand(workspace, request.command)
          : request.kind === 'undo'
            ? undoAtlasCommand(workspace, request.targetOperationId, request.identity)
            : redoAtlasCommand(workspace, request.targetOperationId, request.identity);
      workspace = result.workspace;
      delivery = {
        receipt: result.receipt,
        warnings: [
          {
            code: 'secondary-effect',
            message: 'The atlas was saved, but the secondary refresh needs attention.',
          },
        ],
      };
      return settled();
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async (input) =>
      delivery?.receipt.operationId === input.operationId ? settled() : { status: 'not-found' },
    ),
    query: vi.fn(async () => {
      throw new Error('No query requested by this author test');
    }),
    sceneReadback: vi.fn(async () => {
      throw new Error('No qualified scene requested by this author test');
    }),
    bindingTargets: vi.fn<AtlasWorkspaceApi['bindingTargets']>(async () => ({
      sourceRevision: 'test-source-current',
      mapRevision: workspace.revision,
      items: [],
      completeness: 'complete',
    })),
    resolveEntry: vi.fn<AtlasWorkspaceApi['resolveEntry']>(async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'test-source-current',
      mapRevision: workspace.revision,
      status: 'unmapped',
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
    read,
    settled,
    get workspace() {
      return workspace;
    },
  };
}
function mount(strict = false) {
  const element = (
    <ClosureFluentProvider>
      <AtlasWorkspace />
    </ClosureFluentProvider>
  );
  return render(strict ? <StrictMode>{element}</StrictMode> : element);
}
function seeded() {
  return sharedUiWorkspace(project.projectId);
}
async function selectHall() {
  fireEvent.click(await screen.findByRole('button', { name: /^Hall ·/ }));
}
function openLocation(id = 'actual-card-id') {
  act(() =>
    useAppStore.getState().openWorldMap(project.path, { kind: 'location-card', assetCardId: id }),
  );
}
function entryReply(
  input: Parameters<AtlasWorkspaceApi['resolveEntry']>[0],
  status: AtlasEntryResolution['status'],
  matches: AtlasEntryResolution['matches'],
): AtlasEntryResolution {
  return {
    requestId: input.requestId,
    target: input.target,
    sourceRevision: 'test-source-current',
    mapRevision: 0,
    status,
    matches,
  };
}
const hallFocus = { mapId: 'inn', objectId: 'hall', featureId: 'view-hall', floorId: 'one' };

beforeEach(() => {
  canvas.mockClear();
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

describe('atlas author workspace', () => {
  it('opens the actual session and uses its actor for the real editor initialize command', async () => {
    const test = bridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Create first map' }));
    await waitFor(() => expect(test.workspace.revision).toBe(1));
    const input = vi.mocked(test.api.execute).mock.calls[0]![0];
    expect(input.sessionId).toBe(session.sessionId);
    expect(input.request.kind).toBe('edit');
    if (input.request.kind !== 'edit') throw new Error('Expected editor command');
    expect(input.request.command.actor.id).toBe(session.actorId);
    expect(input.request.command.projectId).toBe(session.projectId);
  });

  it('shows actual delivery warnings next to a settled receipt', async () => {
    const test = bridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Create first map' }));
    expect(
      await screen.findByText('The atlas was saved, but the secondary refresh needs attention.'),
    ).toBeVisible();
    expect(screen.getByText('The operation returned these warnings')).toBeVisible();
    expect(test.workspace.revision).toBe(1);
  });

  it('does not fabricate a receipt for unknown and reconciles only the original operation', async () => {
    const test = bridge();
    const execute = vi.mocked(test.api.execute).getMockImplementation()!;
    vi.mocked(test.api.execute).mockImplementation(async (input) => {
      const actual = await execute(input);
      if (actual.status !== 'settled') throw new Error('Expected settled test service result');
      return {
        status: 'unknown',
        operationId: actual.delivery.receipt.operationId,
        reason: 'Delivery could not be confirmed',
      };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Create first map' }));
    expect(await screen.findByText('Delivery could not be confirmed')).toBeVisible();
    expect(document.querySelector('[data-receipt]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await waitFor(() => expect(screen.queryByText('Delivery could not be confirmed')).toBeNull());
    const original = vi.mocked(test.api.execute).mock.calls[0]![0].request;
    if (original.kind !== 'edit') throw new Error('Expected edit');
    expect(vi.mocked(test.api.reconcile).mock.calls[0]![0].operationId).toBe(
      original.command.operationId,
    );
    expect(test.api.execute).toHaveBeenCalledTimes(1);
  });

  it('requires explicit same-operation retry after native reconciliation reports not-found', async () => {
    const test = bridge();
    vi.mocked(test.api.execute).mockImplementationOnce(async (input) => {
      if (input.request.kind !== 'edit') throw new Error('Expected edit');
      return {
        status: 'unknown',
        operationId: input.request.command.operationId,
        reason: 'No confirmed result',
      };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Create first map' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check original operation' }));
    expect(
      await screen.findByText(
        'No recorded outcome was found. Retry the original action with the same operation identity.',
      ),
    ).toBeVisible();
    expect(test.api.execute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry last action' }));
    await waitFor(() => expect(test.workspace.revision).toBe(1));
    const requests = vi.mocked(test.api.execute).mock.calls.map((call) => call[0]);
    expect(requests[1]!.request).toEqual(requests[0]!.request);
    expect(requests[1]!.requestId).not.toBe(requests[0]!.requestId);
  });

  it('keeps dirty inputs mounted and read-only through unavailable and reconnect', async () => {
    const test = bridge(seeded());
    mount();
    await selectHall();
    const input = screen.getByLabelText('Place name');
    const mapInput = screen.getByLabelText('New map name');
    fireEvent.change(input, { target: { value: 'Keep this author draft' } });
    fireEvent.change(mapInput, { target: { value: 'Pending map title' } });
    vi.mocked(test.api.read).mockRejectedValueOnce(new Error('Temporary read interruption'));
    fireEvent.click(screen.getByRole('button', { name: 'Read latest' }));
    expect(await screen.findByText(/Your drafts are kept; editing is paused/)).toBeVisible();
    expect(screen.getByLabelText('Place name')).toBe(input);
    expect(input).toHaveValue('Keep this author draft');
    expect(mapInput).toHaveValue('Pending map title');
    expect(mapInput).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() => expect(mapInput).toBeEnabled());
    expect(screen.getByLabelText('Place name')).toBe(input);
    expect(input).toHaveValue('Keep this author draft');
    expect(mapInput).toHaveValue('Pending map title');
  });

  it('retries confirmed readback without executing the committed operation again', async () => {
    const test = bridge();
    mount();
    await screen.findByRole('button', { name: 'Create first map' });
    vi.mocked(test.api.read).mockRejectedValueOnce(new Error('Readback unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Create first map' }));
    await screen.findByRole('button', { name: 'Reconnect atlas' });
    expect(test.api.execute).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Reconnect atlas' })).toBeNull(),
    );
    expect(test.api.execute).toHaveBeenCalledTimes(1);
    expect(test.api.reconcile).not.toHaveBeenCalled();
    expect(test.workspace.revision).toBe(1);
  });

  it('handles StrictMode setup replay and closes only the Main feature session on actual unmount', async () => {
    const test = bridge();
    const view = mount(true);
    await screen.findByRole('button', { name: 'Create first map' });
    expect(test.api.close).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => {});
    expect(test.api.close).toHaveBeenCalledTimes(1);
    expect(vi.mocked(test.api.close).mock.calls[0]![0]).toMatchObject({
      projectPath: project.path,
      sessionId: session.sessionId,
    });
  });

  it('allocates distinct RPC UUIDs and targets the exact sent request when cancelled', async () => {
    const test = bridge();
    let release!: (read: ReturnType<typeof test.read>) => void;
    const pending = new Promise<ReturnType<typeof test.read>>((resolve) => {
      release = resolve;
    });
    vi.mocked(test.api.open).mockReturnValueOnce(pending);
    const host = createAtlasWorkspaceHost(project.path, test.api, vi.fn());
    const abort = new AbortController();
    const operation = host.open(abort.signal);
    abort.abort();
    await waitFor(() => expect(test.api.cancel).toHaveBeenCalledTimes(1));
    const sent = vi.mocked(test.api.open).mock.calls[0]![0];
    const cancelled = vi.mocked(test.api.cancel).mock.calls[0]![0];
    expect(cancelled.targetRequestId).toBe(sent.requestId);
    expect(cancelled.requestId).not.toBe(sent.requestId);
    expect(cancelled.requestId).toMatch(/^[0-9a-f-]{36}$/);
    release(test.read());
    await expect(operation).rejects.toThrow();
    await host.close();
  });

  it('does not mount an editable atlas when initial bootstrap is unavailable', async () => {
    const test = bridge();
    vi.mocked(test.api.open).mockRejectedValueOnce(new Error('atlas:bridge-unavailable'));
    mount();
    expect(await screen.findByRole('button', { name: 'Reconnect atlas' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create first map' })).toBeNull();
    expect(test.api.execute).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    expect(await screen.findByRole('button', { name: 'Create first map' })).toBeEnabled();
  });

  it('routes editor undo and redo through the actual native execute kinds', async () => {
    const test = bridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Create first map' }));
    const undo = await screen.findByRole('button', { name: 'Undo' });
    await waitFor(() => expect(undo).toBeEnabled());
    fireEvent.click(undo);
    const redo = screen.getByRole('button', { name: 'Redo' });
    await waitFor(() => expect(redo).toBeEnabled());
    fireEvent.click(redo);
    await waitFor(() => expect(vi.mocked(test.api.execute).mock.calls).toHaveLength(3));
    expect(vi.mocked(test.api.execute).mock.calls.map((call) => call[0].request.kind)).toEqual([
      'edit',
      'undo',
      'redo',
    ]);
  });

  it('uses the current project lifetime without carrying an editable session into another project', async () => {
    const test = bridge(seeded());
    mount();
    await selectHall();
    fireEvent.change(screen.getByLabelText('Place name'), { target: { value: 'Only project A' } });
    act(() =>
      useAppStore.setState({
        currentProject: { ...project, projectId: 'work-b', path: '/private/atlas-author-b' },
      }),
    );
    await waitFor(() => expect(screen.queryByDisplayValue('Only project A')).toBeNull());
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('does not issue selected temporal or scene qualification from author controls', async () => {
    const test = bridge();
    mount();
    await screen.findByRole('button', { name: 'Create first map' });
    expect(screen.getByRole('tab', { name: 'Design baseline' })).toBeVisible();
    expect(test.api.sceneReadback).not.toHaveBeenCalled();
    expect(test.api.query).not.toHaveBeenCalled();
  });

  it('resolves the literal location card identity and focuses the exact returned feature', async () => {
    const test = bridge(seeded());
    vi.mocked(test.api.resolveEntry).mockImplementation(async (input) =>
      entryReply(input, 'ready', [hallFocus]),
    );
    openLocation();
    mount();
    expect(await screen.findByText('This entry is selected on the map.')).toBeVisible();
    expect(screen.getByLabelText('Place name')).toHaveValue('Hall');
    expect(vi.mocked(test.api.resolveEntry).mock.calls[0]![0].target).toEqual({
      kind: 'location-card',
      assetCardId: 'actual-card-id',
    });
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('requires an explicit choice for ambiguous map matches and retains drafts and drawing input', async () => {
    const workspace = seeded();
    workspace.maps.annex = { ...workspace.maps.inn!, mapId: 'annex', title: 'Annex map' };
    workspace.layers.annex = { ...workspace.layers.rooms!, layerId: 'annex', mapId: 'annex' };
    workspace.features['annex-kitchen'] = {
      ...workspace.features['view-kitchen']!,
      featureId: 'annex-kitchen',
      mapId: 'annex',
      layerId: 'annex',
    };
    const test = bridge(workspace);
    mount();
    await selectHall();
    fireEvent.change(screen.getByLabelText('Place name'), {
      target: { value: 'Retained Hall draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add place card' }));
    fireEvent.click(screen.getByRole('button', { name: 'Drawing coordinates' }));
    const points = screen.getByLabelText('Drawing coordinates');
    fireEvent.change(points, { target: { value: '[{"x":4,' } });
    vi.mocked(test.api.resolveEntry).mockImplementation(async (input) =>
      entryReply(input, 'ambiguous', [
        hallFocus,
        { mapId: 'annex', objectId: 'kitchen', featureId: 'annex-kitchen', floorId: 'one' },
      ]),
    );
    openLocation();
    const choices = await screen.findByRole('group', { name: 'Map views for this entry' });
    expect(screen.getByLabelText('Place name')).toHaveValue('Retained Hall draft');
    fireEvent.click(
      within(choices).getByRole('button', { name: 'Annex map · Kitchen · First floor' }),
    );
    expect(screen.getByLabelText('Place name')).toHaveValue('Kitchen');
    expect(screen.getByLabelText('Drawing coordinates')).toBe(points);
    expect(points).toHaveValue('[{"x":4,');
    fireEvent.click(within(choices).getByRole('button', { name: 'Inn map · Hall · First floor' }));
    expect(screen.getByLabelText('Place name')).toHaveValue('Hall');
    expect(points).toHaveValue('[{"x":4,');
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('shows native unmapped without creating or guessing a map', async () => {
    const test = bridge();
    openLocation();
    mount();
    expect(await screen.findByText(/This entry exists but has no map view yet/)).toBeVisible();
    expect(test.api.execute).not.toHaveBeenCalled();
    expect(test.workspace.maps).toEqual({});
  });

  it('shows native missing without guessing a replacement identity', async () => {
    const test = bridge(seeded());
    vi.mocked(test.api.resolveEntry).mockImplementation(async (input) =>
      entryReply(input, 'missing', []),
    );
    openLocation('removed-id');
    mount();
    expect(
      await screen.findByText('This entry is no longer available in the current project.'),
    ).toBeVisible();
    expect(screen.queryByLabelText('Place name')).toBeNull();
    expect(test.api.execute).not.toHaveBeenCalled();
  });

  it('ignores late entry replies across A B A and cancels the exact superseded RPC', async () => {
    const test = bridge(seeded());
    let finish!: (result: AtlasEntryResolution) => void;
    vi.mocked(test.api.resolveEntry)
      .mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            finish = resolve;
            expect(input.target).toEqual({ kind: 'location-card', assetCardId: 'A' });
          }),
      )
      .mockImplementation(async (input) =>
        entryReply(input, 'ready', [
          { ...hallFocus, objectId: 'kitchen', featureId: 'view-kitchen' },
        ]),
      );
    openLocation('A');
    mount();
    await waitFor(() => expect(test.api.resolveEntry).toHaveBeenCalledTimes(1));
    const original = vi.mocked(test.api.resolveEntry).mock.calls[0]![0];
    openLocation('B');
    await waitFor(() => expect(test.api.resolveEntry).toHaveBeenCalledTimes(2));
    openLocation('A');
    await waitFor(() => expect(test.api.resolveEntry).toHaveBeenCalledTimes(3));
    await act(async () => finish(entryReply(original, 'ready', [hallFocus])));
    expect(screen.getByLabelText('Place name')).toHaveValue('Kitchen');
    expect(
      vi
        .mocked(test.api.cancel)
        .mock.calls.some((call) => call[0].targetRequestId === original.requestId),
    ).toBe(true);
    expect(
      new Set(vi.mocked(test.api.resolveEntry).mock.calls.map((call) => call[0].requestId)).size,
    ).toBe(3);
  });

  it('forwards the actual scene ID without deriving it from a title or index', async () => {
    const test = bridge(seeded());
    mount();
    await selectHall();
    act(() =>
      useAppStore
        .getState()
        .openWorldMap(project.path, { kind: 'scene', actualsceneId: 'literal-scene-node-42' }),
    );
    await waitFor(() => expect(test.api.resolveEntry).toHaveBeenCalledTimes(1));
    expect(vi.mocked(test.api.resolveEntry).mock.calls[0]![0].target).toEqual({
      kind: 'scene',
      actualsceneId: 'literal-scene-node-42',
    });
  });

  it('hydrates directly from atlas:open without firing a duplicate atlas:read on initial mount', async () => {
    const test = bridge(seeded());
    mount();
    await selectHall();
    expect(test.api.open).toHaveBeenCalledTimes(1);
    expect(test.api.read).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Read latest' }));
    await waitFor(() => expect(test.api.read).toHaveBeenCalledTimes(1));
  });

  it('refuses a stale native focus revision and keeps the current author draft', async () => {
    const test = bridge(seeded());
    mount();
    await selectHall();
    fireEvent.change(screen.getByLabelText('Place name'), {
      target: { value: 'Keep on original object' },
    });
    vi.mocked(test.api.resolveEntry).mockImplementation(async (input) => ({
      ...entryReply(input, 'ready', [
        { ...hallFocus, objectId: 'kitchen', featureId: 'view-kitchen' },
      ]),
      mapRevision: 99,
    }));
    openLocation();
    await screen.findByText(/The atlas changed while locating this entry/);
    expect(screen.getByLabelText('Place name')).toHaveValue('Keep on original object');
    expect(test.api.execute).not.toHaveBeenCalled();
  });
});
