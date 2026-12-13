import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AtlasWorkspace as Workspace, CollectionName } from '@closure/shared-contracts/atlas';
import type {
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { atlasMessages } from '../src/features/atlas/messages';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { sharedUiWorkspace } from './atlasSharedUiFixture';

// External Main/event and browser raster boundaries only. These renderer tests
// do not qualify native file IO, native authority or actual pixel rendering.
const project = {
  projectId: '10001',
  path: '/private/files-a',
  name: 'Files A',
  type: 'novel' as const,
};
const session = {
  sessionId: 'main-files-session',
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'main-author',
};
const png = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1kAAAAASUVORK5CYII=',
  ),
  (char) => char.charCodeAt(0),
);
function pngBlob() {
  const blob = new Blob([Uint8Array.from(png)], { type: 'image/png' });
  Object.defineProperty(blob, 'arrayBuffer', { value: async () => Uint8Array.from(png).buffer });
  return blob;
}
const createUrl = vi.fn(() => 'blob:main-preview');
const revokeUrl = vi.fn();
const originalGetContext = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;
function bridge() {
  const authored = sharedUiWorkspace(project.projectId);
  const qualified: { [C in CollectionName]: Record<string, Workspace[C][string]> } =
    structuredClone(authored);
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
  const off = vi.fn();
  const onToolEvent = vi.fn<ClosureDesktopApi['onToolEvent']>((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      off();
    };
  });
  const selected = {
    selectionId: 'main-selected',
    contextRevision: 'main-cut',
    scope: { projectId: project.projectId },
  };
  const readQualified = async <K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K },
  ): Promise<AtlasQualifiedPage<K>> => {
    const collection: Record<string, Workspace[K][string]> = qualified[input.collection];
    return {
      selected,
      page: {
        revision: authored.revision,
        evaluatedScope: selected.scope,
        items: Object.keys(collection).map((key) => collection[key]!),
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      },
    };
  };
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => ({ session, workspace: authored, sourceRevision: 'actual-source' })),
    read: vi.fn(async () => ({ session, workspace: authored, sourceRevision: 'actual-source' })),
    execute: vi.fn(async () => {
      throw new Error('File controls must not manufacture an edit');
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async () => ({ status: 'not-found' })),
    query: vi.fn(async () => ({})),
    sceneReadback: vi.fn<AtlasWorkspaceApi['sceneReadback']>(async () => ({
      revision: 0,
      mapRevision: 0,
      evaluatedScope: selected.scope,
      items: [],
      passages: [],
      unknowns: [],
      usedRefs: [],
      characterKnowledge: 'author-view',
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [],
    })),
    bindingTargets: vi.fn<AtlasWorkspaceApi['bindingTargets']>(async () => ({
      sourceRevision: 'actual-source',
      mapRevision: 0,
      items: [],
      completeness: 'complete',
    })),
    resolveEntry: vi.fn(async () => {
      throw new Error('No file entry target');
    }),
    contextOptions: vi.fn<AtlasWorkspaceApi['contextOptions']>(async (input) => ({
      projectId: project.projectId,
      sourceRevision: 'actual-source',
      mapRevision: authored.revision,
      optionsRevision: 'current-options',
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
      ...(input.horizonId ? { selectedHorizonId: input.horizonId } : {}),
      times: input.horizonId
        ? [{ id: 'unknown', kind: 'unknown', reason: 'No accepted story time' }]
        : [],
      viewpoints: input.horizonId ? [{ id: 'reader', kind: 'reader' }] : [],
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [],
    })),
    selectContext: vi.fn(async () => selected),
    readQualified,
    queryQualified: vi.fn(async () => ({ selected, value: {} })),
    sceneQualified: vi.fn<AtlasWorkspaceApi['sceneQualified']>(async () => ({
      selected,
      scene: {
        revision: 0,
        mapRevision: 0,
        evaluatedScope: selected.scope,
        items: [],
        passages: [],
        unknowns: [],
        usedRefs: [],
        characterKnowledge: 'qualified',
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      },
      beliefFields: [],
    })),
    saveArchive: vi.fn<AtlasWorkspaceApi['saveArchive']>(async () => ({
      status: 'saved',
      revision: authored.revision,
      byteSize: 804,
    })),
    savePng: vi.fn<AtlasWorkspaceApi['savePng']>(async () => ({
      status: 'saved',
      revision: authored.revision,
      byteSize: png.byteLength,
    })),
    openArchive: vi.fn<AtlasWorkspaceApi['openArchive']>(async () => ({
      status: 'ready',
      kind: 'archive',
      previewId: 'main-archive-preview',
      projectId: 'foreign-project',
      revision: 7,
      mapCount: 3,
      assetCount: 2,
      diagnostics: [],
    })),
    chooseBaseImage: vi.fn<AtlasWorkspaceApi['chooseBaseImage']>(async () => ({
      status: 'ready',
      kind: 'base-image',
      previewId: 'main-image-preview',
      mediaType: 'image/png',
      width: 1,
      height: 1,
      byteSize: png.byteLength,
      contentDigest: 'main-digest',
    })),
    readPreviewImage: vi.fn(async () => ({
      mediaType: 'image/png' as const,
      bytes: Uint8Array.from(png),
    })),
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
    listeners,
    off,
    onToolEvent,
    emit(event: { type: string; [key: string]: unknown }) {
      listeners.forEach((listener) => listener(event));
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
async function openFilesMenu() {
  const trigger = await screen.findByRole('button', { name: atlasMessages['en-US'].files.title });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return trigger;
}
async function ready() {
  await openFilesMenu();
  return screen.findByRole('button', { name: 'Save map archive' });
}
async function selectedReading() {
  fireEvent.click(await screen.findByRole('button', { name: 'Qualified audit' }));
  await screen.findByRole('option', { name: /Whole book/ });
  fireEvent.change(screen.getByLabelText('Chapter horizon (H)'), { target: { value: 'whole' } });
  await screen.findByRole('option', { name: /No accepted story time/ });
  fireEvent.change(screen.getByLabelText('Story time (T)'), { target: { value: 'unknown' } });
  fireEvent.change(screen.getByLabelText('Viewpoint (POV)'), { target: { value: 'reader' } });
  fireEvent.click(screen.getByRole('button', { name: 'Read selected context' }));
  return screen.findByRole('region', { name: 'Qualified atlas reading' });
}
beforeEach(() => {
  createUrl.mockClear();
  revokeUrl.mockClear();
  const OriginalUrl = URL;
  vi.stubGlobal(
    'URL',
    class extends OriginalUrl {
      static createObjectURL = createUrl;
      static revokeObjectURL = revokeUrl;
    },
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  // Minimal browser paint boundary; no substitute/offscreen Canvas is created.
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => ({
      setTransform() {},
      clearRect() {},
      fillRect() {},
      setLineDash() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      fill() {},
      stroke() {},
      arc() {},
      fillText() {},
    }),
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(pngBlob()),
  );
  localStorage.clear();
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'en-US', worldMapTarget: null });
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalGetContext);
});

