import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  applyAtlasCommand,
  createEmptyAtlas,
  type AtlasWorkspace as Workspace,
  type BaseImagePlacementV1,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasManagedImage,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';

// Explicit external Main/event, browser decoder, URL and raster boundaries.
// These tests exercise the real renderer; no native asset adoption, decoding,
// pixel result, native write/proof or App installation is claimed. Decoder
// sizes are controlled separately for mismatch and normalized-resize probes.
const project = {
  projectId: 'base-image-work',
  path: '/private/base-image-a',
  name: 'Base image A',
  type: 'novel' as const,
};
const session = {
  sessionId: 'main-image-slot',
  projectId: project.projectId,
  projectPath: project.path,
  actorId: 'main-author',
};
const png = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  ),
  (character) => character.charCodeAt(0),
);
const digest = createHash('sha256').update(png).digest('hex');
function pngBlob() {
  const blob = new Blob([Uint8Array.from(png)], { type: 'image/png' });
  Object.defineProperty(blob, 'arrayBuffer', { value: async () => Uint8Array.from(png).buffer });
  return blob;
}
const placement: BaseImagePlacementV1 = {
  schemaVersion: 1,
  frameId: 'local',
  origin: { x: 10, y: 20 },
  xAxis: { x: 100, y: 20 },
  yAxis: { x: -30, y: 80 },
};
function held() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
let urlCounter = 0;
const urls = vi.fn(() => `blob:managed-${++urlCounter}`);
const revoke = vi.fn();
const images: HTMLImageElement[] = [];
let decodeWidth = 1,
  decodeHeight = 1;
