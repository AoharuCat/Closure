import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClosureDesktopApi } from '@closure/shared-contracts';
import {
  AtlasService,
  type AtlasCommand,
  type AtlasWorkspace as Workspace,
  type CollectionName,
  type CommandPolicy,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasArchiveMappingItem,
  AtlasArchiveMappingPage,
  AtlasAuthorDelivery,
  AtlasQualifiedPage,
  AtlasSelectedCall,
  AtlasWorkspaceApi,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { EditorArchiveRequest } from '../src/features/atlas/ports';
import { AtlasWorkspace } from '../src/features/atlas/AtlasWorkspace';
import { atlasMessages } from '../src/features/atlas/messages';
import { useAppStore } from '../src/shared/store/appStore';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { gate, sharedUiChain, sharedUiWorkspace } from './atlasSharedUiFixture';

// Real wrapper/host/Editor/session/Fluent/store/core/repository. Main discovery,
// native original ledger, source authorization and raster are EXTERNAL doubles.
// The explicit test policy below produces real core receipts, not native proof.
const project = {
  projectId: '10091',
  path: '/private/archive-a',
  name: 'Archive A',
  type: 'novel' as const,
};
const other = { ...project, projectId: '10092', path: '/private/archive-b', name: 'Archive B' };
const m = atlasMessages['en-US'],
  a = m.archive;
const key = (id = project.projectId) => 'closure.atlas.archive-adoption:' + id;
const contextDescriptor = Object.getOwnPropertyDescriptor(
  HTMLCanvasElement.prototype,
  'getContext',
)!;
const namespace: Extract<AtlasArchiveMappingItem, { kind: 'namespace' }> = {
  kind: 'namespace',
  slotId: 'native-namespace-slot',
  namespace: 'external:opaque',
  schemaVersion: 1,
  collision: false,
  choices: ['source'],
};
const foreignSlots: Exclude<AtlasArchiveMappingItem, { kind: 'option' }>[] = [
  {
    kind: 'authority',
    slotId: 'native-authority-slot',
    sourceId: 'foreign-chapter',
    slot: '/objects/source-room/sourceRefs/0',
    choices: ['unbound'],
  },
  {
    kind: 'location',
    slotId: 'native-location-slot',
    sourceId: 'foreign-location',
    choices: ['unbound', 'location'],
  },
  {
    kind: 'binding',
    slotId: 'native-binding-slot',
    sourceId: 'foreign-binding',
    targetKind: 'location',
    choices: ['unbound', 'location'],
  },
  {
    kind: 'binding',
    slotId: 'native-reserved-slot',
    sourceId: 'foreign-reserved',
    targetKind: 'reserved-rule',
    choices: ['unbound'],
  },
  namespace,
];
const options: Extract<AtlasArchiveMappingItem, { kind: 'option' }>[] = [
  {
    kind: 'option',
    choiceId: 'actual-location-choice',
    targetKind: 'location',
    targetId: 'actual-destination-location',
  },
  {
    kind: 'option',
    choiceId: 'actual-scene-choice',
    targetKind: 'scene',
    targetId: 'actual-destination-scene',
  },
];
function coldRequest(): EditorArchiveRequest {
  return {
    version: 1,
    projectId: project.projectId,
    adoption: {
      operationId: 'cold-archive-original',
      previewId: 'gone-archive-preview',
      baseRevision: 0,
      mapping: { kind: 'same-project', sourceRevision: 7 },
      namespaces: [{ namespace: namespace.namespace, schemaVersion: 1, choice: 'source' }],
    },
  };
}
function bridge() {
  const chain = sharedUiChain(sharedUiWorkspace(project.projectId)),
    otherChain = sharedUiChain(sharedUiWorkspace(other.projectId));
  const current = (path: string) => (path === project.path ? chain : otherChain);
  const session = (path: string) => ({
    sessionId: 'external-archive-slot-' + current(path).storage.projectId,
    projectPath: path,
    projectId: current(path).storage.projectId,
    actorId: 'external-main-author',
  });
  const writes: Parameters<AtlasWorkspaceApi['adoptArchive']>[0][] = [],
    discoveries: Parameters<AtlasWorkspaceApi['archiveMapping']>[0][] = [];
  const reconciles: Parameters<AtlasWorkspaceApi['reconcile']>[0][] = [],
    normal: Parameters<AtlasWorkspaceApi['execute']>[0][] = [];
  const others: string[] = [],
    reads: string[] = [],
    qualified: Parameters<AtlasWorkspaceApi['selectContext']>[0][] = [],
    cancellations: string[] = [];
  const listeners = new Set<Parameters<ClosureDesktopApi['onToolEvent']>[0]>();
  const onToolEvent: ClosureDesktopApi['onToolEvent'] = (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const ledger = new Map<string, { projectId: string; outcome: AtlasAuthorDelivery }>();
  let mode: 'settled' | 'before' | 'after' = 'settled',
    sourceProjectId = project.projectId,
    previewNumber = 0;
  let refusal: 'needs-mapping' | 'rejected' | 'core-rejected' | undefined,
    failNextReadback = false,
    readFault = false;
  let holdAdoption: ReturnType<typeof gate> | undefined,
    holdDiscovery: ReturnType<typeof gate> | undefined;
  let transform:
    | ((
        page: AtlasArchiveMappingPage,
        input: Parameters<AtlasWorkspaceApi['archiveMapping']>[0],
      ) => AtlasArchiveMappingPage)
    | undefined;
  let chooserResult: 'ready' | 'needs-mapping' | 'cancelled' | 'rejected' = 'ready';
  let importedDeltas: (workspace: Workspace) => AtlasCommand['deltas'] = () => [];
  const policy: CommandPolicy = {
    authorizeArchiveAdoption: () => [],
    check: () =>
      refusal === 'core-rejected'
        ? [
            {
              code: 'external-native-refusal',
              message: 'External Main refused the original archive',
            },
          ]
        : [],
  };
  const service = (path: string) => {
    const c = current(path);
    return new AtlasService(c.repository, c.authority, policy, c.adapter);
  };
  const read: AtlasWorkspaceApi['read'] = async (input) => {
    reads.push(input.projectPath);
    if (readFault) {
      readFault = false;
      throw new Error('External post-adoption readback failed');
    }
    return {
      session: session(input.projectPath),
      workspace: await current(input.projectPath).repository.read(
        session(input.projectPath).projectId,
      ),
      sourceRevision: 'external-current-source',
    };
  };
  const selected = {
    selectionId: 'external-qualified-archive-selection',
    contextRevision: 'qualified-external',
    scope: { projectId: project.projectId },
  };
  const qualifiedRead = async <K extends CollectionName>(
    _input: AtlasSelectedCall & { collection: K; limit?: number; cursor?: string },
  ): Promise<AtlasQualifiedPage<K>> => ({
    selected,
    page: {
      revision: 0,
      evaluatedScope: selected.scope,
      items: [],
      completeness: 'complete',
      diagnostics: [],
      sourceVersions: [],
    },
  });
  const api: AtlasWorkspaceApi = {
    open: (input) => read({ ...input, sessionId: session(input.projectPath).sessionId }),
    read,
    openArchive: async () => {
      others.push('open-archive');
      previewNumber++;
      if (chooserResult === 'cancelled') return { status: 'cancelled' };
      if (chooserResult === 'rejected')
        return {
          status: 'rejected',
          message: 'External ZIP rejected',
          diagnostics: [{ code: 'zip-rejected', message: 'External ZIP rejected' }],
        };
      if (chooserResult === 'needs-mapping')
        return {
          status: 'needs-mapping',
          kind: 'archive',
          previewId: 'archive-preview-' + previewNumber,
          diagnostics: [
            { code: 'cross-work', message: 'External foreign archive requires mapping' },
          ],
        };
      return {
        status: 'ready',
        kind: 'archive',
        previewId: 'archive-preview-' + previewNumber,
        projectId: sourceProjectId,
        revision: 7,
        mapCount: 1,
        assetCount: 0,
        diagnostics: [],
      };
    },
    archiveMapping: async (input) => {
      discoveries.push(structuredClone(input));
      const held = holdDiscovery;
      holdDiscovery = undefined;
      if (held) {
        held.entered.resolve();
        await held.release.promise;
        held.finished.resolve();
      }
      const page: AtlasArchiveMappingPage = {
        status: 'ready',
        previewId: input.discovery.previewId,
        zipSha256: 'c'.repeat(64),
        sourceProjectId,
        sourceRevision: 7,
        baseRevision: input.discovery.baseRevision,
        mappingRevision: 'd'.repeat(64),
        completeness: 'complete',
        diagnostics: [
          { code: 'external-opaque', message: 'Opaque foreign values remain unresolved' },
        ],
        items:
          input.discovery.section === 'options'
            ? structuredClone(options)
            : sourceProjectId === project.projectId
              ? [structuredClone(namespace)]
              : structuredClone(foreignSlots),
      };
      return transform ? transform(page, input) : page;
    },
    adoptArchive: async (input) => {
      writes.push(structuredClone(input));
      const held = holdAdoption;
      holdAdoption = undefined;
      if (held) {
        held.entered.resolve();
        await held.release.promise;
        held.finished.resolve();
      }
      if (refusal === 'needs-mapping' || refusal === 'rejected')
        return {
          status: refusal,
          diagnostics: [
            { code: 'external-preparation', message: 'External native preparation diagnostic' },
          ],
        };
      if (mode === 'before')
        return {
          status: 'unknown',
          operationId: input.adoption.operationId,
          reason: 'External archive original unresolved',
        };
      const c = current(input.projectPath),
        w = await c.repository.read(c.storage.projectId);
      const before =
        w.extensions?.find((e) => e.namespace === namespace.namespace && e.schemaVersion === 1) ??
        null;
      const deltas = importedDeltas(w);
      const extensionChanges: NonNullable<AtlasCommand['extensionChanges']> =
        input.adoption.namespaces?.some(
          (choice) =>
            choice.namespace === namespace.namespace &&
            choice.schemaVersion === 1 &&
            choice.choice === 'target',
        )
          ? []
          : [
              {
                namespace: namespace.namespace,
                schemaVersion: 1,
                before,
                after: {
                  namespace: namespace.namespace,
                  schemaVersion: 1,
                  payload: {
                    opaque: 'actual-external-namespace-value',
                    originalSlot: '/foreign/source',
                  },
                },
              },
            ];
      const command: AtlasCommand = {
        operationId: input.adoption.operationId,
        projectId: w.projectId,
        baseRevision: input.adoption.baseRevision,
        actor: { id: 'external-native-import', kind: 'import' },
        intent: 'design_revision',
        preconditions: deltas.map((delta) => ({
          collection: delta.collection,
          id: delta.id,
          version: w[delta.collection][delta.id]?.version ?? null,
        })),
        deltas,
        archiveAdoption: {
          schemaVersion: 1,
          operationId: input.adoption.operationId,
          zipSha256: 'c'.repeat(64),
          sourceProjectId,
          sourceRevision: input.adoption.mapping.sourceRevision,
          deltaDigest: 'e'.repeat(64),
          metadataDigest: 'f'.repeat(64),
        },
        ...(extensionChanges.length ? { extensionChanges } : {}),
      };
      const delivery = await service(input.projectPath).edit(command);
      const outcome: AtlasAuthorDelivery = {
        status: 'settled',
        delivery: {
          ...delivery,
          warnings: [
            ...delivery.warnings,
            { code: 'external-retained', message: 'External native retained opaque provenance' },
          ],
        },
        native: {
          conversationId: 'external-native-conversation',
          occurrenceKey: 'external-native-original',
        },
      };
      ledger.set(input.adoption.operationId, { projectId: w.projectId, outcome });
      // This is the genuine adoption-return -> author-read boundary, not raster or source reads.
      if (failNextReadback) {
        readFault = true;
        failNextReadback = false;
      }
      return mode === 'after'
        ? {
            status: 'unknown',
            operationId: input.adoption.operationId,
            reason: 'External archive original unresolved',
          }
        : outcome;
    },
    reconcile: async (input) => {
      reconciles.push(structuredClone(input));
      const entry = ledger.get(input.operationId);
      return entry?.projectId === session(input.projectPath).projectId
        ? entry.outcome
        : { status: 'not-found' };
    },
    execute: async (input) => {
      normal.push(structuredClone(input));
      const request = input.request,
        currentService = service(input.projectPath);
      const delivery =
        request.kind === 'edit'
          ? await currentService.edit(request.command)
          : await currentService[request.kind](request.targetOperationId, request.identity);
      return {
        status: 'settled',
        delivery,
        native: {
          conversationId: 'external-native-normal',
          occurrenceKey: 'external-native-normal-original',
        },
      };
    },
    chooseBaseImage: async () => {
      others.push('choose-image');
      return { status: 'cancelled' };
    },
    discardPreview: async () => {
      others.push('discard-preview');
    },
    saveArchive: async () => {
      others.push('save-archive');
      return { status: 'cancelled' };
    },
    savePng: async () => {
      others.push('save-png');
      return { status: 'cancelled' };
    },
    readPreviewImage: async () => {
      throw new Error('No archive raster read expected');
    },
    readManagedImage: async () => {
      throw new Error('No managed image installed in fixture');
    },
    adoptManagedImage: async (input) => {
      others.push('adopt-image');
      return {
        status: 'unknown',
        operationId: input.adoption.operationId,
        reason: 'External image unknown',
      };
    },
    generate: async (input) => {
      others.push('generate');
      return {
        status: 'unknown',
        operationId: input.request.operationId,
        reason: 'External generation unknown',
      };
    },
    adoptGeneration: async () => {
      throw new Error('Unexpected generation adoption');
    },
    storyEvents: async () => ({
      projectId: project.projectId,
      mapRevision: 0,
      optionsRevision: 'external-event-options',
      items: [],
      completeness: 'complete',
      diagnostics: [],
    }),
    executeStory: async (input) => {
      others.push('execute-story');
      return {
        status: 'unknown',
        operationId: input.command.operationId,
        reason: 'External story unknown',
      };
    },
    executeStoryRedo: async () => {
      throw new Error('Fresh story redo requires its actual separate native port');
    },
    bindingTargets: async () => ({
      sourceRevision: 'external-locations',
      mapRevision: 0,
      completeness: 'complete',
      items: [],
    }),
    resolveEntry: async (input) => ({
      requestId: input.requestId,
      target: input.target,
      sourceRevision: 'external-locations',
      mapRevision: 0,
      status: 'unmapped',
      matches: [],
    }),
    sourceNavigation: async () => ({ status: 'unavailable', reason: 'unsupported-domain' }),
    query: async () => ({}),
    sceneReadback: async () => {
      throw new Error('Raw author scene is not qualified reading');
    },
    contextOptions: async (input) => ({
      projectId: project.projectId,
      sourceRevision: 'qualified-external',
      mapRevision: 0,
      optionsRevision: 'qualified-options',
      ...(input.horizonId ? { selectedHorizonId: input.horizonId } : {}),
      horizons: [{ id: 'whole', kind: 'whole-book-author-plan' }],
      times: [{ id: 'unknown', kind: 'unknown', reason: 'Explicit unknown time' }],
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
    cancel: async (input) => {
      cancellations.push(input.targetRequestId);
    },
    close: async () => {},
  };
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      atlas: { ...api },
      agent: { onToolEvent },
      fs: {
        readFile: async () => {
          throw new Error('No renderer raw archive/source read');
        },
      },
    },
  });
  return {
    chain,
    otherChain,
    api,
    writes,
    discoveries,
    reconciles,
    normal,
    others,
    reads,
    qualified,
    cancellations,
    mode(value: 'settled' | 'before' | 'after') {
      mode = value;
    },
    source(value: string) {
      sourceProjectId = value;
    },
    chooser(value: 'ready' | 'needs-mapping' | 'cancelled' | 'rejected') {
      chooserResult = value;
    },
    refuse(value: 'needs-mapping' | 'rejected' | 'core-rejected' | undefined) {
      refusal = value;
    },
    pages(value: typeof transform) {
      transform = value;
    },
    deltas(value: typeof importedDeltas) {
      importedDeltas = value;
    },
    holdAdoption(held: ReturnType<typeof gate>) {
      holdAdoption = held;
    },
    holdDiscovery(held: ReturnType<typeof gate>) {
      holdDiscovery = held;
    },
    failReadback() {
      failNextReadback = true;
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
function panel() {
  return within(screen.getByRole('region', { name: a.title }));
}
function change(label: string, value: string) {
  fireEvent.change(panel().getByLabelText(label), { target: { value } });
}
async function openFilesMenu() {
  const trigger = await screen.findByRole('button', { name: m.files.title });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger);
  return trigger;
}
async function preview() {
  await openFilesMenu();
  fireEvent.click(await screen.findByRole('button', { name: m.files.openArchive }));
  await screen.findByRole('heading', { name: a.title });
}
async function previewCancelled() {
  await openFilesMenu();
  fireEvent.click(screen.getByRole('button', { name: m.files.openArchive }));
  await screen.findByText(m.files.cancelled);
}
async function review(mode: 'same-project' | 'copy-spatial' = 'same-project') {
  await preview();
  fireEvent.click(panel().getByRole('button', { name: a.review }));
  await panel().findByLabelText(a.mode);
  change(a.mode, mode);
}
function namespaceChoice(value = 'source', item = namespace) {
  change(m.archiveNamespaceLabel(item.namespace, item.schemaVersion), value);
}
function apply() {
  fireEvent.click(panel().getByRole('button', { name: a.apply }));
}
function retry(label = m.reconcileOutcome) {
  fireEvent.click(screen.getByRole('button', { name: label }));
}
async function recovery(kind: 'unknown' | 'not-found') {
  const title = await screen.findByText(
    kind === 'unknown' ? m.outcomeUnknown : m.originalNotFound,
    { selector: 'strong' },
  );
  const group = title.closest('.fui-MessageBar, [role="alert"], [role="group"]');
  if (!(group instanceof HTMLElement)) throw new Error('Actual recovery MessageBar missing');
  return within(group);
}
async function complete(test: ReturnType<typeof bridge>, status: 'applied' | 'no-op' = 'applied') {
  await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
  const w = await test.chain.repository.read(project.projectId),
    last = test.writes.at(-1)!;
  expect(w.receipts[last.adoption.operationId]?.receipt.status).toBe(status);
  return w;
}
async function dirty() {
  fireEvent.click(
    within(await screen.findByRole('group', { name: m.objects })).getByRole('button', {
      name: /^Hall ·/,
    }),
  );
  const input = screen
    .getAllByLabelText('Place name')
    .find((node) => node instanceof HTMLInputElement && node.value === 'Hall');
  if (!(input instanceof HTMLInputElement)) throw new Error('Actual ordinary title input missing');
  fireEvent.change(input, { target: { value: 'Unsaved archive-side title' } });
  return input;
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

describe('atlas normal archive adoption renderer', () => {
  it('requires an explicit import mode and Apply after a real ready archive preview', async () => {
    const test = bridge();
    mount();
    await preview();
    expect(test.writes).toEqual([]);
    expect(test.discoveries).toEqual([]);
    fireEvent.click(panel().getByRole('button', { name: a.review }));
    await panel().findByLabelText(a.mode);
    expect(panel().getByRole('button', { name: a.apply })).toBeDisabled();
    namespaceChoice();
    expect(panel().getByRole('button', { name: a.apply })).toBeDisabled();
    change(a.mode, 'same-project');
    expect(panel().getByRole('button', { name: a.apply })).toBeEnabled();
    expect(test.writes).toEqual([]);
    apply();
    await complete(test);
    expect(test.writes).toHaveLength(1);
    expect(test.others).toEqual(['open-archive']);
  });
  it('discovers actual source identity and choices for a needs mapping preview', async () => {
    const test = bridge();
    test.source('foreign-work');
    test.chooser('needs-mapping');
    mount();
    await review('copy-spatial');
    expect(test.discoveries).toEqual([
      {
        projectPath: project.path,
        sessionId: 'external-archive-slot-10091',
        requestId: expect.any(String),
        discovery: { previewId: 'archive-preview-1', baseRevision: 0, section: 'slots' },
      },
    ]);
    expect(panel().getByText(m.archiveSourceLabel('foreign-work', 7))).toBeVisible();
    expect(panel().getByText(m.archiveBasisLabel(0, 'c'.repeat(64), 'd'.repeat(64)))).toBeVisible();
    expect(panel().getByRole('option', { name: a.sameProject })).toBeDisabled();
    expect(test.writes).toEqual([]);
    expect(
      panel().getByText(m.historyFieldLabel(a.pointer, '/objects/source-room/sourceRefs/0')),
    ).toBeVisible();
  });
  it('submits the exact saved same project import request while retaining mounted author drafts', async () => {
    for (const touched of [true, false]) {
      const test = bridge(),
        initial = sharedUiWorkspace(project.projectId);
      initial.maps.inn!.viewKind = 'region';
      delete initial.maps.inn!.floorId;
      delete initial.objects.hall!.floorId;
      delete initial.features['view-hall']!.floorId;
      initial.objects.hall!.geometry = {
        type: 'terrain',
        width: 2,
        height: 2,
        origin: { x: 0, y: 0 },
        cellSize: 1,
        values: [0.2, 0.2, 0.2, 0.2],
      };
      test.chain.replaceDocument(initial);
      const importedId = touched ? 'hall' : 'kitchen';
      test.deltas((w) => [
        {
          op: 'put',
          collection: 'objects',
          id: importedId,
          value: {
            ...w.objects[importedId]!,
            geometry: {
              type: 'terrain',
              width: 2,
              height: 2,
              origin: { x: 0, y: 0 },
              cellSize: 1,
              values: [0.8, 0.8, 0.8, 0.8],
            },
          },
        },
      ]);
      const view = mount(),
        input = await dirty(),
        canvas = screen.getByLabelText(m.canvas);
      fireEvent.click(screen.getByRole('button', { name: m.tool.terrain }));
      fireEvent.click(screen.getByRole('button', { name: m.brushApply }));
      const geometryApply = screen.getByRole('button', { name: m.apply });
      expect(geometryApply).toBeEnabled();
      expect(test.normal).toEqual([]);
      await review();
      namespaceChoice();
      apply();
      const current = await complete(test);
      expect(test.writes[0]).toEqual({
        projectPath: project.path,
        sessionId: 'external-archive-slot-10091',
        requestId: expect.any(String),
        adoption: {
          operationId: expect.any(String),
          previewId: 'archive-preview-1',
          baseRevision: 0,
          mapping: { kind: 'same-project', sourceRevision: 7 },
          namespaces: [{ namespace: namespace.namespace, schemaVersion: 1, choice: 'source' }],
        },
      });
      const receipt = current.receipts[test.writes[0]!.adoption.operationId]!.receipt;
      expect(current.objects[importedId]!.version).toBeGreaterThan(
        initial.objects[importedId]!.version,
      );
      expect(receipt.changes).toEqual([
        expect.objectContaining({
          collection: 'objects',
          id: importedId,
          beforeVersion: initial.objects[importedId]!.version,
          afterVersion: current.objects[importedId]!.version,
        }),
      ]);
      expect(current.features['view-hall']!.version).toBe(initial.features['view-hall']!.version);
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue('Unsaved archive-side title');
      expect(screen.getByLabelText(m.canvas)).toBe(canvas);
      expect(current.objects.hall?.title).toBe('Hall');
      expect(
        within(screen.getByRole('group', { name: m.objects })).getByRole('button', {
          name: /^Hall ·/,
        }),
      ).toHaveAttribute('aria-pressed', 'true');
      if (touched) {
        expect(await screen.findByText(m.staleGeometry)).toBeVisible();
        expect(geometryApply).toBeDisabled();
        fireEvent.click(geometryApply);
        expect(test.normal).toEqual([]);
        expect(
          (await test.chain.repository.read(project.projectId)).objects.hall!.geometry,
        ).toEqual(current.objects.hall!.geometry);
        fireEvent.click(screen.getByRole('button', { name: m.rebaseGeometry }));
      } else {
        expect(current.objects.hall!.version).toBe(initial.objects.hall!.version);
        expect(screen.queryByText(m.staleGeometry)).toBeNull();
      }
      expect(geometryApply).toBeEnabled();
      fireEvent.click(geometryApply);
      await waitFor(() => expect(test.normal).toHaveLength(1));
      await waitFor(async () =>
        expect((await test.chain.repository.read(project.projectId)).revision).toBeGreaterThan(
          current.revision,
        ),
      );
      const edited = await test.chain.repository.read(project.projectId);
      const request = test.normal[0]!.request;
      if (request.kind !== 'edit') throw new Error('Expected actual geometry edit');
      expect(request.command.baseRevision).toBe(current.revision);
      expect(request.command.preconditions).toEqual([
        { collection: 'objects', id: 'hall', version: current.objects.hall!.version },
      ]);
      expect(edited.receipts[request.command.operationId]!.receipt.status).toBe('applied');
      expect(edited.objects.hall!.geometry).not.toEqual(initial.objects.hall!.geometry);
      expect(edited.objects.hall!.geometry).not.toEqual(current.objects[importedId]!.geometry);
      expect(edited.objects.hall!.title).toBe('Hall');
      expect(input).toHaveValue('Unsaved archive-side title');
      view.unmount();
    }
  });
  it('copies spatial records using only explicitly returned target options and unbound choices', async () => {
    const test = bridge();
    test.source('foreign-work');
    test.chooser('needs-mapping');
    mount();
    await review('copy-spatial');
    namespaceChoice();
    change(m.archiveSlotLabel(a.authority, 'foreign-chapter'), 'unbound');
    change(m.archiveSlotLabel(a.binding, 'foreign-reserved'), 'unbound');
    expect(panel().getByRole('button', { name: a.apply })).toBeDisabled();
    fireEvent.click(panel().getByRole('button', { name: a.loadOptions }));
    await waitFor(() =>
      expect(
        within(
          panel().getByLabelText(m.archiveSlotLabel(a.location, 'foreign-location')),
        ).getByRole('option', {
          name: m.archiveSlotLabel(a.location, 'actual-destination-location'),
        }),
      ).toBeInTheDocument(),
    );
    expect(
      within(panel().getByLabelText(m.archiveSlotLabel(a.binding, 'foreign-reserved'))).queryByRole(
        'option',
        { name: m.archiveSlotLabel(a.location, 'actual-destination-location') },
      ),
    ).toBeNull();
    change(m.archiveSlotLabel(a.location, 'foreign-location'), 'actual-location-choice');
    change(m.archiveSlotLabel(a.binding, 'foreign-binding'), 'unbound');
    apply();
    await complete(test);
    expect(test.writes[0]!.adoption.mapping).toEqual({
      kind: 'copy-spatial',
      sourceRevision: 7,
      locations: [{ sourceId: 'foreign-location', targetId: 'actual-destination-location' }],
      bindings: [
        { sourceId: 'foreign-binding', unbound: true },
        { sourceId: 'foreign-reserved', unbound: true },
      ],
      authorities: [{ slotId: 'native-authority-slot', choiceId: 'unbound' }],
    });
    expect(test.discoveries[1]!.discovery).toEqual({
      previewId: 'archive-preview-1',
      baseRevision: 0,
      section: 'options',
    });
    expect(JSON.stringify(test.writes[0]!.adoption)).not.toMatch(
      /AuthorityRef|NativeContext|permission|approval|actual-location-choice|mappingRevision|zipSha256/,
    );
  });
  it('requires explicit source or target choices for actual namespace slots', async () => {
    const test = bridge(),
      initial = sharedUiWorkspace(project.projectId);
    initial.extensions = [
      { namespace: namespace.namespace, schemaVersion: 1, payload: { keep: 'current-target' } },
    ];
    test.chain.replaceDocument(initial);
    test.pages((page) => ({
      ...page,
      items: [{ ...namespace, collision: true, choices: ['source', 'target'] }],
    }));
    mount();
    await review();
    expect(panel().getByText(a.collision)).toBeVisible();
    expect(panel().getByRole('button', { name: a.apply })).toBeDisabled();
    namespaceChoice('target');
    expect(panel().getByRole('button', { name: a.apply })).toBeEnabled();
    apply();
    const current = await complete(test, 'no-op');
    expect(current.extensions).toEqual(initial.extensions);
    expect(test.writes[0]!.adoption.namespaces).toEqual([
      { namespace: namespace.namespace, schemaVersion: 1, choice: 'target' },
    ]);
    expect(test.writes[0]!.adoption).not.toHaveProperty('extensionChanges');
  });
  it('requires complete coherent bounded slot pages and uses actual option cursors', async () => {
    const test = bridge(),
      second = { ...namespace, slotId: 'second-namespace-slot', namespace: 'external:second' };
    const destinations = Array.from({ length: 256 }, (_, index) => ({
      ...options[0]!,
      choiceId: 'actual-location-' + index,
      targetId: 'actual-destination-' + index,
    }));
    test.source('foreign-work');
    test.pages((page, input) =>
      input.discovery.section === 'slots'
        ? {
            ...page,
            items: input.discovery.cursor ? [...foreignSlots.slice(0, -1), second] : [namespace],
            completeness: input.discovery.cursor ? 'complete' : 'incomplete',
            ...(input.discovery.cursor ? {} : { nextCursor: 'actual-opaque-slot-cursor' }),
          }
        : {
            ...page,
            items: input.discovery.cursor ? [options[1]!] : destinations,
            completeness: input.discovery.cursor ? 'complete' : 'incomplete',
            ...(input.discovery.cursor ? {} : { nextCursor: 'actual-opaque-option-cursor' }),
          },
    );
    mount();
    await review('copy-spatial');
    namespaceChoice();
    expect(panel().getByText(a.incomplete)).toBeVisible();
    expect(panel().getByRole('button', { name: a.apply })).toBeDisabled();
    fireEvent.click(panel().getByRole('button', { name: a.moreSlots }));
    await panel().findByLabelText(m.archiveNamespaceLabel(second.namespace, 1));
    namespaceChoice('source', second);
    change(m.archiveSlotLabel(a.authority, 'foreign-chapter'), 'unbound');
    change(m.archiveSlotLabel(a.binding, 'foreign-reserved'), 'unbound');
    fireEvent.click(panel().getByRole('button', { name: a.loadOptions }));
    await panel().findByText(a.incompleteOptions);
    const location = panel().getByLabelText(m.archiveSlotLabel(a.location, 'foreign-location'));
    const binding = panel().getByLabelText(m.archiveSlotLabel(a.binding, 'foreign-binding'));
    const optionPaging = within(panel().getByRole('group', { name: a.options }));
    expect(within(location).getAllByRole('option')).toHaveLength(258);
    change(m.archiveSlotLabel(a.location, 'foreign-location'), destinations[1]!.choiceId);
    fireEvent.click(panel().getByRole('button', { name: a.moreOptions }));
    await waitFor(() =>
      expect(panel().getByRole('button', { name: a.moreOptions })).toBeDisabled(),
    );
    expect(location).toHaveValue(destinations[1]!.choiceId);
    expect(
      within(location).queryByRole('option', {
        name: m.archiveSlotLabel(a.location, destinations[0]!.targetId),
      }),
    ).toBeNull();
    expect(
      optionPaging.getByRole('button', { name: m.sourceHistory.previousChanges }),
    ).toBeEnabled();
    fireEvent.click(optionPaging.getByRole('button', { name: m.sourceHistory.previousChanges }));
    expect(
      within(binding).getByRole('option', {
        name: m.archiveSlotLabel(a.location, destinations[0]!.targetId),
      }),
    ).toBeInTheDocument();
    change(m.archiveSlotLabel(a.binding, 'foreign-binding'), destinations[0]!.choiceId);
    fireEvent.click(optionPaging.getByRole('button', { name: m.sourceHistory.nextChanges }));
    expect(location).toHaveValue(destinations[1]!.choiceId);
    expect(binding).toHaveValue(destinations[0]!.choiceId);
    expect(
      within(binding).getByRole('option', {
        name: m.archiveSlotLabel(a.location, destinations[0]!.targetId),
      }),
    ).toBeInTheDocument();
    expect(within(location).getAllByRole('option')).toHaveLength(3);
    expect(test.discoveries.map((call) => call.discovery)).toEqual([
      { previewId: 'archive-preview-1', baseRevision: 0, section: 'slots' },
      {
        previewId: 'archive-preview-1',
        baseRevision: 0,
        section: 'slots',
        cursor: 'actual-opaque-slot-cursor',
      },
      { previewId: 'archive-preview-1', baseRevision: 0, section: 'options' },
      {
        previewId: 'archive-preview-1',
        baseRevision: 0,
        section: 'options',
        cursor: 'actual-opaque-option-cursor',
      },
    ]);
    expect(panel().getByRole('button', { name: a.apply })).toBeEnabled();
    apply();
    await complete(test);
    expect(test.writes[0]!.adoption.namespaces).toHaveLength(2);
    expect(test.writes[0]!.adoption.mapping).toEqual({
      kind: 'copy-spatial',
      sourceRevision: 7,
      locations: [{ sourceId: 'foreign-location', targetId: destinations[1]!.targetId }],
      bindings: [
        {
          sourceId: 'foreign-binding',
          targetKind: 'location',
          targetId: destinations[0]!.targetId,
        },
        { sourceId: 'foreign-reserved', unbound: true },
      ],
      authorities: [{ slotId: 'native-authority-slot', choiceId: 'unbound' }],
    });
  });
  it('invalidates archive mapping review on current map source and project changes', async () => {
    const test = bridge();
    test.pages((page, input) =>
      input.discovery.section === 'options'
        ? { ...page, mappingRevision: 'changed-external-basis' }
        : page,
    );
    mount();
    await review();
    namespaceChoice();
    fireEvent.click(panel().getByRole('button', { name: a.loadOptions }));
    await panel().findByText(a.stale);
    expect(panel().queryByRole('button', { name: a.apply })).toBeNull();
    expect(test.writes).toEqual([]);
    test.pages(undefined);
    fireEvent.click(panel().getByRole('button', { name: a.review }));
    await panel().findByLabelText(a.mode);
    change(a.mode, 'same-project');
    namespaceChoice();
    act(() => test.emit());
    await waitFor(() => expect(screen.queryByRole('region', { name: a.title })).toBeNull());
    expect(test.writes).toEqual([]);
    await preview();
    const held = gate();
    test.holdDiscovery(held);
    fireEvent.click(panel().getByRole('button', { name: a.review }));
    await held.entered.promise;
    act(() => useAppStore.setState({ currentProject: other }));
    await act(async () => {
      held.release.resolve();
      await held.finished.promise;
    });
    await openFilesMenu();
    await screen.findByRole('button', { name: m.files.openArchive });
    expect(screen.queryByRole('region', { name: a.title })).toBeNull();
    expect(test.writes).toEqual([]);
  });
  it('invalidates archive preview ownership on replacement discard and base image selection', async () => {
    const test = bridge();
    mount();
    await review();
    namespaceChoice();
    const staleApply = panel().getByRole('button', { name: a.apply });
    fireEvent.click(screen.getByRole('button', { name: m.files.discardPreview }));
    await waitFor(() => expect(screen.queryByRole('region', { name: a.title })).toBeNull());
    fireEvent.click(staleApply);
    expect(test.writes).toEqual([]);
    await review();
    namespaceChoice();
    expect(test.discoveries.at(-1)!.discovery.previewId).toBe('archive-preview-2');
    await openFilesMenu();
    fireEvent.click(screen.getByRole('button', { name: m.files.chooseImage }));
    await waitFor(() => expect(screen.queryByRole('region', { name: a.title })).toBeNull());
    expect(test.writes).toEqual([]);
    expect(test.others).toEqual([
      'open-archive',
      'discard-preview',
      'open-archive',
      'choose-image',
    ]);
    test.chooser('cancelled');
    await previewCancelled();
    expect(test.writes).toEqual([]);
    test.chooser('rejected');
    await openFilesMenu();
    fireEvent.click(screen.getByRole('button', { name: m.files.openArchive }));
    await screen.findByText('External ZIP rejected');
    expect(screen.queryByRole('region', { name: a.title })).toBeNull();
    expect((await test.chain.repository.read(project.projectId)).revision).toBe(0);
  });
  it('shows actual needs mapping rejected and settled noncommitted diagnostics without inventing receipts', async () => {
    for (const disposition of ['needs-mapping', 'rejected', 'core-rejected'] as const) {
      const test = bridge();
      test.refuse(disposition);
      const view = mount();
      await review();
      namespaceChoice();
      apply();
      if (disposition === 'core-rejected') {
        await screen.findAllByText('External Main refused the original archive');
        await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
        const w = await test.chain.repository.read(project.projectId);
        expect(w.receipts[test.writes[0]!.adoption.operationId]?.receipt.status).toBe('rejected');
        expect(w.history).toEqual([]);
      } else {
        await panel().findByText(
          m.historyFieldLabel('external-preparation', 'External native preparation diagnostic'),
        );
        await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
        expect(panel().getByLabelText(m.archiveNamespaceLabel(namespace.namespace, 1))).toHaveValue(
          'source',
        );
        expect((await test.chain.repository.read(project.projectId)).receipts).toEqual({});
        expect(screen.queryByText(m.outcomeUnknown, { selector: 'strong' })).toBeNull();
      }
      expect(test.writes).toHaveLength(1);
      expect(test.reconciles).toEqual([]);
      view.unmount();
      localStorage.clear();
    }
  });
  it('reads back a committed import and displays actual metadata only history and warnings', async () => {
    const test = bridge();
    mount();
    await review();
    namespaceChoice();
    apply();
    const w = await complete(test),
      entry = w.history[0]!;
    const receipt = w.receipts[entry.operationId]!.receipt;
    expect(receipt.changes).toEqual([]);
    expect(receipt.extensionChanges).toEqual([
      { namespace: namespace.namespace, schemaVersion: 1 },
    ]);
    expect(w.revision).toBe(1);
    const warnings = await screen.findAllByText('External native retained opaque provenance');
    expect(warnings.some((node) => !node.closest('details'))).toBe(true);
    expect(entry.actor).toEqual({ id: 'external-native-import', kind: 'import' });
    expect(entry.intent).toBe('design_revision');
    expect(entry.archiveAdoption).toMatchObject({
      sourceRevision: 7,
      metadataDigest: 'f'.repeat(64),
    });
    const ext = w.extensions?.find(
      (item) => item.namespace === namespace.namespace && item.schemaVersion === 1,
    );
    expect(ext?.payload).toEqual({
      opaque: 'actual-external-namespace-value',
      originalSlot: '/foreign/source',
    });
    expect(JSON.stringify(entry)).not.toMatch(/approved at|happened at|2026-11/);
  });
  it('blocks every cross purpose write while an archive original is unresolved', async () => {
    const test = bridge();
    test.mode('before');
    const view = mount();
    const input = await dirty();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    await openFilesMenu();
    for (const label of [
      m.undo,
      m.redo,
      m.generate,
      m.files.openArchive,
      m.files.chooseImage,
      m.files.saveArchive,
      m.files.savePng,
    ])
      expect(screen.getByRole('button', { name: label })).toBeDisabled();
    for (const label of [a.apply, m.apply, m.story.loadEvents, m.story.save])
      for (const button of screen.queryAllByRole('button', { name: label }))
        expect(button).toBeDisabled();
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('Unsaved archive-side title');
    expect(test.normal).toEqual([]);
    expect(test.others).toEqual(['open-archive']);
    expect(test.writes).toHaveLength(1);
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    view.unmount();
    localStorage.clear();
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
    const managed = bridge(),
      managedView = mount();
    await recovery('unknown');
    await openFilesMenu();
    expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
    expect(managed.writes).toEqual([]);
    managedView.unmount();
    localStorage.clear();
    const generating = bridge();
    const regionWs = sharedUiWorkspace(project.projectId);
    regionWs.maps.inn!.viewKind = 'region';
    delete regionWs.maps.inn!.floorId;
    generating.chain.replaceDocument(regionWs);
    mount();
    await preview();
    fireEvent.change(screen.getByLabelText(m.newMap), {
      target: { value: 'Archive generation region' },
    });
    fireEvent.click(screen.getByRole('button', { name: m.addMap }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Archive generation region' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    fireEvent.change(screen.getByLabelText(m.newLayer), {
      target: { value: 'Archive generation layer' },
    });
    fireEvent.click(screen.getByRole('button', { name: m.addLayer }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Archive generation layer' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    fireEvent.change(screen.getByLabelText(m.generation.template), {
      target: { value: 'fantasy' },
    });
    fireEvent.click(screen.getByRole('button', { name: m.generate }));
    await screen.findByText('External generation unknown');
    await openFilesMenu();
    expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
    expect(generating.writes).toEqual([]);
  });
  it('reconciles the same original after unknown without another archive adoption', async () => {
    const test = bridge();
    test.mode('after');
    mount();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    const original = test.writes[0]!.adoption.operationId,
      raw = localStorage.getItem(key());
    expect(raw).toContain(original);
    retry();
    const w = await complete(test);
    expect(test.writes).toHaveLength(1);
    expect(test.reconciles.map((call) => call.operationId)).toEqual([original]);
    expect(w.history).toHaveLength(1);
    expect(w.history[0]!.operationId).toBe(original);
  });
  it('retries a known absent original only with its live preview and matching persisted request', async () => {
    const test = bridge();
    test.mode('before');
    const view = mount();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    retry();
    await recovery('not-found');
    const original = structuredClone(test.writes[0]!.adoption);
    test.mode('settled');
    retry(m.retryEdit);
    await complete(test);
    expect(test.writes.map((call) => call.adoption)).toEqual([original, original]);
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    view.unmount();
    localStorage.clear();
    const changed = bridge();
    changed.mode('before');
    mount();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    retry();
    await recovery('not-found');
    const saved = localStorage.getItem(key())!;
    localStorage.setItem(key(), saved + ' ');
    retry(m.retryEdit);
    await screen.findByText('atlas:archive-recovery-changed');
    await recovery('not-found');
    expect(screen.queryByText(m.outcomeUnknown, { selector: 'strong' })).toBeNull();
    expect(changed.writes).toHaveLength(1);
    expect(changed.reconciles).toHaveLength(1);
    expect(localStorage.getItem(key())).toBe(saved + ' ');
    expect(screen.queryByRole('button', { name: m.retryEdit })).toBeNull();
  });
  it('recovers a cold existing original without reopening a ZIP or requiring a preview', async () => {
    const test = bridge();
    test.mode('after');
    const view = mount();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    const request = test.writes[0]!.adoption,
      raw = localStorage.getItem(key());
    view.unmount();
    await act(async () => {});
    mount();
    await recovery('unknown');
    expect(localStorage.getItem(key())).toBe(raw);
    retry();
    await complete(test);
    expect(test.writes).toHaveLength(1);
    expect(test.others).toEqual(['open-archive']);
    expect(test.reconciles.at(-1)!.operationId).toBe(request.operationId);
  });
  it('explicitly discards only a cold known absent client archive request then permits a new chooser', async () => {
    const request = coldRequest(),
      raw = JSON.stringify(request);
    localStorage.setItem(key(), raw);
    const test = bridge(),
      saved = test.chain.storage.raw;
    mount();
    await recovery('unknown');
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    retry();
    const bar = await recovery('not-found');
    expect(test.reconciles.at(-1)!.operationId).toBe(request.adoption.operationId);
    expect(test.writes).toEqual([]);
    expect(localStorage.getItem(key())).toBe(raw);
    fireEvent.click(bar.getByRole('button', { name: a.abandon }));
    await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
    expect(test.chain.storage.raw).toBe(saved);
    expect(test.writes).toEqual([]);
    expect(test.normal).toEqual([]);
    expect(test.cancellations).toEqual([]);
    await review();
    namespaceChoice();
    apply();
    await complete(test);
    expect(test.writes).toHaveLength(1);
    expect(test.writes[0]!.adoption.operationId).not.toBe(request.adoption.operationId);
  });
  it('never offers client discard for unknown confirmed pending or a live original preview', async () => {
    const test = bridge();
    test.mode('before');
    const view = mount();
    await review();
    namespaceChoice();
    apply();
    await recovery('unknown');
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    retry();
    await recovery('not-found');
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    expect(screen.getByRole('button', { name: m.retryEdit })).toBeEnabled();
    view.unmount();
    localStorage.clear();
    const confirmed = bridge();
    confirmed.failReadback();
    const confirmedView = mount();
    await review();
    namespaceChoice();
    apply();
    await screen.findByText(m.readBackError);
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    expect(localStorage.getItem(key())).not.toBeNull();
    expect(
      (await confirmed.chain.repository.read(project.projectId)).receipts[
        confirmed.writes[0]!.adoption.operationId
      ]?.receipt.status,
    ).toBe('applied');
    expect(confirmed.writes).toHaveLength(1);
    expect(confirmed.reconciles).toEqual([]);
    confirmedView.unmount();
    localStorage.clear();
    const request = coldRequest(),
      raw = JSON.stringify(request);
    localStorage.setItem(key(), raw);
    const changed = bridge();
    mount();
    await recovery('unknown');
    retry();
    const bar = await recovery('not-found');
    localStorage.setItem(key(), raw + ' ');
    fireEvent.click(bar.getByRole('button', { name: a.abandon }));
    await screen.findByText('atlas:archive-recovery-changed');
    await recovery('not-found');
    expect(localStorage.getItem(key())).toBe(raw + ' ');
    expect(changed.writes).toEqual([]);
  });
  it('fails closed for invalid unavailable mismatched or incompatible pending storage', async () => {
    const malformed = bridge();
    localStorage.setItem(key(), '{');
    const badView = mount();
    await screen.findByText(a.storageError);
    await openFilesMenu();
    expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
    expect(screen.queryByRole('button', { name: m.reconcileOutcome })).toBeNull();
    expect(malformed.writes).toEqual([]);
    badView.unmount();
    localStorage.clear();
    const originalGet = Storage.prototype.getItem;
    const unavailable = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      name: string,
    ) {
      if (name === key()) throw new Error('External archive storage unavailable');
      return originalGet.call(this, name);
    });
    try {
      const test = bridge(),
        view = mount();
      await screen.findByText('External archive storage unavailable');
      await openFilesMenu();
      expect(screen.getByRole('button', { name: m.files.openArchive })).toBeDisabled();
      expect(test.writes).toEqual([]);
      view.unmount();
    } finally {
      unavailable.mockRestore();
    }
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
    const conflicting = bridge(),
      conflictView = mount();
    await screen.findByText('atlas:multiple-pending-purposes');
    expect(screen.queryByRole('button', { name: m.reconcileOutcome })).toBeNull();
    expect(conflicting.reconciles).toEqual([]);
    expect(conflicting.writes).toEqual([]);
    expect(localStorage.getItem(key())).not.toBeNull();
    conflictView.unmount();
    localStorage.clear();
    const invalidLive = bridge();
    invalidLive.pages((page) => ({ ...page, sourceRevision: -1 }));
    mount();
    await review();
    namespaceChoice();
    apply();
    await screen.findByText(m.invalid);
    expect(invalidLive.writes).toEqual([]);
    expect(localStorage.getItem(key())).toBeNull();
  });
  it('retries only readback after a confirmed import read failure', async () => {
    const test = bridge();
    test.failReadback();
    mount();
    const input = await dirty();
    await review();
    namespaceChoice();
    apply();
    await screen.findByText(m.readBackError);
    const original = test.writes[0]!.adoption.operationId;
    expect(localStorage.getItem(key())).toContain(original);
    expect(
      (await test.chain.repository.read(project.projectId)).receipts[original]?.receipt.status,
    ).toBe('applied');
    expect(screen.queryByRole('button', { name: a.abandon })).toBeNull();
    // Real host reports an RPC read failure as unavailable. Its existing reconnect
    // reopens this same mounted Editor and reads; no import/reconcile is replayed.
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect atlas' }));
    await waitFor(() => expect(localStorage.getItem(key())).toBeNull());
    expect(test.writes).toHaveLength(1);
    expect(test.reconciles).toEqual([]);
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue('Unsaved archive-side title');
    expect(
      screen.getAllByText('External native retained opaque provenance').length,
    ).toBeGreaterThan(0);
  });
  it('keeps late project results and actual undo redo outcomes in the original project epoch', async () => {
    const test = bridge(),
      held = gate();
    test.holdAdoption(held);
    mount();
    await review();
    namespaceChoice();
    apply();
    await held.entered.promise;
    const original = test.writes[0]!.adoption.operationId;
    act(() => useAppStore.setState({ currentProject: other }));
    await openFilesMenu();
    await screen.findByRole('button', { name: m.files.openArchive });
    await act(async () => {
      held.release.resolve();
      await held.finished.promise;
    });
    await waitFor(async () =>
      expect(
        (await test.chain.repository.read(project.projectId)).receipts[original]?.receipt.status,
      ).toBe('applied'),
    );
    expect((await test.otherChain.repository.read(other.projectId)).history).toEqual([]);
    expect(test.writes).toHaveLength(1);
    act(() => useAppStore.setState({ currentProject: project }));
    await recovery('unknown');
    retry();
    await complete(test);
    fireEvent.click(screen.getByRole('button', { name: m.undo }));
    await waitFor(() => expect(test.normal).toHaveLength(1));
    await waitFor(async () =>
      expect((await test.chain.repository.read(project.projectId)).history.at(-1)?.undoOf).toBe(
        original,
      ),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: m.redo })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: m.redo }));
    await waitFor(() => expect(test.normal).toHaveLength(2));
    await waitFor(async () =>
      expect((await test.chain.repository.read(project.projectId)).history.at(-1)?.redoOf).toBe(
        original,
      ),
    );
    expect(test.normal.map((call) => call.request.kind)).toEqual(['undo', 'redo']);
    expect(test.writes).toHaveLength(1);
  });
  it('keeps imported author history and unbound provenance out of qualified reading authority', async () => {
    const test = bridge();
    mount();
    await review();
    namespaceChoice();
    apply();
    await complete(test);
    fireEvent.click(screen.getByRole('button', { name: 'Qualified audit' }));
    const reading = within(screen.getByRole('region', { name: m.reading.title }));
    await waitFor(() =>
      expect(reading.getByLabelText(m.reading.horizon).querySelectorAll('option')).toHaveLength(2),
    );
    fireEvent.change(reading.getByLabelText(m.reading.horizon), { target: { value: 'whole' } });
    await waitFor(() =>
      expect(reading.getByLabelText(m.reading.time).querySelectorAll('option')).toHaveLength(2),
    );
    fireEvent.change(reading.getByLabelText(m.reading.time), { target: { value: 'unknown' } });
    fireEvent.change(reading.getByLabelText(m.reading.viewpoint), { target: { value: 'reader' } });
    fireEvent.click(reading.getByRole('button', { name: m.reading.read }));
    await waitFor(() => expect(test.qualified).toHaveLength(1));
    expect(test.qualified[0]!.selection).toEqual({
      optionsRevision: 'qualified-options',
      horizonId: 'whole',
      timeId: 'unknown',
      viewpointId: 'reader',
      includePlans: false,
      includeCandidates: false,
    });
    expect(
      reading.queryByText(
        /actual-external-namespace-value|external-native-import|metadataDigest|originalSlot/,
      ),
    ).toBeNull();
    expect(screen.queryByRole('region', { name: m.sourceHistory.title })).toBeNull();
    expect(test.writes).toHaveLength(1);
    for (const locale of ['en-US', 'zh-CN'] as const) {
      const catalog = atlasMessages[locale];
      for (const value of Object.values(catalog.archive)) expect(value).not.toMatch(/^atlas\./);
      expect(catalog.archiveSourceLabel('actual-source-id', 7)).toContain('actual-source-id');
      expect(catalog.archiveBasisLabel(0, 'actual-zip', 'actual-mapping')).toContain(
        'actual-mapping',
      );
      expect(catalog.archiveSlotLabel(catalog.archive.location, 'actual-id')).toContain(
        'actual-id',
      );
      expect(catalog.archiveNamespaceLabel('external:opaque', 1)).toContain('external:opaque');
      expect(catalog.sourceHistory.archiveMetadata).not.toMatch(/^atlas\./);
      expect(catalog.sourceHistory.archiveChanges).not.toMatch(/^atlas\./);
    }
  });
});