describe('atlas files and invalidation', () => {
  it('saves through the fixed Main archive dialog with real session and fresh request IDs', async () => {
    const test = bridge();
    mount();
    fireEvent.click(await ready());
    expect(await screen.findByText('Saved revision 0 · 804 bytes')).toBeVisible();
    const input = vi.mocked(test.api.saveArchive).mock.calls[0]![0];
    expect(input).toEqual({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
    });
    expect(input.requestId).not.toBe(vi.mocked(test.api.read).mock.calls[0]![0].requestId);
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('shows Main dialog cancellation without reporting a saved archive', async () => {
    const test = bridge();
    vi.mocked(test.api.saveArchive).mockResolvedValue({ status: 'cancelled' });
    mount();
    fireEvent.click(await ready());
    expect(await screen.findByText('File dialog cancelled.')).toBeVisible();
    expect(screen.queryByText(/Saved revision/)).toBeNull();
  });
  it('shows rejected saves with the actual message and no success state', async () => {
    const test = bridge();
    vi.mocked(test.api.saveArchive).mockResolvedValue({
      status: 'rejected',
      message: 'Native revision changed',
    });
    mount();
    fireEvent.click(await ready());
    expect(await screen.findByText('Native revision changed')).toBeVisible();
    expect(screen.queryByText(/Saved revision/)).toBeNull();
  });
  it('retains writeCompleted and requires destination acknowledgement before another save', async () => {
    const test = bridge();
    vi.mocked(test.api.saveArchive).mockResolvedValue({
      status: 'rejected',
      message: 'Final source guard changed',
      writeCompleted: true,
    });
    mount();
    fireEvent.click(await ready());
    expect(
      await screen.findByText('The file was written, but final confirmation failed.'),
    ).toBeVisible();
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Save map archive' })).toBeDisabled();
    expect(test.api.saveArchive).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'I checked the destination' }));
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Save map archive' })).toBeEnabled();
  });
  it('keeps an unconfirmed save visible through reconnect without blind retry or lost drafts', async () => {
    const test = bridge();
    mount();
    await ready();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', { name: /Hall/ }),
    );
    const input = screen
      .getAllByLabelText('Place name')
      .find((element) => element instanceof HTMLInputElement && element.value === 'Hall')!;
    fireEvent.change(input, { target: { value: 'Retained file draft' } });
    vi.mocked(test.api.saveArchive).mockRejectedValue(new Error('Save acknowledgement lost'));
    await openFilesMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Save map archive' }));
    expect(
      await screen.findByText(
        'The save outcome is unconfirmed. Check the destination before saving again.',
      ),
    ).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue('Retained file draft');
    expect(input.isConnected).toBe(true);
    expect(test.api.saveArchive).toHaveBeenCalledTimes(1);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Save map archive' })).toBeDisabled();
  });
  it('shows archive metadata and diagnostics while leaving native apply pending', async () => {
    const test = bridge();
    vi.mocked(test.api.openArchive).mockResolvedValue({
      status: 'ready',
      kind: 'archive',
      previewId: 'archive-only',
      projectId: 'foreign-project',
      revision: 7,
      mapCount: 3,
      assetCount: 2,
      diagnostics: [{ code: 'archive-note', message: 'Bindings require review' }],
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview map archive' }));
    expect(
      await screen.findByText('Project foreign-project · revision 7 · 3 maps · 2 assets'),
    ).toBeVisible();
    expect(screen.getByText('archive-note: Bindings require review')).toBeVisible();
    expect(
      screen.getByText('Archive contents have not been applied to this project.'),
    ).toBeVisible();
    expect(test.api.execute).not.toHaveBeenCalled();
    expect(test.authored.projectId).toBe(project.projectId);
  });
  it('shows needs mapping and discards only the returned Main preview locator', async () => {
    const test = bridge();
    vi.mocked(test.api.openArchive).mockResolvedValue({
      status: 'needs-mapping',
      kind: 'archive',
      previewId: 'needs-map',
      diagnostics: [{ code: 'unmapped-card', message: 'Location ID is not mapped' }],
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview map archive' }));
    await screen.findByText(
      'This archive needs location or scene mapping before it can be imported.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Discard preview' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'File preview' })).toBeNull());
    expect(vi.mocked(test.api.discardPreview).mock.calls[0]![0]).toEqual({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
      previewId: 'needs-map',
    });
  });
  it('previews actual Main image bytes and revokes their object URL after discard', async () => {
    const test = bridge();
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
    expect(await screen.findByRole('img', { name: 'Selected base image preview' })).toHaveAttribute(
      'src',
      'blob:main-preview',
    );
    expect(screen.getByText(`1 × 1 · ${png.byteLength} bytes`)).toBeVisible();
    expect(vi.mocked(test.api.readPreviewImage).mock.calls[0]![0].previewId).toBe(
      'main-image-preview',
    );
    expect(createUrl).toHaveBeenCalledWith(expect.any(Blob));
    expect(screen.getByText('This image has not been added to the map.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Discard preview' }));
    await waitFor(() => expect(revokeUrl).toHaveBeenCalledWith('blob:main-preview'));
    expect(test.api.execute).not.toHaveBeenCalled();
    expect(test.authored.assets).toEqual({});
  });
  it('does not request image bytes after a cancelled image dialog', async () => {
    const test = bridge();
    vi.mocked(test.api.chooseBaseImage).mockResolvedValue({ status: 'cancelled' });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
    await screen.findByText('File dialog cancelled.');
    expect(test.api.readPreviewImage).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });
  it('shows rejected preview diagnostics without inventing an image', async () => {
    const test = bridge();
    vi.mocked(test.api.chooseBaseImage).mockResolvedValue({
      status: 'rejected',
      message: 'Image decode rejected',
      diagnostics: [{ code: 'image-format', message: 'Unsupported image bytes' }],
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
    await screen.findByText('Image decode rejected');
    expect(screen.getByText('image-format: Unsupported image bytes')).toBeVisible();
    expect(screen.queryByRole('img')).toBeNull();
  });
  it('exports only the mounted author Canvas toBlob PNG with its actual map and authored revision', async () => {
    const test = bridge();
    test.authored.revision = 9;
    mount();
    await ready();
    const authorCanvas = screen.getByLabelText('Atlas canvas');
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    await screen.findByText(`Saved revision 9 · ${png.byteLength} bytes`);
    const call = vi.mocked(test.api.savePng).mock.calls[0]![0];
    expect(call.image).toEqual({ mapId: 'inn', revision: 9, bytes: png });
    expect(vi.mocked(HTMLCanvasElement.prototype.toBlob).mock.instances[0]).toBe(authorCanvas);
    expect(vi.mocked(HTMLCanvasElement.prototype.toBlob).mock.calls[0]![1]).toBe('image/png');
    expect(test.api.saveArchive).not.toHaveBeenCalled();
  });
  it('does not call Main savePng when the actual author Canvas cannot produce a blob', async () => {
    const test = bridge();
    vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementation((callback) => callback(null));
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    await screen.findByText(
      'The current author canvas cannot provide a PNG. Open the map and try again.',
    );
    expect(test.api.savePng).not.toHaveBeenCalled();
  });
  it('cancels a late PNG capture when an actual project file event changes the authored revision', async () => {
    const test = bridge();
    let finish: BlobCallback | undefined;
    vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementation((callback) => {
      finish = callback;
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    test.authored.revision = 1;
    act(() =>
      test.emit({
        type: 'file:changed',
        projectPath: project.path,
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      }),
    );
    await waitFor(() => expect(test.api.read).toHaveBeenCalledTimes(2));
    await act(async () => finish?.(pngBlob()));
    expect(test.api.savePng).not.toHaveBeenCalled();
  });
  it('never offers historical Canvas export and returns to the same author Canvas for PNG', async () => {
    const test = bridge();
    mount();
    await ready();
    const author = screen.getByLabelText('Atlas canvas');
    const region = await selectedReading();
    fireEvent.change(within(region).getByLabelText('Qualified map'), { target: { value: 'inn' } });
    expect(
      within(screen.getByRole('region', { name: 'Qualified map canvas' })).getByLabelText(
        'Qualified map canvas',
      ),
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Export viewport PNG' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    expect(screen.getByLabelText('Atlas canvas')).toBe(author);
    await openFilesMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    await waitFor(() => expect(test.api.savePng).toHaveBeenCalledTimes(1));
    expect(vi.mocked(HTMLCanvasElement.prototype.toBlob).mock.instances[0]).toBe(author);
  });
  it('cancels the actual pending image RPC on source invalidation and drops late preview bytes', async () => {
    const test = bridge();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(test.api.readPreviewImage).mockImplementation(async () => {
      await wait;
      return { mediaType: 'image/png', bytes: Uint8Array.from(png) };
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
    await waitFor(() => expect(test.api.readPreviewImage).toHaveBeenCalledTimes(1));
    const pendingId = vi.mocked(test.api.readPreviewImage).mock.calls[0]![0].requestId;
    act(() => test.emit({ type: 'file:changed', projectPath: project.path, path: 'project.yaml' }));
    await waitFor(() =>
      expect(
        vi.mocked(test.api.cancel).mock.calls.some((call) => call[0].targetRequestId === pendingId),
      ).toBe(true),
    );
    await act(async () => release());
    expect(screen.queryByRole('img')).toBeNull();
    expect(createUrl).not.toHaveBeenCalled();
  });
  it('withdraws reading evidence on same project source events even without a map revision increase', async () => {
    const test = bridge();
    mount();
    await selectedReading();
    const initial = vi.mocked(test.api.contextOptions).mock.calls.length;
    act(() =>
      test.emit({
        type: 'file:changed',
        projectPath: project.path,
        path: 'project.yaml',
        paths: ['project.yaml'],
      }),
    );
    expect(screen.queryByRole('region', { name: 'Qualified atlas reading' })).toBeNull();
    await waitFor(() => expect(test.api.contextOptions).toHaveBeenCalledTimes(initial + 1));
    expect(screen.getByLabelText('Chapter horizon (H)')).toHaveValue('');
    expect(test.authored.revision).toBe(0);
    for (const type of ['outline:changed', 'chapter:changed', 'git:changed']) {
      const previous = vi.mocked(test.api.contextOptions).mock.calls.length;
      act(() => test.emit({ type, projectPath: project.path }));
      await waitFor(() => expect(test.api.contextOptions).toHaveBeenCalledTimes(previous + 1));
    }
  });
  it('ignores other project and unscoped events instead of assigning them to the active selection', async () => {
    const test = bridge();
    mount();
    await selectedReading();
    const count = vi.mocked(test.api.contextOptions).mock.calls.length;
    act(() => {
      test.emit({ type: 'file:changed', projectPath: '/private/files-b', path: 'project.yaml' });
      test.emit({ type: 'git:changed' });
      test.emit({ type: 'memory:changed', projectPath: project.path });
    });
    expect(screen.getByRole('region', { name: 'Qualified atlas reading' })).toBeVisible();
    expect(test.api.contextOptions).toHaveBeenCalledTimes(count);
  });
  it('refreshes the same author input node on project events and removes only its own subscriptions', async () => {
    const test = bridge();
    const mounted = mount();
    await ready();
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', { name: /Hall/ }),
    );
    const input = screen
      .getAllByLabelText('Place name')
      .find((element) => element instanceof HTMLInputElement && element.value === 'Hall')!;
    fireEvent.change(input, { target: { value: 'Event-retained draft' } });
    act(() =>
      test.emit({
        type: 'file:changed',
        projectPath: '/private/files-a/',
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      }),
    );
    await waitFor(() => expect(test.api.read).toHaveBeenCalledTimes(2));
    expect(input).toHaveValue('Event-retained draft');
    expect(input.isConnected).toBe(true);
    const callbacks = [...test.listeners];
    mounted.unmount();
    await act(async () => {});
    expect(test.listeners.size).toBe(0);
    expect(test.off).toHaveBeenCalled();
    const reads = vi.mocked(test.api.read).mock.calls.length;
    act(() =>
      callbacks.forEach((listener) =>
        listener({ type: 'file:changed', projectPath: project.path, path: 'maps/atlas.json' }),
      ),
    );
    expect(test.api.read).toHaveBeenCalledTimes(reads);
  });
});