const decodeSteps: Array<() => Promise<void>> = [];
const originalContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
function contextBoundary() {
  const order: string[] = [];
  return {
    order,
    setTransform: vi.fn(),
    clearRect: vi.fn(() => order.push('clear')),
    fillRect: vi.fn(() => order.push('fill')),
    save: vi.fn(),
    restore: vi.fn(),
    transform: vi.fn(),
    drawImage: vi.fn(
      (_image: CanvasImageSource, _x: number, _y: number, _width: number, _height: number) =>
        order.push('image'),
    ),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(() => order.push('geometry')),
    fillText: vi.fn(),
  };
}
const contexts = new Map<HTMLCanvasElement, ReturnType<typeof contextBoundary>>();
function authored() {
  const workspace = createEmptyAtlas(project.projectId);
  workspace.domains.plane = {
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
      generate: [],
    },
    ruleRefs: [],
  };
  workspace.frames.local = {
    frameId: 'local',
    version: 0,
    domainId: 'plane',
    spaceKind: 'schematic',
    unit: null,
    precision: 'schematic',
  };
  workspace.maps['map-a'] = {
    mapId: 'map-a',
    version: 0,
    title: 'Current map',
    viewKind: 'region',
    domainId: 'plane',
    frameId: 'local',
    submapLinks: [],
    baseImageRef: 'asset-a',
    baseImagePlacement: structuredClone(placement),
  };
  workspace.layers.ground = {
    layerId: 'ground',
    version: 0,
    mapId: 'map-a',
    title: 'Ground',
    order: 0,
    visible: true,
    locked: false,
  };
  workspace.assets['asset-a'] = {
    assetId: 'asset-a',
    version: 1,
    relativePath: 'assets/base.png',
    mediaType: 'image/png',
    contentDigest: digest,
    byteSize: png.length,
    origin: 'external-current-author-fixture',
  };
  workspace.objects.hall = {
    objectId: 'hall',
    version: 0,
    title: 'Hall',
    kind: 'landmark',
    domainId: 'plane',
    frameId: 'local',
    geometry: { type: 'point', point: { x: 3, y: 4 } },
    authored: true,
    adoption: 'adopted',
    sourceRefs: [],
  };
  workspace.features.hall = {
    featureId: 'hall',
    version: 0,
    mapId: 'map-a',
    layerId: 'ground',
    objectId: 'hall',
    presentation: {},
  };
  return workspace;
}
function bridge() {
  let workspace = authored(),
    delivery: AtlasAuthorDelivery | undefined;
  const dimensions = { width: 1, height: 1 };
  const native = {
    conversationId: 'external-main-double',
    occurrenceKey: 'external-occurrence-double',
  };
  const read = () => ({
    session,
    workspace: structuredClone(workspace),
    sourceRevision: `source-${workspace.revision}`,
  });
  const managed = (
    input: Pick<
      Parameters<AtlasWorkspaceApi['readManagedImage']>[0],
      'mapId' | 'revision' | 'assetId'
    > = { mapId: 'map-a', revision: workspace.revision, assetId: 'asset-a' },
  ): AtlasManagedImage => {
    const asset = workspace.assets[input.assetId]!;
    return {
      ...input,
      assetVersion: asset.version,
      contentDigest: asset.contentDigest,
      mediaType: asset.mediaType,
      ...dimensions,
      bytes: Uint8Array.from(png),
    };
  };
  const listeners = new Set<(event: { type: string; [key: string]: unknown }) => void>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const selected = {
    selectionId: 'qualified-main-locator',
    contextRevision: 'qualified-main-source',
    scope: { projectId: project.projectId },
  };
  const qualifiedRead = async <K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>> => {
    const qualified: { [C in CollectionName]: Record<string, Workspace[C][string]> } =
      structuredClone(workspace);
    const collection: Record<string, Workspace[K][string]> = qualified[input.collection];
    return {
      selected,
      page: {
        revision: workspace.revision,
        evaluatedScope: selected.scope,
        items: Object.values(collection),
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      },
    };
  };
  const api: AtlasWorkspaceApi = {
    open: vi.fn(async () => read()),
    read: vi.fn(async () => read()),
    readManagedImage: vi.fn(async (input) => managed(input)),
    execute: vi.fn(async (input) => {
      if (input.request.kind !== 'edit') throw new Error('No history action requested');
      // Real shared maps-delta semantics behind an explicitly substituted Main
      // boundary, not native author authorization or asset-adoption evidence.
      const result = applyAtlasCommand(workspace, input.request.command);
      workspace = result.workspace;
      delivery = { status: 'settled', delivery: { receipt: result.receipt, warnings: [] }, native };
      return delivery;
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async (input) =>
      delivery?.status === 'settled' && delivery.delivery.receipt.operationId === input.operationId
        ? delivery
        : { status: 'not-found' },
    ),
    generate: vi.fn(async () => {
      throw new Error('No generation campaign');
    }),
    adoptGeneration: vi.fn(async () => {
      throw new Error('No native candidate adoption requested');
    }),
    query: vi.fn(async () => ({})),
    sceneReadback: vi.fn(async () => {
      throw new Error('No author scene requested');
    }),
    bindingTargets: vi.fn(async () => ({
      sourceRevision: 'source',
      mapRevision: workspace.revision,
      items: [],
      completeness: 'complete' as const,
    })),
    resolveEntry: vi.fn(async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'source',
      mapRevision: workspace.revision,
      status: 'unmapped' as const,
      matches: [],
    })),
    contextOptions: vi.fn(async () => ({
      projectId: workspace.projectId,
      sourceRevision: 'source',
      mapRevision: workspace.revision,
      optionsRevision: 'options',
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' as const }],
      times: [{ id: 'unknown', kind: 'unknown' as const, reason: 'No accepted time' }],
      viewpoints: [{ id: 'reader', kind: 'reader' as const }],
      completeness: 'complete' as const,
      diagnostics: [],
      sourceVersions: [],
    })),
    selectContext: vi.fn(async () => selected),
    readQualified: qualifiedRead,
    queryQualified: vi.fn(async () => ({ selected, value: {} })),
    sceneQualified: vi.fn<AtlasWorkspaceApi['sceneQualified']>(async () => ({
      selected,
      scene: {
        revision: workspace.revision,
        mapRevision: workspace.revision,
        evaluatedScope: selected.scope,
        items: [],
        passages: [],
        unknowns: [],
        usedRefs: [],
        characterKnowledge: 'qualified' as const,
        completeness: 'complete' as const,
        diagnostics: [],
        sourceVersions: [],
      },
      beliefFields: [],
    })),
    saveArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
    savePng: vi.fn(async () => ({
      status: 'saved' as const,
      revision: workspace.revision,
      byteSize: png.length,
    })),
    openArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
    chooseBaseImage: vi.fn(async () => ({ status: 'cancelled' as const })),
    readPreviewImage: vi.fn(async () => {
      throw new Error('No preview bytes requested');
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
    managed,
    dimensions,
    get workspace() {
      return workspace;
    },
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
  return screen.findByText('Current base image is drawn in its accepted plane.');
}
function canvas() {
  const element = screen.getByLabelText('Atlas canvas');
  if (!(element instanceof HTMLCanvasElement)) throw new Error('Expected actual author canvas');
  return element;
}
function paint() {
  return contexts.get(canvas())!;
}
function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
function remap() {
  change('Image placement action', 'remap');
}
function fillPoints(
  values = [
    ['0.25', '0.25', '10', '20'],
    ['0.75', '0.25', '60', '30'],
    ['0.25', '0.75', '-5', '60'],
  ],
) {
  for (const [index, point] of values.entries()) {
    const group = within(screen.getByRole('group', { name: `Control point ${index + 1}` }));
    for (const [field, label] of [
      'Image pixel X',
      'Image pixel Y',
      'Frame coordinate X',
      'Frame coordinate Y',
    ].entries())
      fireEvent.change(group.getByLabelText(label), { target: { value: point[field] } });
  }
}
async function draft() {
  fireEvent.click(
    within(screen.getByRole('group', { name: 'Objects' })).getByRole('button', { name: /^Hall ·/ }),
  );
  const input = screen
    .getAllByLabelText('Place name')
    .find((element) => element instanceof HTMLInputElement && element.value === 'Hall')!;
  fireEvent.change(input, { target: { value: 'Retained image draft' } });
  return input;
}
beforeEach(() => {
  urls.mockClear();
  revoke.mockClear();
  urlCounter = 0;
  images.length = 0;
  contexts.clear();
  decodeWidth = 1;
  decodeHeight = 1;
  decodeSteps.length = 0;
  const ActualUrl = URL;
  vi.stubGlobal(
    'URL',
    class extends ActualUrl {
      static createObjectURL = urls;
      static revokeObjectURL = revoke;
    },
  );
  vi.stubGlobal('Image', function () {
    const image = document.createElement('img'),
      step = decodeSteps.shift();
    Object.defineProperties(image, {
      naturalWidth: { value: decodeWidth },
      naturalHeight: { value: decodeHeight },
      decode: {
        value: vi.fn(async () => {
          await step?.();
        }),
      },
    });
    images.push(image);
    return image;
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: function (this: HTMLCanvasElement) {
      let value = contexts.get(this);
      if (!value) {
        value = contextBoundary();
        contexts.set(this, value);
      }
      return value;
    },
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(pngBlob()),
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  localStorage.clear();
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'en-US', worldMapTarget: null });
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', originalContext);
});

describe('atlas managed base image renderer', () => {
  it('reads the current managed image only through actual map revision asset and Main session locators', async () => {
    const test = bridge();
    mount();
    await ready();
    expect(vi.mocked(test.api.readManagedImage).mock.calls[0]![0]).toEqual({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
      mapId: 'map-a',
      revision: 0,
      assetId: 'asset-a',
    });
    expect(urls).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'image/png', size: png.length }),
    );
    expect(test.api.readPreviewImage).not.toHaveBeenCalled();
  });
  it('paints explicit oblique OXY after background fill before geometry without fitting or calibrating', async () => {
    const test = bridge();
    mount();
    await ready();
    const context = paint();
    expect(context.transform).toHaveBeenLastCalledWith(100, 20, -30, 80, 58, 68);
    expect(context.drawImage).toHaveBeenLastCalledWith(images[0], 0, 0, 1, 1);
    const lastClear = context.order.lastIndexOf('clear'),
      tail = context.order.slice(lastClear);
    expect(tail.indexOf('fill')).toBeLessThan(tail.indexOf('image'));
    expect(tail.indexOf('image')).toBeLessThan(tail.indexOf('geometry'));
    expect(context.save).toHaveBeenCalledTimes(context.restore.mock.calls.length);
    expect(test.workspace.frames.local!.spaceKind).toBe('schematic');
    expect(test.workspace.frames.local!.unit).toBeNull();
  });
  it('does not draw an unmapped asset or invent initial control points', async () => {
    const test = bridge();
    delete test.workspace.maps['map-a']!.baseImagePlacement;
    mount();
    await screen.findByText('Decoded image: 1 × 1 pixels');
    expect(paint().drawImage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Map files' }));
    expect(screen.getByRole('button', { name: 'Export viewport PNG' })).toBeDisabled();
    remap();
    expect(
      screen
        .getAllByLabelText('Image pixel X')
        .every((input) => input instanceof HTMLInputElement && input.value === ''),
    ).toBe(true);
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('withdraws the image when the active floor selects a different actual frame', async () => {
    const test = bridge();
    test.workspace.floors.one = {
      floorId: 'one',
      version: 0,
      domainId: 'plane',
      frameId: 'local',
      title: 'One',
      order: 0,
    };
    test.workspace.frames.other = { ...test.workspace.frames.local!, frameId: 'other' };
    test.workspace.floors.two = {
      floorId: 'two',
      version: 0,
      domainId: 'plane',
      frameId: 'other',
      title: 'Two',
      order: 1,
    };
    test.workspace.maps['map-a']!.floorId = 'one';
    test.workspace.maps['map-a']!.baseImagePlacement = { ...placement, floorId: 'one' };
    test.workspace.objects.hall!.floorId = 'one';
    mount();
    await ready();
    change('Floor', 'two');
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:managed-1'));
    expect(screen.queryByText('Current base image is drawn in its accepted plane.')).toBeNull();
    expect(test.api.readManagedImage).toHaveBeenCalledTimes(1);
  });
  it('does not flatten a three dimensional domain into a base image plane', async () => {
    const test = bridge();
    test.workspace.domains.plane!.geometryKind = 'local3d';
    test.workspace.domains.plane!.dimension = 3;
    mount();
    await screen.findByLabelText('Image placement action');
    expect(test.api.readManagedImage).not.toHaveBeenCalled();
    expect(paint().drawImage).not.toHaveBeenCalled();
  });
  it('rejects a different returned map identity before creating image resources', async () => {
    const test = bridge();
    vi.mocked(test.api.readManagedImage).mockResolvedValue({
      ...test.managed(),
      mapId: 'other-map',
    });
    mount();
    await screen.findByText('atlas:managed-image-identity-mismatch');
    expect(urls).not.toHaveBeenCalled();
    expect(paint().drawImage).not.toHaveBeenCalled();
  });
  it('rejects an obsolete native asset version instead of drawing it', async () => {
    const test = bridge();
    vi.mocked(test.api.readManagedImage).mockResolvedValue({ ...test.managed(), assetVersion: 0 });
    mount();
    await screen.findByText('atlas:managed-image-identity-mismatch');
    expect(urls).not.toHaveBeenCalled();
  });
  it('rejects a returned digest which differs from the current author asset', async () => {
    const test = bridge();
    vi.mocked(test.api.readManagedImage).mockResolvedValue({
      ...test.managed(),
      contentDigest: 'other-source',
    });
    mount();
    await screen.findByText('atlas:managed-image-identity-mismatch');
    expect(urls).not.toHaveBeenCalled();
  });
  it('rejects a browser decoded size mismatch and releases its URL and image', async () => {
    bridge();
    decodeWidth = 2;
    mount();
    await screen.findByText('atlas:managed-image-decoded-size-mismatch');
    expect(revoke).toHaveBeenCalledWith('blob:managed-1');
    expect(images[0]!.getAttribute('src')).toBe('');
    expect(paint().drawImage).not.toHaveBeenCalled();
  });
  it('retries a decoder failure with a fresh Main request and no silent fallback', async () => {
    const test = bridge();
    decodeSteps.push(async () => {
      throw new Error('Browser decode failed');
    });
    mount();
    await screen.findByText('Browser decode failed');
    fireEvent.click(screen.getByRole('button', { name: 'Retry current base image' }));
    await ready();
    const calls = vi.mocked(test.api.readManagedImage).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]![0].requestId).not.toBe(calls[0]![0].requestId);
    expect(revoke).toHaveBeenCalledWith('blob:managed-1');
  });
  it('cancels the actual pending image request on source invalidation and drops late bytes', async () => {
    const test = bridge(),
      gate = held();
    vi.mocked(test.api.readManagedImage).mockImplementationOnce(async () => {
      await gate.promise;
      return test.managed();
    });
    mount();
    await waitFor(() => expect(test.api.readManagedImage).toHaveBeenCalledTimes(1));
    const requestId = vi.mocked(test.api.readManagedImage).mock.calls[0]![0].requestId;
    act(() => test.emit());
    await waitFor(() =>
      expect(
        vi
          .mocked(test.api.cancel)
          .mock.calls.some(
            ([input]) => input.targetRequestId === requestId && input.requestId !== requestId,
          ),
      ).toBe(true),
    );
    await ready();
    const before = urls.mock.calls.length;
    await act(async () => gate.release());
    expect(urls.mock.calls.length).toBe(before);
  });
  it('releases a decoding image on invalidation and cannot paint its late completion', async () => {
    const test = bridge(),
      gate = held();
    decodeSteps.push(() => gate.promise);
    mount();
    await waitFor(() => expect(images).toHaveLength(1));
    const oldImage = images[0]!;
    act(() => test.emit());
    await ready();
    expect(oldImage.getAttribute('src')).toBe('');
    expect(revoke).toHaveBeenCalledWith('blob:managed-1');
    await act(async () => gate.release());
    expect(paint().drawImage.mock.calls.every(([image]) => image !== oldImage)).toBe(true);
  });
  it('refreshes changed revision bytes while preserving the same dirty input node', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await draft(),
      oldImage = images[0]!;
    test.workspace.revision = 1;
    test.workspace.assets['asset-a']!.version = 2;
    act(() => test.emit());
    await ready();
    await waitFor(() =>
      expect(
        vi.mocked(test.api.readManagedImage).mock.calls.some(([call]) => call.revision === 1),
      ).toBe(true),
    );
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue('Retained image draft');
    expect(oldImage.getAttribute('src')).toBe('');
  });
  it('keeps A B A navigation safe from the late B image without remounting the canvas', async () => {
    const test = bridge();
    test.workspace.maps['map-b'] = {
      ...test.workspace.maps['map-a']!,
      mapId: 'map-b',
      title: 'Map B',
      baseImageRef: 'asset-b',
    };
    test.workspace.assets['asset-b'] = { ...test.workspace.assets['asset-a']!, assetId: 'asset-b' };
    const gate = held(),
      read = vi.mocked(test.api.readManagedImage).getMockImplementation()!;
    vi.mocked(test.api.readManagedImage).mockImplementation(async (input) => {
      if (input.mapId === 'map-b') await gate.promise;
      return read(input);
    });
    mount();
    await ready();
    const element = canvas();
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Atlas' })).getByRole('button', { name: 'Map B' }),
    );
    await waitFor(() =>
      expect(
        vi.mocked(test.api.readManagedImage).mock.calls.some(([input]) => input.mapId === 'map-b'),
      ).toBe(true),
    );
    fireEvent.click(
      within(screen.getByRole('region', { name: 'Atlas' })).getByRole('button', {
        name: 'Current map',
      }),
    );
    await ready();
    const count = urls.mock.calls.length;
    await act(async () => gate.release());
    expect(urls.mock.calls.length).toBe(count);
    expect(canvas()).toBe(element);
  });
  it('cancels a departed project image and drops its late bytes', async () => {
    const test = bridge(),
      gate = held();
    vi.mocked(test.api.readManagedImage).mockImplementation(async () => {
      await gate.promise;
      return test.managed();
    });
    mount();
    await waitFor(() => expect(test.api.readManagedImage).toHaveBeenCalledTimes(1));
    const request = vi.mocked(test.api.readManagedImage).mock.calls[0]![0].requestId;
    act(() => useAppStore.setState({ currentProject: null }));
    await act(async () => gate.release());
    expect(
      vi.mocked(test.api.cancel).mock.calls.some(([input]) => input.targetRequestId === request),
    ).toBe(true);
    expect(urls).not.toHaveBeenCalled();
  });
  it('releases the decoded image and URL exactly once on unmount', async () => {
    bridge();
    const mounted = mount();
    await ready();
    const image = images[0]!;
    mounted.unmount();
    await act(async () => {});
    expect(revoke.mock.calls.filter(([url]) => url === 'blob:managed-1')).toHaveLength(1);
    expect(image.getAttribute('src')).toBe('');
  });
  it('gates PNG on the current painted image and captures that actual author canvas', async () => {
    const test = bridge(),
      gate = held();
    decodeSteps.push(() => gate.promise);
    mount();
    await waitFor(() => expect(images).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Map files' }));
    expect(screen.getByRole('button', { name: 'Export viewport PNG' })).toBeDisabled();
    await act(async () => gate.release());
    await ready();
    const element = canvas();
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    await waitFor(() => expect(test.api.savePng).toHaveBeenCalledTimes(1));
    expect(paint().drawImage).toHaveBeenCalledWith(images[0], 0, 0, 1, 1);
    expect(vi.mocked(HTMLCanvasElement.prototype.toBlob).mock.instances[0]).toBe(element);
    expect(vi.mocked(test.api.savePng).mock.calls[0]![0].image).toEqual({
      mapId: 'map-a',
      revision: 0,
      bytes: png,
    });
  });
  it('cancels a pending author PNG when its image source changes', async () => {
    const test = bridge();
    let finish: BlobCallback | undefined;
    vi.mocked(HTMLCanvasElement.prototype.toBlob).mockImplementation((callback) => {
      finish = callback;
    });
    mount();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Map files' }));
    fireEvent.click(screen.getByRole('button', { name: 'Export viewport PNG' }));
    test.workspace.revision = 1;
    act(() => test.emit());
    await ready();
    await act(async () => finish?.(pngBlob()));
    expect(test.api.savePng).not.toHaveBeenCalled();
  });
  it('never supplies the author image to a qualified historical canvas', async () => {
    const test = bridge(),
      options = vi.mocked(test.api.contextOptions).getMockImplementation()!;
    vi.mocked(test.api.contextOptions).mockImplementation(async (input) => ({
      ...(await options(input)),
      ...(input.horizonId === undefined ? {} : { selectedHorizonId: input.horizonId }),
    }));
    mount();
    await ready();
    const element = canvas();
    fireEvent.click(screen.getByRole('button', { name: 'Qualified audit' }));
    await screen.findByRole('option', { name: /Whole book/ });
    change('Chapter horizon (H)', 'whole');
    await screen.findByRole('option', { name: 'Unknown time · No accepted time' });
    expect(test.api.contextOptions).toHaveBeenLastCalledWith({
      projectPath: project.path,
      sessionId: session.sessionId,
      requestId: expect.any(String),
      horizonId: 'whole',
    });
    change('Story time (T)', 'unknown');
    change('Viewpoint (POV)', 'reader');
    fireEvent.click(screen.getByRole('button', { name: 'Read selected context' }));
    const region = await screen.findByRole('region', { name: 'Qualified atlas reading' });
    fireEvent.change(within(region).getByLabelText('Qualified map'), {
      target: { value: 'map-a' },
    });
    const historical = within(
      screen.getByRole('region', { name: 'Qualified map canvas' }),
    ).getByLabelText('Qualified map canvas');
    if (!(historical instanceof HTMLCanvasElement)) throw new Error('Expected historical canvas');
    expect(contexts.get(historical)!.drawImage).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Export viewport PNG' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    await ready();
    expect(canvas()).toBe(element);
    expect(test.api.readManagedImage).toHaveBeenCalledTimes(2);
  });
  it('saves explicit fractional control points only as a guarded current map placement after native readback', async () => {
    const test = bridge();
    mount();
    await ready();
    remap();
    fillPoints();
    const gate = held(),
      execute = vi.mocked(test.api.execute).getMockImplementation()!;
    vi.mocked(test.api.execute).mockImplementation(async (input) => {
      await gate.promise;
      return execute(input);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    await waitFor(() => expect(test.api.execute).toHaveBeenCalledTimes(1));
    expect(test.workspace.maps['map-a']!.baseImagePlacement).toEqual(placement);
    const call = vi.mocked(test.api.execute).mock.calls[0]![0].request;
    if (call.kind !== 'edit') throw new Error('Expected real maps edit');
    expect(call.command.intent).toBe('design_revision');
    expect(call.command.baseRevision).toBe(0);
    expect(call.command.preconditions).toContainEqual({
      collection: 'maps',
      id: 'map-a',
      version: 0,
    });
    expect(call.command.deltas).toHaveLength(1);
    const delta = call.command.deltas[0]!;
    if (delta.op !== 'put' || delta.collection !== 'maps')
      throw new Error('Expected map placement only');
    expect(delta.value).toEqual({
      ...test.workspace.maps['map-a'],
      baseImagePlacement: {
        schemaVersion: 1,
        frameId: 'local',
        origin: { x: -7.5, y: -5 },
        xAxis: { x: 100, y: 20 },
        yAxis: { x: -30, y: 80 },
      },
    });
    await act(async () => gate.release());
    await ready();
    expect(test.workspace.revision).toBe(1);
    expect(screen.getByLabelText('Image placement action')).toHaveValue('');
    expect(test.api.chooseBaseImage).not.toHaveBeenCalled();
  });
  it('rejects blank collinear and out of image control points without sending a map edit', async () => {
    const test = bridge();
    mount();
    await ready();
    remap();
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    await screen.findByText(/Fractional pixels are allowed/);
    fillPoints([
      ['0', '0', '0', '0'],
      ['0.5', '0.5', '1', '1'],
      ['1', '1', '2', '2'],
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    expect(test.api.execute).not.toHaveBeenCalled();
    fillPoints([
      ['-0.1', '0', '0', '0'],
      ['1', '0', '1', '0'],
      ['0', '1', '0', '1'],
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('cancels only the placement draft while keeping the accepted image and other dirty input', async () => {
    const test = bridge();
    mount();
    await ready();
    const input = await draft(),
      element = canvas();
    remap();
    fillPoints();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel placement changes' }));
    expect(test.workspace.maps['map-a']!.baseImagePlacement).toEqual(placement);
    expect(test.api.execute).not.toHaveBeenCalled();
    expect(input).toHaveValue('Retained image draft');
    expect(canvas()).toBe(element);
    expect(screen.getByLabelText('Image placement action')).toHaveValue('');
  });
  it('keeps mapping inputs stale through source changes until explicit current source confirmation', async () => {
    const test = bridge();
    mount();
    await ready();
    remap();
    fillPoints();
    const input = screen.getAllByLabelText('Image pixel X')[0]!;
    test.workspace.revision = 1;
    test.workspace.maps['map-a']!.version = 1;
    act(() => test.emit());
    await ready();
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue(0.25);
    expect(screen.getByRole('button', { name: 'Save current image placement' })).toBeDisabled();
    fireEvent.click(
      screen.getByRole('button', { name: 'Use the current source for these control points' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    await waitFor(() => expect(test.api.execute).toHaveBeenCalledTimes(1));
    const request = vi.mocked(test.api.execute).mock.calls[0]![0].request;
    if (request.kind !== 'edit') throw new Error('Expected map edit');
    expect(request.command.baseRevision).toBe(1);
    expect(request.command.preconditions).toContainEqual({
      collection: 'maps',
      id: 'map-a',
      version: 1,
    });
  });
  it('retains an unknown placement operation and reconciles only its original native write', async () => {
    const test = bridge();
    const execute = vi.mocked(test.api.execute).getMockImplementation()!;
    vi.mocked(test.api.execute).mockImplementation(async (input) => {
      const result = await execute(input);
      if (result.status !== 'settled') throw new Error('Expected double result');
      return {
        status: 'unknown',
        operationId: result.delivery.receipt.operationId,
        reason: 'Placement confirmation lost',
      };
    });
    mount();
    await ready();
    remap();
    fillPoints();
    const input = screen.getAllByLabelText('Image pixel X')[0]!;
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    await screen.findByText('Placement confirmation lost');
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue(0.25);
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await ready();
    expect(test.api.execute).toHaveBeenCalledTimes(1);
    const original = vi.mocked(test.api.execute).mock.calls[0]![0].request;
    if (original.kind !== 'edit') throw new Error('Expected edit');
    expect(vi.mocked(test.api.reconcile).mock.calls[0]![0].operationId).toBe(
      original.command.operationId,
    );
  });
  it('preserves the normalized quadrilateral across returned decoded size replacement without metric inference', async () => {
    const test = bridge();
    mount();
    await ready();
    expect(paint().transform).toHaveBeenLastCalledWith(100, 20, -30, 80, 58, 68);
    decodeWidth = 2;
    decodeHeight = 2;
    test.dimensions.width = 2;
    test.dimensions.height = 2;
    test.workspace.revision = 1;
    test.workspace.assets['asset-a']!.version = 2;
    act(() => test.emit());
    await ready();
    await waitFor(() =>
      expect(paint().transform).toHaveBeenLastCalledWith(50, 10, -15, 40, 58, 68),
    );
    expect(test.workspace.maps['map-a']!.baseImagePlacement).toEqual(placement);
    expect(test.workspace.frames.local!.unit).toBeNull();
    expect(test.api.execute).not.toHaveBeenCalled();
  });
  it('uses explicit keep normalized anchors through the existing map edit without changing asset metadata', async () => {
    const test = bridge();
    mount();
    await ready();
    const asset = structuredClone(test.workspace.assets['asset-a']);
    change('Image placement action', 'keep');
    fireEvent.click(screen.getByRole('button', { name: 'Save current image placement' }));
    await waitFor(() => expect(test.api.execute).toHaveBeenCalledTimes(1));
    await ready();
    expect(test.workspace.maps['map-a']!.baseImagePlacement).toEqual(placement);
    expect(test.workspace.maps['map-a']!.baseImageRef).toBe('asset-a');
    expect(test.workspace.assets['asset-a']).toEqual(asset);
  });
  it('preserves ordinary selection and dirty typing without rereading or remounting the image', async () => {
    const test = bridge();
    mount();
    await ready();
    const element = canvas(),
      image = images[0]!,
      input = await draft();
    expect(input).toHaveValue('Retained image draft');
    expect(test.api.readManagedImage).toHaveBeenCalledTimes(1);
    expect(images).toHaveLength(1);
    expect(image.getAttribute('src')).toBe('blob:managed-1');
    expect(canvas()).toBe(element);
  });
  it('withdraws unavailable author bytes and reconnects without losing the mapping draft', async () => {
    const test = bridge();
    mount();
    await ready();
    remap();
    fillPoints();
    const input = screen.getAllByLabelText('Image pixel X')[0]!;
    vi.mocked(test.api.readManagedImage).mockRejectedValueOnce(
      new Error('Managed source temporarily unavailable'),
    );
    act(() => test.emit());
    await screen.findByRole('button', { name: 'Reconnect atlas' });
    expect(images[0]!.getAttribute('src')).toBe('');
    expect(input.isConnected).toBe(true);
    expect(input).toHaveValue(0.25);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await ready();
    expect(input.isConnected).toBe(true);
  });
  it('never claims a painted background or enables PNG when the actual canvas has no context', async () => {
    bridge();
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: () => null,
    });
    mount();
    await screen.findByText('atlas:canvas-context-unavailable');
    expect(screen.queryByText('Current base image is drawn in its accepted plane.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Map files' }));
    expect(screen.getByRole('button', { name: 'Export viewport PNG' })).toBeDisabled();
  });
  it('reports an overflowing image view transform without hiding geometry or drawing at an implicit origin', async () => {
    const test = bridge();
    test.workspace.maps['map-a']!.baseImagePlacement = {
      schemaVersion: 1,
      frameId: 'local',
      origin: { x: 0, y: 0 },
      xAxis: { x: 1e308, y: 0 },
      yAxis: { x: 0, y: 1e-308 },
    };
    mount();
    await ready();
    const context = paint(),
      before = context.drawImage.mock.calls.length,
      geometry = context.arc.mock.calls.length;
    change('Zoom', '1600');
    await screen.findByText('atlas:base-image-screen-transform-unavailable');
    expect(context.drawImage).toHaveBeenCalledTimes(before);
    expect(context.arc.mock.calls.length).toBeGreaterThan(geometry);
    fireEvent.click(screen.getByRole('button', { name: 'Map files' }));
    expect(screen.getByRole('button', { name: 'Export viewport PNG' })).toBeDisabled();
    change('Zoom', '100');
    await ready();
    expect(test.api.readManagedImage).toHaveBeenCalledTimes(1);
  });
});
