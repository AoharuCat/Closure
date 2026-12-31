import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import {
  AtlasService,
  makeAtlasCommand,
  stableStringify,
  type AtlasWorkspace as Workspace,
  type CollectionName,
  type CommandPolicy,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasAuthorDelivery,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasStoryEventPage,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { SourceRef } from '@closure/shared-contracts/contracts/source-lifecycle';
import type { EditorStoryRequest } from '../src/features/atlas/ports';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { atlasMessages } from '../src/features/atlas/messages';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { gate, sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

// Real wrapper/host/editor/inspector/session/Fluent/store and shared core/repository.
// Catalog/event qualification, native original delivery and raster are explicit
// external Main doubles.
const project = {
  projectId: '10091',
  path: '/private/story-a',
  name: 'Story A',
  type: 'novel' as const,
};
const other = { ...project, projectId: '10092', path: '/private/story-b', name: 'Story B' };
const m = atlasMessages['en-US'],
  s = m.story;
const key = (projectId = project.projectId) => 'closure.atlas.story-authoring:' + projectId;
const contextDescriptor = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;
const locationRef = {
  authority: 'EXTERNAL-CATALOG-DOUBLE',
  id: 'exact-location-ref',
  revision: 'catalog-7',
};
const metadata = {
  eventRef: { authority: 'EXTERNAL-EVENT-DOUBLE', id: 'accepted-event-7' },
  qualificationRef: { authority: 'EXTERNAL-QUALIFICATION-DOUBLE', id: 'accepted-time-7' },
  sourceScope: [{ authority: 'EXTERNAL-CHAPTER-DOUBLE', id: 'chapter-1', revision: 'chapter-7' }],
};

function authored(projectId = project.projectId) {
  const w = sharedUiWorkspace(projectId);
  w.objects.hall!.locationId = 'location-inn';
  w.objects.kitchen!.parentObjectId = 'hall';
  return w;
}

function eventPage(
  input: Parameters<AtlasWorkspaceApi['storyEvents']>[0],
  w: Workspace,
): AtlasStoryEventPage {
  const work = {
    namespace: 'project' as const,
    registryId: w.projectId,
    workId: 'external-work-' + w.projectId,
  };
  const chapter: SourceRef = {
    work,
    domain: 'chapter-file',
    sourceId: 'chapter-1',
    clock: 'chapter-file-sha',
    revision: 'c'.repeat(64),
    contentHash: 'c'.repeat(64),
  };
  return {
    projectId: w.projectId,
    mapRevision: w.revision,
    optionsRevision: 'e'.repeat(64),
    completeness: 'complete',
    diagnostics: [],
    items: [
      {
        selection: {
          optionsRevision: 'e'.repeat(64),
          event: {
            episodeId: 'episode-1',
            generation: 7,
            annotationId: 'annotation-1',
            patchId: 'patch-1',
          },
          ordinalDomainRef: {
            workId: work.workId,
            domainId: 'ordinal-domain',
            revision: '7',
            registrationSource: {
              work,
              domain: 'project-document',
              sourceId: 'project.yaml',
              clock: 'project-document-version',
              revision: '7',
              contentHash: 'd'.repeat(64),
            },
          },
          point: '900719925474099312345',
          expectedSource: chapter,
          targets: structuredClone(input.targets),
        },
        chapterSource: chapter,
        commandMetadata: structuredClone(metadata),
        patch: {
          subjectId: 'location-inn',
          path: 'state',
          op: 'set',
          publishedSha256: 'f'.repeat(64),
        },
      },
    ],
  };
}

function coldRequest(): EditorStoryRequest {
  const page = eventPage(
    {
      projectPath: project.path,
      sessionId: 'cold-slot',
      requestId: 'catalog-call',
      targets: [
        {
          collection: 'objects',
          id: 'hall',
          version: 0,
          locationObjectId: 'hall',
          locationId: 'location-inn',
          locationRef,
        },
      ],
      horizon: { kind: 'whole-book-author-plan' },
      limit: 16,
    },
    authored(),
  );
  return {
    version: 1,
    projectId: project.projectId,
    selection: page.items[0]!.selection,
    command: {
      operationId: 'cold-story-original',
      projectId: project.projectId,
      baseRevision: 0,
      actor: { id: 'external-main-author', kind: 'author' },
      intent: 'story_change',
      preconditions: [],
      deltas: [],
      storyPatches: [
        {
          collection: 'objects',
          id: 'hall',
          version: 0,
          fields: { title: { before: 'Hall', after: 'Story hall' } },
        },
      ],
      ...structuredClone(metadata),
    },
  };
}

function bridge() {
  const chain = sharedUiChain(authored()),
    otherChain = sharedUiChain(authored(other.projectId));
  const chainFor = (path: string) => (path === project.path ? chain : otherChain);
  const sessionFor = (path: string) => ({
    sessionId: 'external-story-slot-' + chainFor(path).storage.projectId,
    projectPath: path,
    projectId: chainFor(path).storage.projectId,
    actorId: 'external-main-author',
  });
  const events: Parameters<AtlasWorkspaceApi['storyEvents']>[0][] = [],
    writes: Parameters<AtlasWorkspaceApi['executeStory']>[0][] = [];
  const normal: Parameters<AtlasWorkspaceApi['execute']>[0][] = [],
    reconciles: Parameters<AtlasWorkspaceApi['reconcile']>[0][] = [];
  const others: string[] = [],
    reads: string[] = [],
    qualified: Parameters<AtlasWorkspaceApi['selectContext']>[0][] = [];
  const ledger = new Map<string, { projectId: string; outcome: AtlasAuthorDelivery }>();
  const listeners = new Set<Parameters<ClosureDesktopApi['onToolEvent']>[0]>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  let mode: 'settled' | 'before' | 'after' = 'settled',
    failReadback = false,
    readFault = false;
  let storyHold: ReturnType<typeof gate> | undefined;
  let reject = false,
    conflict = false;
  const policy: CommandPolicy = {
    check: (_workspace, command) => {
      if (command.redoOf && command.intent === 'story_change')
        return [
          {
            code: 'story-redo-source-required',
            message: 'Story redo requires fresh accepted source qualification.',
          },
        ];
      if (command.intent !== 'story_change') return [];
      if (reject)
        return [
          { code: 'external-source-stale', message: 'External Main current source is stale' },
        ];
      return stableStringify({
        eventRef: command.eventRef,
        qualificationRef: command.qualificationRef,
        sourceScope: command.sourceScope,
      }) === stableStringify(metadata)
        ? []
        : [{ code: 'external-metadata-mismatch', message: 'External Main metadata differs' }];
    },
  };
  const serviceFor = (path: string) => {
    const current = chainFor(path);
    return new AtlasService(current.repository, current.authority, policy, current.adapter);
  };
  const native = {
    conversationId: 'EXTERNAL-MAIN-DOUBLE',
    occurrenceKey: 'EXTERNAL-STORY-ORIGINAL-DOUBLE',
  };
  const read: AtlasWorkspaceApi['read'] = async (input) => {
    reads.push(input.projectPath);
    if (readFault) {
      readFault = false;
      throw new Error('External post-story author readback failure');
    }
    return {
      session: sessionFor(input.projectPath),
      workspace: await chainFor(input.projectPath).repository.read(
        sessionFor(input.projectPath).projectId,
      ),
      sourceRevision: 'external-source-7',
    };
  };
  const selected = {
    selectionId: 'external-qualified-selection',
    contextRevision: 'qualified-7',
    scope: { projectId: project.projectId },
  };
  const qualifiedRead = async <K extends CollectionName>(
    input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>> => {
    const collections: { [C in CollectionName]: Record<string, Workspace[C][string]> } =
      sharedUiWorkspace(project.projectId);
    const collection: Record<string, Workspace[K][string]> = collections[input.collection];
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
    open: (input) => read({ ...input, sessionId: sessionFor(input.projectPath).sessionId }),
    read,
    storyEvents: async (input) => {
      events.push(structuredClone(input));
      return eventPage(
        input,
        await chainFor(input.projectPath).repository.read(sessionFor(input.projectPath).projectId),
      );
    },
    executeStory: async (input) => {
      writes.push(structuredClone(input));
      const prior = ledger.get(input.command.operationId);
      if (prior?.projectId === sessionFor(input.projectPath).projectId) return prior.outcome;
      const currentMode = mode;
      mode = 'settled';
      const held = storyHold;
      storyHold = undefined;
      if (held) {
        held.entered.resolve();
        await held.release.promise;
        held.finished.resolve();
      }
      if (currentMode === 'before')
        return {
          status: 'unknown',
          operationId: input.command.operationId,
          reason: 'External Main original unresolved',
        };
      if (conflict) {
        conflict = false;
        const current = chainFor(input.projectPath),
          w = await current.repository.read(input.command.projectId);
        await current.service.edit(
          makeAtlasCommand(
            w,
            {
              operationId: 'external-competing-operation',
              projectId: w.projectId,
              actor: { id: 'external-other-author', kind: 'author' },
            },
            [
              {
                op: 'put',
                collection: 'layers',
                id: 'rooms',
                value: { ...w.layers.rooms!, visible: false },
              },
            ],
          ),
        );
      }
      const delivery = await serviceFor(input.projectPath).edit(input.command);
      const outcome: AtlasAuthorDelivery = {
        status: 'settled',
        delivery: {
          ...delivery,
          warnings: [{ code: 'external-story-warning', message: 'Actual external story warning' }],
        },
        native,
      };
      ledger.set(input.command.operationId, { projectId: input.command.projectId, outcome });
      if (failReadback) {
        readFault = true;
        failReadback = false;
      }
      return currentMode === 'after'
        ? {
            status: 'unknown',
            operationId: input.command.operationId,
            reason: 'External Main original unresolved',
          }
        : outcome;
    },
    execute: async (input) => {
      normal.push(structuredClone(input));
      const request = input.request,
        service = serviceFor(input.projectPath);
      const delivery =
        request.kind === 'edit'
          ? await service.edit(request.command)
          : await service[request.kind](request.targetOperationId, request.identity);
      return { status: 'settled', delivery, native };
    },
    reconcile: async (input) => {
      reconciles.push(input);
      const prior = ledger.get(input.operationId);
      return prior?.projectId === sessionFor(input.projectPath).projectId
        ? prior.outcome
        : { status: 'not-found' };
    },
    bindingTargets: async (input) => ({
      sourceRevision: 'catalog-7',
      mapRevision: (
        await chainFor(input.projectPath).repository.read(sessionFor(input.projectPath).projectId)
      ).revision,
      completeness: 'complete',
      items: [{ kind: 'location', id: 'location-inn', title: 'Catalog inn', ref: locationRef }],
    }),
    resolveEntry: async (input) => ({
      requestId: input.requestId,
      target: input.target,
      mapRevision: 0,
      sourceRevision: 'catalog-7',
      status: 'unmapped',
      matches: [],
    }),
    generate: async (input) => {
      others.push('generate');
      return {
        status: 'unknown',
        operationId: input.request.operationId,
        reason: 'External generation unresolved',
      };
    },
    adoptGeneration: async () => {
      others.push('adopt-generation');
      throw new Error('Unexpected generation adoption');
    },
    adoptManagedImage: async (input) => {
      others.push('adopt-image');
      return {
        status: 'unknown',
        operationId: input.adoption.operationId,
        reason: 'External image unresolved',
      };
    },
    chooseBaseImage: async () => {
      others.push('choose-image');
      return { status: 'cancelled' };
    },
    openArchive: async () => {
      others.push('open-archive');
      return { status: 'cancelled' };
    },
    saveArchive: async () => {
      others.push('save-archive');
      return { status: 'cancelled' };
    },
    savePng: async () => {
      others.push('save-png');
      return { status: 'cancelled' };
    },
    discardPreview: async () => {},
    readPreviewImage: async () => {
      throw new Error('No preview raster expected');
    },
    readManagedImage: async () => {
      throw new Error('No managed raster expected');
    },
    sourceNavigation: async () => ({ status: 'unavailable', reason: 'unsupported-domain' }),
    query: async () => ({}),
    sceneReadback: async () => {
      throw new Error('No raw author scene expected');
    },
    contextOptions: async (input) => ({
      ...(input.horizonId ? { selectedHorizonId: input.horizonId } : {}),
      projectId: project.projectId,
      sourceRevision: 'qualified-7',
      mapRevision: 0,
      optionsRevision: 'qualified-options',
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
      times: [{ id: 'unknown', kind: 'unknown', reason: 'No selected accepted time' }],
      viewpoints: [{ id: 'reader', kind: 'reader' }],
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [],
    }),
    selectContext: async (input) => {
      qualified.push(input);
      return selected;
    },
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
    close: async () => {},
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      atlas: { ...api },
      agent: { onToolEvent },
      fs: {
        readFile: async () => {
          throw new Error('No renderer raw source read');
        },
      },
    },
  });
  return {
    api,
    chain,
    otherChain,
    events,
    writes,
    normal,
    reconciles,
    others,
    reads,
    qualified,
    mode(value: 'settled' | 'before' | 'after') {
      mode = value;
    },
    failReadback() {
      failReadback = true;
    },
    holdStory(held: ReturnType<typeof gate>) {
      storyHold = held;
    },
    reject() {
      reject = true;
    },
    conflict() {
      conflict = true;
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

async function openHallEvolution() {
  const objects = await screen.findByRole('group', { name: 'Objects' });
  fireEvent.click(within(objects).getByRole('button', { name: /^Hall ·/ }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Look & evolution' }));
}

async function recovery(kind: 'unknown' | 'not-found') {
  const title = await screen.findByText(
    kind === 'unknown' ? m.outcomeUnknown : m.originalNotFound,
    { selector: 'strong' },
  );
  const element = title.closest('.fui-MessageBar, [role="alert"], [role="group"]');
  if (!(element instanceof HTMLElement))
    throw new Error('Actual editor recovery MessageBar missing');
  return within(element);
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
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', contextDescriptor);
});

describe('atlas accepted-event story evolution and cold recovery', () => {
  it('loads accepted story events for a linked place and submits a verified StoryPatch via executeStory', async () => {
    const test = bridge();
    mount();
    await openHallEvolution();
    await waitFor(() => expect(test.events).toHaveLength(1));
    expect(test.events[0]).toMatchObject({
      projectPath: project.path,
      sessionId: 'external-story-slot-10091',
      horizon: { kind: 'whole-book-author-plan' },
      targets: [
        {
          collection: 'objects',
          id: 'hall',
          version: 0,
          locationObjectId: 'hall',
          locationId: 'location-inn',
          locationRef,
        },
      ],
    });

    const eventSelect = await screen.findByLabelText('Verified story event (optional)');
    fireEvent.change(eventSelect, { target: { value: '0' } });
    fireEvent.change(screen.getByLabelText('Step 3 · Plain-language reason'), {
      target: { value: 'Night raid fire damaged the hall' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save story evolution' }));

    await screen.findByText('Story evolution saved and synced to the map.');
    expect(test.writes).toHaveLength(1);
    const input = test.writes[0]!;
    expect(input.command.intent).toBe('story_change');
    expect(input.command.eventRef).toEqual(metadata.eventRef);
    expect(input.command.qualificationRef).toEqual(metadata.qualificationRef);
    expect(input.command.sourceScope).toEqual(metadata.sourceScope);
    expect(input.command.storyPatches).toHaveLength(1);
    expect(input.command.storyPatches![0]).toMatchObject({
      collection: 'objects',
      id: 'hall',
      version: 0,
    });
    expect(test.normal).toEqual([]);
  });

  it('blocks story evolution for a hand-drawn locked object until unlocked', async () => {
    const test = bridge(),
      w = authored();
    w.objects.hall!.locks = [
      { ownerId: 'external-lock-owner', reason: 'Protected hand-drawn place' },
    ];
    test.chain.replaceDocument(w);
    mount();
    await openHallEvolution();
    await screen.findByText(/Protected hand-drawn place/);
    expect(screen.getByRole('button', { name: 'Save story evolution' })).toBeDisabled();
    expect(test.writes).toEqual([]);
  });

  it('reports rejected story evolution cleanly when Main refuses stale source', async () => {
    const test = bridge();
    test.reject();
    mount();
    await openHallEvolution();
    await waitFor(() => expect(test.events).toHaveLength(1));
    fireEvent.change(await screen.findByLabelText('Verified story event (optional)'), {
      target: { value: '0' },
    });
    fireEvent.change(screen.getByLabelText('Step 3 · Plain-language reason'), {
      target: { value: 'Stale source change' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save story evolution' }));
    await screen.findByText('Could not save story evolution. Check inputs and try again.');
    expect(test.writes).toHaveLength(1);
  });

  it('recovers a cold pending story original through reconciliation and allows explicit discard only when not found', async () => {
    const request = coldRequest(),
      raw = JSON.stringify(request);
    localStorage.setItem(key(), raw);
    const test = bridge();
    mount();
    await recovery('unknown');
    expect(screen.queryByRole('button', { name: s.abandon })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: m.files.title }));
    expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
    expect(screen.getByRole('button', { name: m.undo })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: m.reconcileOutcome }));
    const bar = await recovery('not-found');
    expect(test.reconciles.map((call) => call.operationId)).toEqual([request.command.operationId]);
    fireEvent.click(bar.getByRole('button', { name: s.abandon }));
    await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
    expect(test.writes).toEqual([]);
  });

  it('blocks cross-purpose writes on malformed or conflicting pending story storage without guessing identity', async () => {
    localStorage.setItem(key(), '{');
    const bad = bridge(),
      badView = mount();
    await screen.findByText(s.storageError);
    fireEvent.click(screen.getByRole('button', { name: m.files.title }));
    expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
    expect(screen.queryByRole('button', { name: m.reconcileOutcome })).toBeNull();
    expect(bad.writes).toEqual([]);
    badView.unmount();

    localStorage.clear();
    localStorage.setItem(key(), JSON.stringify(coldRequest()));
    localStorage.setItem(
      'closure.atlas.managed-image:' + project.projectId,
      JSON.stringify({
        operationId: 'cold-image-original',
        previewId: 'gone-image',
        mapId: 'inn',
        baseRevision: 0,
        mapVersion: 0,
        mapping: { kind: 'retain-normalized' },
      }),
    );
    const conflicting = bridge();
    mount();
    await screen.findByText('atlas:multiple-pending-purposes');
    expect(conflicting.writes).toEqual([]);
    expect(conflicting.reconciles).toEqual([]);
  });

  it('keeps known story absence when persisted bytes change before retry and sends no retry RPC', async () => {
    const request = coldRequest(),
      raw = JSON.stringify(request);
    localStorage.setItem(key(), raw);
    const test = bridge();
    mount();
    await recovery('unknown');
    fireEvent.click(screen.getByRole('button', { name: m.reconcileOutcome }));
    const bar = await recovery('not-found');
    localStorage.setItem(key(), raw + ' ');
    fireEvent.click(bar.getByRole('button', { name: s.abandon }));
    await screen.findByText('atlas:story-recovery-changed');
    expect(test.writes).toEqual([]);
    expect(localStorage.getItem(key())).toBe(raw + ' ');
  });

  it('enforces story-redo-source-required policy after undoing a story_change', async () => {
    const test = bridge();
    const svc = new AtlasService(
      test.chain.repository,
      test.chain.authority,
      {
        check: (_w, command) =>
          command.redoOf && command.intent === 'story_change'
            ? [
                {
                  code: 'story-redo-source-required',
                  message: 'Story redo requires fresh accepted source qualification.',
                },
              ]
            : [],
      },
      test.chain.adapter,
    );
    const req = coldRequest();
    const applied = await svc.edit(req.command);
    expect(applied.receipt.status).toBe('applied');
    const undone = await svc.undo(req.command.operationId, {
      operationId: 'undo-story-1',
      projectId: project.projectId,
      baseRevision: applied.receipt.revision,
      actor: { id: 'author', kind: 'author' },
    });
    expect(undone.receipt.status).toBe('applied');
    const redone = await svc.redo(req.command.operationId, {
      operationId: 'redo-story-1',
      projectId: project.projectId,
      baseRevision: undone.receipt.revision,
      actor: { id: 'author', kind: 'author' },
    });
    expect(redone.receipt.status).toBe('rejected');
    expect(redone.receipt.diagnostics.some((d) => d.code === 'story-redo-source-required')).toBe(
      true,
    );
  });

  it('preserves exact bilingual story label formatting without losing large ordinal precision', () => {
    for (const locale of ['en-US', 'zh-CN'] as const) {
      const labels = atlasMessages[locale];
      expect(labels.storyTargetLabel('unknown', 'objects', '0target')).toBe(
        'unknown · objects · 0target',
      );
      expect(labels.storyLocationLabel('unknown', '0object', '0reference')).toBe(
        'unknown · 0object · 0reference',
      );
      expect(labels.storyEventLabel('0episode', 'unknown', '0patch', '0')).toBe(
        '0episode · unknown · 0patch · 0',
      );
      expect(labels.storyEventLabel('0episode', 'unknown', '0patch', '900719925474099312345')).toBe(
        '0episode · unknown · 0patch · 900719925474099312345',
      );
      expect(labels.storyOrdinalLabel('0domain', '900719925474099312345')).toBe(
        locale === 'en-US'
          ? 'Registered ordinal point: 0domain · 900719925474099312345'
          : '已注册序位点: 0domain · 900719925474099312345',
      );
    }
  });
});
