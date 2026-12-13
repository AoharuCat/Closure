import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClosureDesktopApi, SourceRef } from '@closure/shared-contracts';
import {
  AtlasService,
  type AtlasCommand,
  type AtlasWorkspace as Workspace,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasSourceNavigationResult,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { createAtlasWorkspaceHost } from '../src/features/atlas/atlasWorkspaceHost';
import type { EditorDelivery } from '../src/features/atlas/ports';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { atlasMessages } from '../src/features/atlas/messages';
import { gate, sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

// External Main/preload DTOs and events are explicit doubles. The wrapper,
// store, host, editor, Fluent controls and shared repository commands are real.
const project = {
  projectId: '10071',
  path: '/private/atlas-source-a',
  name: 'Source A',
  type: 'novel' as const,
};
const other = { ...project, projectId: '10072', path: '/private/atlas-source-b', name: 'Source B' };
const source: SourceRef = {
  work: { namespace: 'project', registryId: project.projectId, workId: 'work-source-a' },
  domain: 'chapter-file',
  sourceId: 'chapter-precise-id',
  clock: 'chapter-file-sha',
  revision: 'original-main-source-sha',
};
const chapter = {
  kind: 'chapter' as const,
  projectId: project.projectId,
  chapterId: source.sourceId,
  source,
  filePath: project.path + '/chapters/actual-saved-filename.md',
  content: 'Exact whole chapter returned by external Main.',
};
const readyTarget: AtlasSourceNavigationResult = { status: 'ready', target: chapter };
const canvasContextDescriptor = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;

function authored(projectId = project.projectId) {
  const workspace = sharedUiWorkspace(projectId);
  workspace.objects.hall!.version = 4;
  workspace.objects.hall!.sourceRefs = [
    { authority: 'stored-first-authority', id: 'first-saved-source', revision: 'saved-r1' },
    {
      authority: 'closure:source-lifecycle',
      id: 'literal-native-reference',
      revision: 'opaque-r2',
      payload: { external: 'DTO fixture only' },
    },
  ];
  workspace.connections['hall-kitchen']!.version = 3;
  workspace.connections['hall-kitchen']!.sourceRefs = [
    { authority: 'stored-connection-authority', id: 'connection-source', revision: 'conn-r3' },
  ];
  workspace.bindings.bound = {
    bindingId: 'bound',
    version: 2,
    objectId: 'hall',
    targetKind: 'source',
    relationKind: 'described-in',
    target: { authority: 'stored-binding-authority', id: 'binding-target', revision: 'binding-r2' },
  };
  return workspace;
}

function bridge() {
  const chain = sharedUiChain(authored());
  const otherChain = sharedUiChain(authored(other.projectId));
  const listeners = new Set<Parameters<ClosureDesktopApi['onToolEvent']>[0]>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const chainFor = (path: string) => (path === project.path ? chain : otherChain);
  const sessionFor = (path: string) => ({
    sessionId: 'external-slot-' + chainFor(path).storage.projectId,
    projectId: chainFor(path).storage.projectId,
    projectPath: path,
    actorId: 'actual-main-author',
  });
  const read: AtlasWorkspaceApi['read'] = async (input) => ({
    session: sessionFor(input.projectPath),
    workspace: await chainFor(input.projectPath).repository.read(
      chainFor(input.projectPath).storage.projectId,
    ),
    sourceRevision: 'external-current-source',
  });
  const native = {
    conversationId: 'EXTERNAL-MAIN-DOUBLE',
    occurrenceKey: 'EXTERNAL-ORIGINAL-DOUBLE',
  };
  let delivery: AtlasAuthorDelivery | undefined;
  let unknownNext = false;
  let heldNavigation: ReturnType<typeof gate> | undefined;
  let navigationResult: AtlasSourceNavigationResult = readyTarget;
  const selected = {
    selectionId: 'qualified-external-selection',
    contextRevision: 'qualified-external-source',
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
    open: vi.fn<AtlasWorkspaceApi['open']>(async (input) =>
      read({ ...input, sessionId: sessionFor(input.projectPath).sessionId }),
    ),
    read: vi.fn<AtlasWorkspaceApi['read']>(read),
    execute: vi.fn<AtlasWorkspaceApi['execute']>(async (input) => {
      const request = input.request,
        current = chainFor(input.projectPath);
      const outcome: EditorDelivery =
        request.kind === 'edit'
          ? await current.port.edit(request.command, new AbortController().signal)
          : {
              status: 'settled',
              delivery: await current.service[request.kind](
                request.targetOperationId,
                request.identity,
                new AbortController().signal,
              ),
            };
      if (outcome.status !== 'settled') return outcome;
      delivery = {
        ...outcome,
        delivery: {
          ...outcome.delivery,
          warnings: [
            { code: 'external-main-warning', message: 'Actual returned delivery warning' },
          ],
        },
        native,
      };
      if (unknownNext) {
        unknownNext = false;
        return {
          status: 'unknown',
          operationId: outcome.delivery.receipt.operationId,
          reason: 'External Main outcome unknown',
        };
      }
      return delivery;
    }),
    reconcile: vi.fn<AtlasWorkspaceApi['reconcile']>(async (input) =>
      delivery?.status === 'settled' && delivery.delivery.receipt.operationId === input.operationId
        ? delivery
        : { status: 'not-found' },
    ),
    sourceNavigation: vi.fn<AtlasWorkspaceApi['sourceNavigation']>(async () => {
      const hold = heldNavigation;
      heldNavigation = undefined;
      const result = structuredClone(navigationResult);
      if (hold) {
        hold.entered.resolve();
        await hold.release.promise;
        hold.finished.resolve();
      }
      return result;
    }),
    generate: async () => {
      throw new Error('No generation call in this test');
    },
    adoptGeneration: async () => {
      throw new Error('No generation adoption call');
    },
    query: async () => ({}),
    sceneReadback: async () => {
      throw new Error('No author scene read');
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
      optionsRevision: 'qualified-options',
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
    saveArchive: async () => ({ status: 'cancelled' }),
    savePng: async () => ({ status: 'cancelled' }),
    openArchive: async () => ({ status: 'cancelled' }),
    chooseBaseImage: async () => ({ status: 'cancelled' }),
    readPreviewImage: async () => {
      throw new Error('No preview image');
    },
    readManagedImage: async () => {
      throw new Error('No managed image');
    },
    discardPreview: async () => {},
    cancel: vi.fn<AtlasWorkspaceApi['cancel']>(async () => {}),
    close: vi.fn<AtlasWorkspaceApi['close']>(async () => {}),
  };
  const readFile = vi.fn<NonNullable<ClosureDesktopApi['readFile']>>(async () => {
    throw new Error('Renderer must not read a source path');
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { atlas: { ...api }, agent: { onToolEvent }, fs: { readFile } },
  });
  return {
    api,
    chain,
    readFile,
    hold(hold: ReturnType<typeof gate>) {
      heldNavigation = hold;
    },
    result(result: AtlasSourceNavigationResult) {
      navigationResult = result;
    },
    unknown() {
      unknownNext = true;
    },
    emit() {
      for (const listener of listeners)
        listener({ type: 'file:changed', projectPath: project.path, path: 'maps/atlas.json' });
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

async function selectHall() {
  const objects = await screen.findByRole('group', { name: 'Objects' });
  fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
}

function nameDraft() {
  const element = screen
    .getAllByLabelText('Place name')
    .find((item) => item instanceof HTMLInputElement && item.value === 'Hall');
  if (!(element instanceof HTMLInputElement))
    throw new Error('Actual selected-object input missing');
  fireEvent.change(element, { target: { value: 'Unsaved author title' } });
  return element;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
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
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', canvasContextDescriptor);
});

describe('atlas source navigation and author history', () => {
  it('sends the exact saved object selector and opens the checked chapter through the host and store', async () => {
    const test = bridge();
    const host = createAtlasWorkspaceHost(project.path, test.api, () => {});
    await host.open(new AbortController().signal);
    const outcome = await host.port.sourceNavigation!(
      { mapRevision: 0, collection: 'objects', entityId: 'hall', entityVersion: 4, sourceIndex: 1 },
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: 'opened' });
    expect(vi.mocked(test.api.sourceNavigation).mock.calls[0]![0]).toEqual({
      projectPath: project.path,
      sessionId: 'external-slot-10071',
      requestId: expect.any(String),
      target: {
        mapRevision: 0,
        collection: 'objects',
        entityId: 'hall',
        entityVersion: 4,
        sourceIndex: 1,
      },
    });
    expect(useAppStore.getState().mainView).toBe('page');
    expect(useAppStore.getState().activePage).toBe('writing');
    expect(useAppStore.getState().activeChapterId).toBe(chapter.chapterId);
    expect(useAppStore.getState().atlasHostTarget?.target).toEqual({
      host: 'writing',
      chapterId: chapter.chapterId,
      objectId: 'hall',
    });
    expect(useAppStore.getState().openFiles).toEqual([]);
    expect(test.readFile).not.toHaveBeenCalled();
    expect(test.api.execute).not.toHaveBeenCalled();
    await host.close();
  });

  it('passes saved connection and binding selectors faithfully and preserves native unavailable reasons', async () => {
    const test = bridge();
    const host = createAtlasWorkspaceHost(project.path, test.api, () => {});
    await host.open(new AbortController().signal);

    test.result({ status: 'unavailable', reason: 'unsupported-authority' });
    const connOutcome = await host.port.sourceNavigation!(
      {
        mapRevision: 0,
        collection: 'connections',
        entityId: 'hall-kitchen',
        entityVersion: 3,
        sourceIndex: 0,
      },
      new AbortController().signal,
    );
    expect(connOutcome).toEqual({ status: 'unavailable', reason: 'unsupported-authority' });

    test.result({
      status: 'unavailable',
      reason: 'unsupported-domain',
      detail: 'actual-native-domain-detail',
    });
    const bindOutcome = await host.port.sourceNavigation!(
      {
        mapRevision: 0,
        collection: 'bindings',
        entityId: 'bound',
        entityVersion: 2,
        sourceIndex: 0,
      },
      new AbortController().signal,
    );
    expect(bindOutcome).toEqual({
      status: 'unavailable',
      reason: 'unsupported-domain',
      detail: 'actual-native-domain-detail',
    });

    test.result({
      status: 'unavailable',
      reason: 'source-stale',
      detail: 'native exact stale detail',
    });
    expect(
      await host.port.sourceNavigation!(
        {
          mapRevision: 0,
          collection: 'objects',
          entityId: 'hall',
          entityVersion: 4,
          sourceIndex: 1,
        },
        new AbortController().signal,
      ),
    ).toEqual({
      status: 'unavailable',
      reason: 'source-stale',
      detail: 'native exact stale detail',
    });

    test.result({ status: 'unavailable', reason: 'source-missing' });
    expect(
      await host.port.sourceNavigation!(
        {
          mapRevision: 0,
          collection: 'objects',
          entityId: 'hall',
          entityVersion: 4,
          sourceIndex: 1,
        },
        new AbortController().signal,
      ),
    ).toEqual({ status: 'unavailable', reason: 'source-missing' });

    expect(useAppStore.getState().openFiles).toEqual([]);
    await host.close();
  });

  it('cancels an in-flight source navigation request on abort and drops its late ready target', async () => {
    const test = bridge(),
      hold = gate();
    test.hold(hold);
    const host = createAtlasWorkspaceHost(project.path, test.api, () => {});
    await host.open(new AbortController().signal);
    const abort = new AbortController();
    const pending = host.port.sourceNavigation!(
      { mapRevision: 0, collection: 'objects', entityId: 'hall', entityVersion: 4, sourceIndex: 1 },
      abort.signal,
    );
    await hold.entered.promise;
    const request = vi.mocked(test.api.sourceNavigation).mock.calls[0]![0];
    abort.abort();
    await waitFor(() =>
      expect(test.api.cancel).toHaveBeenCalledWith(
        expect.objectContaining({ targetRequestId: request.requestId }),
      ),
    );
    hold.release.resolve();
    await expect(pending).rejects.toThrow();
    expect(useAppStore.getState().openFiles).toEqual([]);
    expect(useAppStore.getState().activePage).toBe('world_map');
    await host.close();
  });

  it('keeps an existing differing manuscript draft and reports open-manuscript-differs', async () => {
    const test = bridge();
    useAppStore
      .getState()
      .openFile(chapter.filePath, 'Existing chapter', 'Unsaved manuscript', { activate: false });
    const host = createAtlasWorkspaceHost(project.path, test.api, () => {});
    await host.open(new AbortController().signal);
    const outcome = await host.port.sourceNavigation!(
      { mapRevision: 0, collection: 'objects', entityId: 'hall', entityVersion: 4, sourceIndex: 1 },
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: 'not-opened', reason: 'open-manuscript-differs' });
    expect(useAppStore.getState().mainView).toBe('page');
    expect(useAppStore.getState().openFiles[0]!.content).toBe('Unsaved manuscript');
    expect(test.readFile).not.toHaveBeenCalled();
    await host.close();
  });

  it('uses the host project departure latch even when a store returns to the same project before native completion', async () => {
    const test = bridge(),
      hold = gate();
    test.hold(hold);
    const host = createAtlasWorkspaceHost(project.path, test.api, () => {});
    await host.open(new AbortController().signal);
    const result = host.port.sourceNavigation!(
      { collection: 'objects', mapRevision: 0, entityId: 'hall', entityVersion: 4, sourceIndex: 1 },
      new AbortController().signal,
    );
    await hold.entered.promise;
    useAppStore.setState({ currentProject: other });
    useAppStore.setState({ currentProject: project });
    hold.release.resolve();
    expect(await result).toEqual({ status: 'not-opened', reason: 'project-changed' });
    expect(useAppStore.getState().openFiles).toEqual([]);
    await host.close();
  });

  it('refreshes persisted entity revision on source events without replacing a mounted dirty author draft', async () => {
    const test = bridge();
    mount();
    await selectHall();
    const input = nameDraft();
    const next = await test.chain.repository.read(project.projectId);
    next.revision = 1;
    next.objects.hall!.version = 5;
    test.chain.replaceDocument(next);
    act(() => test.emit());
    await waitFor(() =>
      expect(document.querySelector('.atlas-footer')?.textContent).toContain('r1'),
    );
    expect(input).toHaveValue('Unsaved author title');
    expect(input).toBeInTheDocument();
  });

  it('records actual AI actor, intent, before/after deltas and receipt without invented timestamps', async () => {
    const test = bridge();
    const before = authored().objects.hall!;
    const command: AtlasCommand = {
      projectId: project.projectId,
      operationId: 'actual-ai-operation',
      baseRevision: 0,
      actor: { id: 'actual-ai-actor', kind: 'ai' },
      intent: 'design_revision',
      preconditions: [{ collection: 'objects', id: 'hall', version: 4 }],
      deltas: [
        {
          op: 'put',
          collection: 'objects',
          id: 'hall',
          value: { ...before, title: 'Actual saved AI title' },
        },
      ],
    };
    const service = new AtlasService(
      test.chain.repository,
      test.chain.authority,
      {
        check: (workspace, actual) => {
          expect(workspace.projectId).toBe(project.projectId);
          expect(actual).toEqual(command);
          return [];
        },
      },
      test.chain.adapter,
    );
    const outcome = await service.edit(command, new AbortController().signal);
    expect(outcome.receipt).toEqual(
      expect.objectContaining({
        operationId: command.operationId,
        projectId: project.projectId,
        status: 'applied',
        baseRevision: 0,
        revision: 1,
        historyId: command.operationId,
        changes: [{ collection: 'objects', id: 'hall', beforeVersion: 4, afterVersion: 5 }],
      }),
    );
    const persisted = await test.chain.repository.read(project.projectId);
    expect(persisted.history).toEqual([
      expect.objectContaining({
        operationId: command.operationId,
        actor: command.actor,
        intent: command.intent,
        revision: 1,
        deltas: [
          {
            collection: 'objects',
            id: 'hall',
            before,
            after: { ...before, version: 5, title: 'Actual saved AI title' },
          },
        ],
      }),
    ]);
    expect(persisted.receipts[command.operationId]!.receipt).toEqual(outcome.receipt);
    expect(JSON.stringify(persisted.history[0])).not.toMatch(/reason|timestamp|today/i);
  });

  it('reconciles an unknown original write and supports header Undo/Redo on the persisted history entry', async () => {
    const test = bridge();
    test.unknown();
    mount();
    await selectHall();
    fireEvent.change(screen.getByLabelText('New map name'), {
      target: { value: 'New history map' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add map' }));
    await screen.findAllByText('External Main outcome unknown');
    expect(test.api.execute).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Check original operation' }));
    await screen.findAllByText('Actual returned delivery warning');
    expect(test.api.reconcile).toHaveBeenCalledTimes(1);
    expect(test.api.execute).toHaveBeenCalledTimes(1);

    const workspace = await test.chain.repository.read(project.projectId);
    const entry = workspace.history[0]!;
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(test.api.execute).toHaveBeenCalledTimes(2));
    expect(vi.mocked(test.api.execute).mock.calls[1]![0].request).toEqual(
      expect.objectContaining({ kind: 'undo', targetOperationId: entry.operationId }),
    );
    await waitFor(() =>
      expect(document.querySelector('.atlas-footer')?.textContent).toContain('r2'),
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Redo' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    await waitFor(() => expect(test.api.execute).toHaveBeenCalledTimes(3));
    expect(vi.mocked(test.api.execute).mock.calls[2]![0].request).toEqual(
      expect.objectContaining({ kind: 'redo', targetOperationId: entry.operationId }),
    );
  });

  it('retains the mounted dirty author draft when entering and exiting qualified audit', async () => {
    bridge();
    mount();
    await selectHall();
    const input = nameDraft();
    fireEvent.click(screen.getByRole('button', { name: 'Qualified audit' }));
    expect(input.closest('.atlas-workspace-mode-pane')).toHaveAttribute('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Back to live sandbox' }));
    expect(input).toHaveValue('Unsaved author title');
    expect(input).toBeVisible();
    expect(input).toBeInTheDocument();
  });

  it('provides complete matching English and Chinese source history messages', () => {
    for (const locale of ['en-US', 'zh-CN'] as const) {
      const messages = atlasMessages[locale].sourceHistory;
      for (const value of [
        ...Object.values(messages).filter((item) => typeof item === 'string'),
        ...Object.values(messages.reasons),
        ...Object.values(messages.routeReasons),
        ...Object.values(messages.actors),
      ]) {
        expect(value).toBeTruthy();
        expect(value).not.toContain('atlas.sourceHistory.');
      }
    }
  });
});
