import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import {
  makeAtlasCommand,
  remapAtlasImageControlPoints,
  type AssetRef,
  type AtlasWorkspace as Workspace,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasFilePreview,
  AtlasManagedImageAdoptionRequest,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { atlasMessages } from '../src/features/atlas/messages';
import { gate, sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

// Actual wrapper/editor/host/session, Fluent controls, shared repository/service.
// Main/preload responses, managed asset installation and browser raster are
// EXPLICIT doubles. These tests supply no native authority or actual App proof.
const project = {
  projectId: '10081',
  path: '/private/managed-image-a',
  name: 'Image A',
  type: 'novel' as const,
};
const other = { ...project, projectId: '10082', path: '/private/managed-image-b', name: 'Image B' };
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const digest = 'b'.repeat(64);
const placement = {
  schemaVersion: 1 as const,
  frameId: 'local',
  floorId: 'one',
  origin: { x: 8, y: 9 },
  xAxis: { x: 100, y: 10 },
  yAxis: { x: -5, y: 80 },
};
const contextDescriptor = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;
function authored(projectId = project.projectId) {
  const workspace = sharedUiWorkspace(projectId);
  workspace.assets['existing-image'] = {
    assetId: 'existing-image',
    version: 0,
    relativePath: 'assets/existing-image.png',
    mediaType: 'image/png',
    contentDigest: digest,
    byteSize: png.length,
    origin: 'external-main-baseline-double',
  };
  workspace.maps.inn!.baseImageRef = 'existing-image';
  workspace.maps.inn!.baseImagePlacement = structuredClone(placement);
  return workspace;
}
function bridge() {
  const chain = sharedUiChain(authored()),
    otherChain = sharedUiChain(authored(other.projectId));
  const chainFor = (path: string) => (path === project.path ? chain : otherChain);
  const sessionFor = (path: string) => ({
    sessionId: 'external-slot-' + chainFor(path).storage.projectId,
    projectId: chainFor(path).storage.projectId,
    projectPath: path,
    actorId: 'external-main-author',
  });
  const listeners = new Set<Parameters<ClosureDesktopApi['onToolEvent']>[0]>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const adoptions: Parameters<AtlasWorkspaceApi['adoptManagedImage']>[0][] = [];
  const reconciles: Parameters<AtlasWorkspaceApi['reconcile']>[0][] = [];
  const edits: Parameters<AtlasWorkspaceApi['execute']>[0][] = [];
  const reads: string[] = [];
  const managedReads: Parameters<AtlasWorkspaceApi['readManagedImage']>[0][] = [];
  const ledger = new Map<string, { projectId: string; outcome: AtlasAuthorDelivery }>();
  let previewId: string | undefined,
    counter = 0,
    failRead = 0;
  let unknown: 'none' | 'before' | 'after' = 'none';
  let held: ReturnType<typeof gate> | undefined;
  let choice: AtlasFilePreview | undefined;
  const native = {
    conversationId: 'EXTERNAL-MAIN-DOUBLE',
    occurrenceKey: 'EXTERNAL-ORIGINAL-DOUBLE',
  };
  const read: AtlasWorkspaceApi['read'] = async (input) => {
    reads.push(input.projectPath);
    if (failRead > 0) {
      failRead--;
      throw new Error('External readback interruption');
    }
    return {
      session: sessionFor(input.projectPath),
      workspace: await chainFor(input.projectPath).repository.read(
        chainFor(input.projectPath).storage.projectId,
      ),
      sourceRevision: 'external-current-source',
    };
  };
  const selected = {
    selectionId: 'qualified-main-selection',
    contextRevision: 'qualified-source',
    scope: { projectId: project.projectId },
  };
  const qualifiedRead = async <K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>> => {
    const qualified: { [C in CollectionName]: Record<string, Workspace[C][string]> } =
      structuredClone(sharedUiWorkspace(project.projectId));
    const collection: Record<string, Workspace[K][string]> = qualified[input.collection];
    return {
      selected,
      page: {
        revision: 0,
        evaluatedScope: selected.scope,
        items: input.collection === 'maps' ? Object.values(collection) : [],
        completeness: 'complete',
        diagnostics: [],
        sourceVersions: [],
      },
    };
  };
  const api: AtlasWorkspaceApi = {
    open: async (input) => read({ ...input, sessionId: sessionFor(input.projectPath).sessionId }),
    read,
    execute: async (input) => {
      edits.push(input);
      const current = chainFor(input.projectPath),
        request = input.request;
      const result =
        request.kind === 'edit'
          ? await current.service.edit(request.command)
          : await current.service[request.kind](request.targetOperationId, request.identity);
      return { status: 'settled', delivery: result, native };
    },
    adoptManagedImage: async (input) => {
      adoptions.push(structuredClone(input));
      const prior = ledger.get(input.adoption.operationId);
      if (prior?.projectId === sessionFor(input.projectPath).projectId) return prior.outcome;
      const hold = held;
      held = undefined;
      const mode = unknown;
      unknown = 'none';
      if (mode === 'before')
        return {
          status: 'unknown',
          operationId: input.adoption.operationId,
          reason: 'External Main original unresolved',
        };
      if (previewId !== input.adoption.previewId)
        throw new Error('External Main preview unavailable');
      const current = chainFor(input.projectPath),
        workspace = await current.repository.read(current.storage.projectId);
      const request = input.adoption,
        map = workspace.maps[request.mapId]!;
      const asset: AssetRef = {
        assetId: 'external-image-' + request.operationId,
        version: 0,
        relativePath: 'assets/external-image.png',
        mediaType: 'image/png',
        contentDigest: digest,
        byteSize: png.length,
        origin: 'author-base-image',
      };
      const acceptedPlacement =
        request.mapping.kind === 'retain-normalized'
          ? map.baseImagePlacement!
          : remapAtlasImageControlPoints(
              { frameId: map.frameId!, floorId: map.floorId },
              { width: 1, height: 1 },
              request.mapping.points,
            );
      // Real shared command/receipt persistence behind an explicit Main double.
      // No renderer production code creates this asset or receipt.
      const command = makeAtlasCommand(
        workspace,
        {
          projectId: workspace.projectId,
          operationId: request.operationId,
          actor: { id: sessionFor(input.projectPath).actorId, kind: 'author' },
        },
        [
          { op: 'put', collection: 'assets', id: asset.assetId, value: asset },
          {
            op: 'put',
            collection: 'maps',
            id: map.mapId,
            value: { ...map, baseImageRef: asset.assetId, baseImagePlacement: acceptedPlacement },
          },
        ],
      );
      command.baseRevision = request.baseRevision;
      command.preconditions = command.preconditions.map((condition) =>
        condition.collection === 'maps' && condition.id === request.mapId
          ? { ...condition, version: request.mapVersion }
          : condition,
      );
      const result = await current.service.edit(command);
      const outcome: AtlasAuthorDelivery = {
        status: 'settled',
        delivery: {
          ...result,
          warnings: [
            { code: 'external-native-warning', message: 'Actual returned managed image warning' },
          ],
        },
        native,
      };
      ledger.set(request.operationId, { projectId: workspace.projectId, outcome });
      if (result.receipt.status === 'applied' || result.receipt.status === 'no-op')
        previewId = undefined;
      if (hold) {
        hold.entered.resolve();
        await hold.release.promise;
      }
      hold?.finished.resolve();
      return mode === 'after'
        ? {
            status: 'unknown',
            operationId: request.operationId,
            reason: 'External Main original unresolved',
          }
        : outcome;
    },
    reconcile: async (input) => {
      reconciles.push(input);
      const prior = ledger.get(input.operationId);
      return prior?.projectId === sessionFor(input.projectPath).projectId
        ? prior.outcome
        : { status: 'not-found' };
    },
    chooseBaseImage: async () => {
      previewId = undefined;
      if (choice) {
        const result = choice;
        choice = undefined;
        return result;
      }
      previewId = 'preview-' + ++counter;
      return {
        status: 'ready',
        kind: 'base-image',
        previewId,
        mediaType: 'image/png',
        width: 1,
        height: 1,
        byteSize: png.length,
        contentDigest: digest,
      };
    },
    readPreviewImage: async (input) => {
      if (input.previewId !== previewId) throw new Error('External replaced preview');
      return { mediaType: 'image/png', bytes: png };
    },
    discardPreview: async (input) => {
      if (input.previewId === previewId) previewId = undefined;
    },
    readManagedImage: async (input) => {
      managedReads.push(input);
      const workspace = await chainFor(input.projectPath).repository.read(
          chainFor(input.projectPath).storage.projectId,
        ),
        asset = workspace.assets[input.assetId]!;
      return {
        mapId: input.mapId,
        revision: input.revision,
        assetId: input.assetId,
        assetVersion: asset.version,
        contentDigest: asset.contentDigest,
        mediaType: 'image/png',
        width: 1,
        height: 1,
        bytes: png,
      };
    },
    saveArchive: async () => ({ status: 'cancelled' }),
    savePng: async () => ({ status: 'cancelled' }),
    openArchive: async () => ({ status: 'cancelled' }),
    generate: async () => {
      throw new Error('No generation call expected');
    },
    adoptGeneration: async () => {
      throw new Error('No generation adoption expected');
    },
    sourceNavigation: async () => ({ status: 'unavailable', reason: 'unsupported-domain' }),
    storyEvents: async () => {
      throw new Error('Unexpected external story catalog call in managed-image test');
    },
    executeStory: async () => {
      throw new Error('Unexpected external story write in managed-image test');
    },
    query: async () => ({}),
    sceneReadback: async () => {
      throw new Error('No raw author scene expected');
    },
    bindingTargets: async () => ({
      sourceRevision: 'source',
      mapRevision: 0,
      completeness: 'complete',
      items: [],
    }),
    resolveEntry: async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'source',
      mapRevision: 0,
      status: 'unmapped',
      matches: [],
    }),
    contextOptions: async () => ({
      projectId: project.projectId,
      sourceRevision: 'qualified-source',
      mapRevision: 0,
      optionsRevision: 'options',
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
      times: [{ id: 'unknown', kind: 'unknown', reason: 'No accepted time' }],
      viewpoints: [{ id: 'reader', kind: 'reader' }],
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [],
    }),
    selectContext: async () => selected,
    readQualified: qualifiedRead,
    queryQualified: async () => ({ selected, value: {} }),
    sceneQualified: async () => ({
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
    }),
    cancel: async () => {},
    close: async () => {
      previewId = undefined;
    },
  };
  const readFile = vi.fn<NonNullable<ClosureDesktopApi['readFile']>>(async () => {
    throw new Error('No renderer source or image filesystem read');
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { atlas: { ...api }, agent: { onToolEvent }, fs: { readFile } },
  });
  return {
    api,
    chain,
    otherChain,
    adoptions,
    reconciles,
    edits,
    reads,
    managedReads,
    readFile,
    unknown(mode: 'before' | 'after') {
      unknown = mode;
    },
    failReadback() {
      failRead++;
    },
    hold(value: ReturnType<typeof gate>) {
      held = value;
    },
    choose(value: AtlasFilePreview) {
      choice = value;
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
async function openFilesMenu() {
  const trigger = await screen.findByRole('button', { name: atlasMessages['en-US'].files.title });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return trigger;
}
async function preview() {
  await openFilesMenu();
  await screen.findByRole('button', { name: 'Preview base image' });
  fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
  await screen.findByRole('img', { name: atlasMessages['en-US'].files.imageAlt });
}
function decision() {
  return within(screen.getByRole('group', { name: 'Adopt preview as managed base image' }));
}
function mapping(value = 'retain-normalized') {
  fireEvent.change(decision().getByLabelText('Image placement action'), { target: { value } });
}
function adopt() {
  fireEvent.click(decision().getByRole('button', { name: 'Adopt base image' }));
}
async function recoveryBar(kind: 'unknown' | 'not-found') {
  const title = await screen.findByText(
    atlasMessages['en-US'][kind === 'unknown' ? 'outcomeUnknown' : 'originalNotFound'],
    { selector: 'strong' },
  );
  const bar = title.closest('.fui-MessageBar, [role="alert"], [role="group"]');
  if (!(bar instanceof HTMLElement)) throw new Error('Actual editor recovery MessageBar missing');
  expect(bar).toBeVisible();
  return within(bar);
}
async function dirty() {
  fireEvent.click(
    within(await screen.findByRole('group', { name: 'Objects' })).getByRole('button', {
      name: /^Hall ·/,
    }),
  );
  const input = screen
    .getAllByLabelText('Place name')
    .find((item) => item instanceof HTMLInputElement && item.value === 'Hall');
  if (!(input instanceof HTMLInputElement)) throw new Error('Selected author input missing');
  fireEvent.change(input, { target: { value: 'Unsaved image author title' } });
  return input;
}
function fillPoints(
  values = [
    ['0', '0', '10', '20'],
    ['1', '0', '60', '30'],
    ['0', '1', '-5', '60'],
  ],
) {
  for (const [index, point] of values.entries()) {
    const group = within(decision().getByRole('group', { name: 'Control point ' + (index + 1) }));
    for (const [field, label] of [
      'Image pixel X',
      'Image pixel Y',
      'Frame coordinate X',
      'Frame coordinate Y',
    ].entries())
      fireEvent.change(group.getByLabelText(label), { target: { value: point[field] } });
  }
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  const ActualUrl = URL;
  vi.stubGlobal(
    'URL',
    class extends ActualUrl {
      static createObjectURL = () => 'blob:explicit-raster-double';
      static revokeObjectURL() {}
    },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => null,
  });
  useAppStore.setState({ currentProject: null });
  useAppStore.setState({
    currentProject: project,
    resolvedLocale: 'en-US',
    openFiles: [],
    activeFilePath: null,
    mainView: 'page',
    activePage: 'world_map',
    worldMapTarget: null,
  });
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  vi.unstubAllGlobals();
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', contextDescriptor);
});

describe('atlas managed image adoption renderer', () => {
  it('requires an explicit placement and sends only the saved selector DTO while retaining editor canvas drafts and history', async () => {
    const test = bridge();
    mount();
    await screen.findByRole('group', { name: 'Objects' });
    const input = await dirty(),
      canvas = screen.getByLabelText('Atlas canvas');
    await preview();
    expect(decision().getByRole('button', { name: 'Adopt base image' })).toBeDisabled();
    expect(test.adoptions).toEqual([]);
    mapping();
    adopt();
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions).toHaveLength(1);
    expect(test.adoptions[0]).toEqual({
      projectPath: project.path,
      sessionId: 'external-slot-10081',
      requestId: expect.any(String),
      adoption: {
        operationId: expect.any(String),
        previewId: 'preview-1',
        mapId: 'inn',
        baseRevision: 0,
        mapVersion: 0,
        mapping: { kind: 'retain-normalized' },
      },
    });
    await waitFor(() =>
      expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull(),
    );
    expect(screen.getByLabelText('Atlas canvas')).toBe(canvas);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('Unsaved image author title');
    expect(screen.getByRole('group', { name: 'Objects' })).toBeVisible();
    expect(test.edits).toEqual([]);
    expect(test.readFile).not.toHaveBeenCalled();
    expect(
      (await test.chain.repository.read(project.projectId)).maps.inn!.baseImagePlacement,
    ).toEqual(placement);
  });
  it('uses exactly three preview pixel control points and rejects missing degenerate and out of image coordinates before adoption', async () => {
    const test = bridge(),
      workspace = authored();
    delete workspace.maps.inn!.baseImagePlacement;
    test.chain.replaceDocument(workspace);
    mount();
    await preview();
    expect(
      decision().getByRole('option', { name: atlasMessages['en-US'].baseImage.keep }),
    ).toBeDisabled();
    mapping('control-points');
    adopt();
    await screen.findByRole('alert');
    expect(test.adoptions).toEqual([]);
    fillPoints([
      ['0', '0', '0', '0'],
      ['0', '0', '1', '0'],
      ['0', '0', '0', '1'],
    ]);
    adopt();
    expect(test.adoptions).toEqual([]);
    fillPoints([
      ['0', '0', '0', '0'],
      ['2', '0', '1', '0'],
      ['0', '1', '0', '1'],
    ]);
    adopt();
    expect(test.adoptions).toEqual([]);
    fillPoints();
    adopt();
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions[0]!.adoption.mapping).toEqual({
      kind: 'control-points',
      points: [
        { pixel: { x: 0, y: 0 }, plane: { x: 10, y: 20 } },
        { pixel: { x: 1, y: 0 }, plane: { x: 60, y: 30 } },
        { pixel: { x: 0, y: 1 }, plane: { x: -5, y: 60 } },
      ],
    });
  });
  it('replaces the old preview and requires a new explicit placement decision', async () => {
    const test = bridge();
    mount();
    await preview();
    mapping();
    await preview();
    expect(decision().getByLabelText('Image placement action')).toHaveValue('');
    expect(decision().getByRole('button', { name: 'Adopt base image' })).toBeDisabled();
    mapping();
    adopt();
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions).toHaveLength(1);
    expect(test.adoptions[0]!.adoption.previewId).toBe('preview-2');
  });
  it('invalidates a preview on actual source events without replacing the mounted dirty input', async () => {
    const test = bridge();
    mount();
    const input = await dirty();
    await preview();
    mapping();
    act(() => test.emit());
    await waitFor(() =>
      expect(
        screen.queryByRole('group', { name: 'Adopt preview as managed base image' }),
      ).toBeNull(),
    );
    expect(test.adoptions).toEqual([]);
    expect(input).toHaveValue('Unsaved image author title');
    expect(input).toBeInTheDocument();
  });
  it('blocks new writes after unknown and reconciles the same original with real readback and warnings', async () => {
    const test = bridge();
    test.unknown('after');
    mount();
    const input = await dirty();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const request = test.adoptions[0]!.adoption;
    expect(JSON.parse(localStorage.getItem('closure.atlas.managed-image:10081')!)).toEqual(request);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Preview base image' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText('Actual returned managed image warning');
    await waitFor(() =>
      expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull(),
    );
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.map((call) => call.operationId)).toEqual([request.operationId]);
    expect(input).toHaveValue('Unsaved image author title');
  });
  it('retries an explicitly not found original only with the same live preview and the exact original adoption request', async () => {
    const test = bridge();
    test.unknown('before');
    mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const request = test.adoptions[0]!.adoption;
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await recoveryBar('not-found');
    fireEvent.click(screen.getByRole('button', { name: atlasMessages['en-US'].retryEdit }));
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions).toHaveLength(2);
    expect(test.adoptions[1]!.adoption).toEqual(request);
    expect(test.reconciles.map((call) => call.operationId)).toEqual([request.operationId]);
  });
  it('retries only readback after a confirmed adoption read failure without another adopt or reconcile', async () => {
    const test = bridge();
    mount();
    const input = await dirty();
    await preview();
    mapping();
    const readsBeforeAdoption = test.reads.length;
    test.failReadback();
    adopt();
    await screen.findByText(atlasMessages['en-US'].readBackError);
    expect(test.adoptions).toHaveLength(1);
    expect(test.reads).toHaveLength(readsBeforeAdoption + 1);
    const original = test.adoptions[0]!.adoption,
      persisted = await test.chain.repository.read(project.projectId);
    expect(persisted.receipts[original.operationId]!.receipt.status).toBe('applied');
    expect(persisted.maps.inn!.baseImageRef).toBe('external-image-' + original.operationId);
    const reads = test.reads.length;
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() =>
      expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull(),
    );
    expect(test.reads.length).toBeGreaterThan(reads);
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles).toEqual([]);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('Unsaved image author title');
  });
  it('recovers a cold original through native reconciliation even when the preview has been consumed', async () => {
    const test = bridge();
    test.unknown('after');
    const first = mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const original = test.adoptions[0]!.adoption;
    first.unmount();
    await act(async () => {});
    mount();
    await screen.findByRole('button', { name: 'Check original operation' });
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText('Actual returned managed image warning');
    await waitFor(() =>
      expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull(),
    );
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.at(-1)!.operationId).toBe(original.operationId);
  });
  it('refuses cold not found replay when the port no longer owns the original preview', async () => {
    const test = bridge();
    test.unknown('before');
    const first = mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const original = test.adoptions[0]!.adoption;
    first.unmount();
    await act(async () => {});
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Check original operation' }));
    await screen.findByText(atlasMessages['en-US'].files.retryUnavailable);
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await waitFor(() => expect(test.reconciles).toHaveLength(2));
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.every((call) => call.operationId === original.operationId)).toBe(true);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Preview base image' })).toBeDisabled();
  });
  it('keeps a late project A adoption out of project B and recovers A by its original identity after A B A', async () => {
    const test = bridge(),
      hold = gate();
    test.hold(hold);
    mount();
    await preview();
    mapping();
    adopt();
    await hold.entered.promise;
    const original = test.adoptions[0]!.adoption;
    act(() => useAppStore.setState({ currentProject: other }));
    await screen.findByRole('group', { name: 'Objects' });
    await act(async () => {
      hold.release.resolve();
      await hold.finished.promise;
    });
    expect((await test.otherChain.repository.read(other.projectId)).revision).toBe(0);
    act(() => useAppStore.setState({ currentProject: project }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check original operation' }));
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.at(-1)!.operationId).toBe(original.operationId);
  });
  it('keeps adoption author only in qualified reading and retains the same author draft on return', async () => {
    bridge();
    mount();
    const input = await dirty();
    await preview();
    mapping();
    fireEvent.click(screen.getByRole('button', { name: 'Qualified audit' }));
    expect(screen.queryByRole('button', { name: 'Adopt base image' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sources and history' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    expect(input).toHaveValue('Unsaved image author title');
    expect(input).toBeVisible();
    expect(input).toBeInTheDocument();
  });
  it('does not adopt cancelled or rejected previews and has matching English and Chinese adoption messages', async () => {
    const test = bridge();
    test.choose({ status: 'cancelled' });
    mount();
    await openFilesMenu();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview base image' }));
    await screen.findByText(atlasMessages['en-US'].files.cancelled);
    test.choose({ status: 'rejected', message: 'Actual Main image rejection' });
    await openFilesMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Preview base image' }));
    await screen.findByText('Actual Main image rejection');
    expect(test.adoptions).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Adopt base image' })).toBeNull();
    for (const locale of ['en-US', 'zh-CN'] as const)
      for (const key of [
        'adoptionTitle',
        'replacement',
        'adoptImage',
        'retryUnavailable',
        'recoveryUnavailable',
      ] as const) {
        expect(atlasMessages[locale].files[key]).toBeTruthy();
        expect(atlasMessages[locale].files[key]).not.toContain('atlas.files.');
      }
  });
  it('blocks author writes for an invalid persisted request instead of inventing an original identity or receipt', async () => {
    localStorage.setItem(
      'closure.atlas.managed-image:10081',
      JSON.stringify({ operationId: 'broken-locator', mapping: {} }),
    );
    const test = bridge();
    mount();
    await screen.findByText(atlasMessages['en-US'].files.recoveryUnavailable);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Preview base image' })).toBeDisabled();
    expect(test.adoptions).toEqual([]);
    expect(test.edits).toEqual([]);
    expect(test.reconciles).toEqual([]);
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).not.toBeNull();
  });
  it('drops an invalidated original preview after a current source event and never resends it on not found', async () => {
    const test = bridge();
    test.unknown('before');
    mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const original = test.adoptions[0]!.adoption;
    act(() => test.emit());
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText(atlasMessages['en-US'].files.retryUnavailable);
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await waitFor(() => expect(test.reconciles).toHaveLength(2));
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.every((call) => call.operationId === original.operationId)).toBe(true);
  });
  it('explicitly discards only a cold known absent client request then permits a new manual preview and new operation', async () => {
    const original: AtlasManagedImageAdoptionRequest = {
      operationId: 'persisted-before-rpc',
      previewId: 'lost-main-preview',
      mapId: 'inn',
      baseRevision: 0,
      mapVersion: 0,
      mapping: { kind: 'retain-normalized' },
    };
    localStorage.setItem('closure.atlas.managed-image:10081', JSON.stringify(original));
    localStorage.setItem('closure.atlas.managed-image:10082', 'other-project-record');
    const test = bridge(),
      cancellations: Parameters<AtlasWorkspaceApi['cancel']>[0][] = [];
    test.api.cancel = async (input) => {
      cancellations.push(input);
    };
    const before = await test.chain.repository.read(project.projectId);
    mount();
    await screen.findByRole('group', { name: 'Objects' });
    const canvas = screen.getByLabelText('Atlas canvas');
    expect(
      screen.queryByRole('button', { name: atlasMessages['en-US'].files.abandonPending }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    const discard = await screen.findByRole('button', {
      name: atlasMessages['en-US'].files.abandonPending,
    });
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBe(
      JSON.stringify(original),
    );
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Preview base image' })).toBeDisabled();
    expect(test.reconciles.map((call) => call.operationId)).toEqual([original.operationId]);
    const readCount = test.reads.length;
    fireEvent.click(discard);
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull();
    expect(localStorage.getItem('closure.atlas.managed-image:10082')).toBe('other-project-record');
    expect(test.adoptions).toEqual([]);
    expect(test.edits).toEqual([]);
    expect(cancellations).toEqual([]);
    expect(test.reads).toHaveLength(readCount);
    expect(document.querySelector('[data-receipt]')).toBeNull();
    expect(await test.chain.repository.read(project.projectId)).toEqual(before);
    expect(screen.getByLabelText('Atlas canvas')).toBe(canvas);
    await preview();
    expect(test.adoptions).toEqual([]);
    mapping();
    adopt();
    await screen.findByText('Actual returned managed image warning');
    expect(test.adoptions).toHaveLength(1);
    expect(test.adoptions[0]!.adoption.operationId).not.toBe(original.operationId);
    expect(test.adoptions[0]!.adoption.previewId).toBe('preview-1');
    expect(test.reconciles).toHaveLength(1);
  });
  it('keeps the same dirty input map and canvas when an explicitly absent request is discarded', async () => {
    const test = bridge();
    test.unknown('before');
    mount();
    const input = await dirty(),
      canvas = screen.getByLabelText('Atlas canvas');
    const before = await test.chain.repository.read(project.projectId);
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    act(() => test.emit());
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    fireEvent.click(
      await screen.findByRole('button', { name: atlasMessages['en-US'].files.abandonPending }),
    );
    expect(test.adoptions).toHaveLength(1);
    expect(test.edits).toEqual([]);
    expect(document.querySelector('[data-receipt]')).toBeNull();
    expect(await test.chain.repository.read(project.projectId)).toEqual(before);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('Unsaved image author title');
    expect(screen.getByLabelText('Atlas canvas')).toBe(canvas);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: 'Preview base image' })).toBeEnabled();
    for (const locale of ['en-US', 'zh-CN'] as const)
      for (const key of ['abandonPending', 'abandonHint'] as const) {
        expect(atlasMessages[locale].files[key]).toBeTruthy();
        expect(atlasMessages[locale].files[key]).not.toContain('atlas.files.');
      }
  });
  it('never offers discard for an unknown or confirmed readback pending original and recovers that same operation', async () => {
    const test = bridge();
    test.unknown('after');
    mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const original = test.adoptions[0]!.adoption;
    expect(
      screen.queryByRole('button', { name: atlasMessages['en-US'].files.abandonPending }),
    ).toBeNull();
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBe(
      JSON.stringify(original),
    );
    test.failReadback();
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findByText(atlasMessages['en-US'].readBackError);
    expect(
      screen.queryByRole('button', { name: atlasMessages['en-US'].files.abandonPending }),
    ).toBeNull();
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBe(
      JSON.stringify(original),
    );
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles.map((call) => call.operationId)).toEqual([original.operationId]);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() =>
      expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBeNull(),
    );
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles).toHaveLength(1);
  });
  it('never discards a live preview or a different persisted client request after the original is not found', async () => {
    const test = bridge();
    test.unknown('before');
    mount();
    await preview();
    mapping();
    adopt();
    expect(
      (await recoveryBar('unknown')).getByText('External Main original unresolved'),
    ).toBeVisible();
    const original = test.adoptions[0]!.adoption;
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await recoveryBar('not-found');
    expect(
      screen.queryByRole('button', { name: atlasMessages['en-US'].files.abandonPending }),
    ).toBeNull();
    act(() => test.emit());
    const discard = await screen.findByRole('button', {
      name: atlasMessages['en-US'].files.abandonPending,
    });
    const replacement = { ...original, operationId: 'another-client-pending-request' };
    localStorage.setItem('closure.atlas.managed-image:10081', JSON.stringify(replacement));
    fireEvent.click(discard);
    await screen.findByText(atlasMessages['en-US'].files.recoveryUnavailable);
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBe(
      JSON.stringify(replacement),
    );
    await recoveryBar('not-found');
    expect(
      screen.queryByText(atlasMessages['en-US'].outcomeUnknown, { selector: 'strong' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: atlasMessages['en-US'].retryEdit })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check original operation' })).toBeNull();
    expect(test.adoptions).toHaveLength(1);
    expect(test.reconciles).toHaveLength(1);
    expect(test.edits).toEqual([]);
    expect((await test.chain.repository.read(project.projectId)).revision).toBe(0);
    expect(document.querySelector('[data-receipt]')).toBeNull();
  });
  it('keeps known managed absence when the canonical persisted request changes before resend', async () => {
    const test = bridge();
    test.unknown('before');
    mount();
    const input = await dirty();
    await preview();
    mapping();
    adopt();
    await recoveryBar('unknown');
    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await recoveryBar('not-found');
    const original = test.adoptions[0]!.adoption,
      replacement = JSON.stringify({ ...original, mapVersion: original.mapVersion + 1 });
    const raw = test.chain.storage.raw,
      counts = [test.adoptions.length, test.reconciles.length];
    localStorage.setItem('closure.atlas.managed-image:10081', replacement);
    fireEvent.click(screen.getByRole('button', { name: atlasMessages['en-US'].retryEdit }));
    await screen.findByText(atlasMessages['en-US'].files.recoveryUnavailable);
    await recoveryBar('not-found');
    expect(
      screen.queryByText(atlasMessages['en-US'].outcomeUnknown, { selector: 'strong' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: atlasMessages['en-US'].retryEdit })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check original operation' })).toBeNull();
    expect([test.adoptions.length, test.reconciles.length]).toEqual(counts);
    expect(test.edits).toEqual([]);
    expect(test.chain.storage.raw).toBe(raw);
    expect(localStorage.getItem('closure.atlas.managed-image:10081')).toBe(replacement);
    expect(input).toHaveValue('Unsaved image author title');
    expect(document.querySelector('[data-receipt]')).toBeNull();
  });
});
