import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { projectDocumentSchema, WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  CARD_RELATIONS_IPC,
  CHARACTER_GRAPH_IPC,
  type CardRelationsElectronAPI,
  type CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type { GraphSemanticCommand } from '@closure/shared-contracts/contracts/character-graph';

const transport = vi.hoisted(() => ({
  home: process.env.APPDATA ?? '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown>(),
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => transport.home,
    default: { ...actual, homedir: () => transport.home },
  };
});
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getPath: () => transport.home,
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (name: string, handler: (event: IpcMainInvokeEvent, ...input: unknown[]) => unknown) => {
          if (transport.handlers.has(name)) throw new Error(`duplicate-handler:${name}`);
          transport.handlers.set(name, handler);
        },
      ),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

import { app } from 'electron';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import * as native from '../main/runtime/piDurable/dialogueHostRegistry';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { registerCharacterGraphIpc } from '../main/characterGraph/registration';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { DEFAULT_SINGLE_INSTANCE_LEASE_MS, OwnerFence } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';

let off: (() => void) | undefined;
let home: string | undefined;
async function disposeProject() {
  off?.();
  const unwatchFrame = {};
  await transport.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  closeDb();
  vi.restoreAllMocks();
  transport.handlers.clear();
  off = undefined;
  if (home) rmBestEffort(home);
}
// Process-wide quit permanently closes native admission. Individual project
// lifetimes use project:unwatch; only the final file teardown performs app quit.
afterAll(() => native.closeAllDialogueHosts());

async function registeredProject(genericCard = false) {
  home = transport.home = mkdtempSync(path.join(tmpdir(), 'graph-main-registration-'));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(home, 'work-'));
  allowPath(root);
  const ids = [randomUUID(), randomUUID()];
  const document = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Main graph'),
    narrative_domain: { version: 1, cardNodes: [], issues: [] },
    episode_outlines: [],
    asset_cards: [
      ...ids.map((id, index) => ({
        id,
        name: `Character ${index}`,
        type: 'character',
        summary: '',
        status: 'active',
      })),
      ...(genericCard ? [{ id: 'synthetic-prop', name: 'Synthetic prop', type: 'prop' }] : []),
    ],
    relationship_graph: { version: 1, nodes: [], edges: [] },
    field_metadata: {
      relationship_graph: {
        version: 1,
        source: 'user',
        locked: false,
        stale: false,
        dependsOn: [],
      },
    },
  });
  saveProject(root, document);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  document.meta.project_id = projectId;
  saveProject(root, document);
  const url = 'file:///private-graph-renderer/index.html',
    frame = { url };
  let destroyed = false;
  const sender = Object.assign(new EventEmitter(), {
    id: genericCard ? 1701 : 1702,
    mainFrame: frame,
    isDestroyed: () => destroyed,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  const actualWindow = {
    isDestroyed: () => destroyed,
    webContents: sender,
  } as unknown as BrowserWindow;
  let window: BrowserWindow | null = actualWindow;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const installation = vi.spyOn(native, 'installNativeCharacterGraph');
  const install = () => {
    off = registerCharacterGraphIpc({ getMainWindow: () => window, rendererDocumentUrl: url });
  };
  const invoke = async <K extends keyof CharacterGraphElectronAPI>(
    name: K,
    input: Parameters<CharacterGraphElectronAPI[K]>[0],
  ) =>
    (await transport.handlers.get(CHARACTER_GRAPH_IPC[name])!(event, input)) as Awaited<
      ReturnType<CharacterGraphElectronAPI[K]>
    >;
  const invokeCard = async <K extends keyof CardRelationsElectronAPI>(
    name: K,
    input: Parameters<CardRelationsElectronAPI[K]>[0],
  ) =>
    (await transport.handlers.get(CARD_RELATIONS_IPC[name])!(event, input)) as Awaited<
      ReturnType<CardRelationsElectronAPI[K]>
    >;
  let sequence = 0;
  const call = () => ({ projectId, requestId: `main-read-${++sequence}` });
  const lease = () =>
    withNativeReadonlySnapshot(root, (tx) => {
      const row = tx.getSync<{
        owner_id: string;
        owner_epoch: number;
        lease_expires_at_ms: number;
      }>('SELECT owner_id,owner_epoch,lease_expires_at_ms FROM closure_pi_owner WHERE singleton=1');
      if (!row) throw new Error('actual native lease unavailable');
      return row;
    });
  return {
    root,
    ids,
    document,
    projectId,
    url,
    frame,
    sender,
    event,
    actualWindow,
    installation,
    install,
    invoke,
    invokeCard,
    call,
    lease,
    setWindow(value: BrowserWindow | null) {
      window = value;
    },
    destroy() {
      destroyed = true;
      window = null;
    },
    async materialize() {
      await reindexAssetCards(root);
    },
  };
}
type RegisteredProject = Awaited<ReturnType<typeof registeredProject>>;
type NativeGraph = Awaited<ReturnType<typeof native.installNativeCharacterGraph>>;
type Context = Awaited<ReturnType<CharacterGraphElectronAPI['resolveCharacterGraphContext']>>;
type Applied = Extract<
  Awaited<ReturnType<CharacterGraphElectronAPI['applyCharacterGraphMutation']>>,
  { status: 'applied' }
>;
const query = (context: Context, focus: string, requestId: string) => ({
  context,
  requestId,
  focusNodeIds: [focus],
  direction: 'both' as const,
  budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
});
function addedEdgeId(request: GraphSemanticCommand) {
  if (request.delta.op !== 'add-edge') throw new Error('expected the actual add-edge request');
  return request.delta.edge.id;
}

// Each case advances one real owner lifetime. Splitting at explicit native
// transitions keeps the per-case deadline while retaining opening -> writes ->
// recovery -> undo -> fence and document-disposal coverage.
describe('registered native Graph owner lease', () => {
  let f: RegisteredProject,
    held: Awaited<ReturnType<typeof native.ensureDialogueHost>>,
    graph: NativeGraph;
  let tick: number, initial: ReturnType<RegisteredProject['lease']>, clock: typeof Date.now;
  let successor: ClosurePiDurableRuntime | undefined;
  let request: GraphSemanticCommand,
    applied: Applied,
    context: Context,
    focus: string,
    undoToken: string;
  let renew: MockInstance<OwnerFence['renew']>;
  beforeAll(async () => {
    tick = Date.now();
    clock = Date.now;
    Date.now = () => tick;
    try {
      f = await registeredProject();
      // The real host captures this clock; watcher/Vitest clocks remain real.
      held = await native.ensureDialogueHost(f.root);
    } finally {
      Date.now = clock;
    }
    renew = vi.spyOn(OwnerFence.prototype, 'renew');
    await held.registerDocumentParser();
    initial = f.lease();
    tick += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
    expect(initial.lease_expires_at_ms).toBeLessThan(tick);
    f.install();
  });
  afterAll(async () => {
    await successor?.close();
    await disposeProject();
  });
  it('renews fresh idle admission and admits the actual character UUID mappings', async () => {
    const first = await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode: 'authored' });
    if (first.status !== 'available') throw new Error(first.reason);
    expect(f.lease()).toEqual({
      ...initial,
      lease_expires_at_ms: tick + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
    });
    graph = await f.installation.mock.results[0].value;
    expect(
      await f.invoke('admitCharacterGraphCharacters', {
        context: first.context,
        operationId: randomUUID(),
        expectedSemanticRevision: first.context.semanticRevision,
        authority: { kind: 'user', actionId: randomUUID() },
        assetCardIds: f.ids,
      }),
    ).toMatchObject({ status: 'applied' });
    context = await f.invoke('resolveCharacterGraphContext', { ...f.call(), mode: 'authored' });
    const choices = await f.invoke('readCharacterGraphCharacters', {
      context,
      requestId: f.call().requestId,
    });
    expect(choices.characters).toHaveLength(2);
    focus = choices.characters[0].nodeId;
    request = {
      context,
      operationId: randomUUID(),
      expectedSemanticRevision: context.semanticRevision,
      authority: { kind: 'user', actionId: randomUUID() },
      delta: {
        op: 'add-edge',
        edge: {
          id: randomUUID(),
          from: focus,
          to: choices.characters[1].nodeId,
          relationType: 'mentor',
          actuality: 'established',
          locked: false,
          sourceRefs: [],
        },
      },
    };
  });
  it('writes a real reversible original and projects its materialized edge', async () => {
    const result = await f.invoke('applyCharacterGraphMutation', request);
    if (result.status !== 'applied' || !result.undoToken)
      throw new Error('actual reversible Graph write unavailable');
    applied = result;
    undoToken = result.undoToken;
    await f.materialize();
    await vi.waitFor(
      async () => {
        const current = await f.invoke('bootstrapCharacterGraph', {
          ...f.call(),
          mode: 'authored',
        });
        if (current.status !== 'available') throw new Error(current.reason);
        await f.invoke('readCharacterGraphCharacters', {
          context: current.context,
          requestId: f.call().requestId,
        });
        expect(
          (
            await f.invoke('queryCharacterGraph', query(current.context, focus, f.call().requestId))
          ).edges.map((edge) => edge.id),
        ).toContain(addedEdgeId(request));
      },
      { timeout: 10_000 },
    );
  });
  it('keeps a held expired bookend nonrenewing while fresh recovery renews and undo removes the edge', async () => {
    const beforeIdle = f.lease(),
      renewals = renew.mock.calls.length;
    tick += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
    await expect(graph.owner.assertCurrent()).rejects.toThrow(
      'native-document-owner-lease-expired',
    );
    expect(renew).toHaveBeenCalledTimes(renewals);
    expect(f.lease()).toEqual(beforeIdle);
    expect((await f.invoke('readCharacterGraphRecovery', f.call())).operations).toEqual([
      { request, outcome: applied },
    ]);
    expect(f.lease()).toEqual({
      ...initial,
      lease_expires_at_ms: tick + DEFAULT_SINGLE_INSTANCE_LEASE_MS,
    });
    expect(
      await f.invoke('undoCharacterGraphMutation', {
        projectId: f.projectId,
        operationId: randomUUID(),
        originalOperationId: request.operationId,
        expectedSemanticRevision: applied.semanticRevision,
        undoToken,
        authority: { kind: 'user', actionId: randomUUID() },
      }),
    ).toMatchObject({ status: 'applied' });
    await f.materialize();
    await vi.waitFor(
      async () => {
        const current = await f.invoke('resolveCharacterGraphContext', {
          ...f.call(),
          mode: 'authored',
        });
        expect(
          (
            await f.invoke('queryCharacterGraph', query(current, focus, f.call().requestId))
          ).edges.map((edge) => edge.id),
        ).not.toContain(addedEdgeId(request));
      },
      { timeout: 10_000 },
    );
    expect((await f.invoke('readCharacterGraphRecovery', f.call())).operations).toContainEqual({
      request,
      outcome: applied,
    });
    expect(f.installation).toHaveBeenCalledTimes(1);
  });
  it('refuses replaced windows, work identity and successor epochs without renewing a stale owner', async () => {
    tick += DEFAULT_SINGLE_INSTANCE_LEASE_MS + 1;
    const beforeRefusals = f.lease(),
      renewals = renew.mock.calls.length;
    f.setWindow(null);
    await expect(graph.refreshOwner()).rejects.toThrow('window-replaced');
    f.setWindow(f.actualWindow);
    expect(renew).toHaveBeenCalledTimes(renewals);
    expect(f.lease()).toEqual(beforeRefusals);
    const document = loadProject(f.root);
    if (!document) throw new Error('actual current author source unavailable');
    saveProject(f.root, { ...document, meta: { ...document.meta, id: randomUUID() } });
    await expect(graph.refreshOwner()).rejects.toThrow(
      /native-document-work-(changed|unavailable)/,
    );
    expect(renew).toHaveBeenCalledTimes(renewals);
    expect(f.lease()).toEqual(beforeRefusals);
    saveProject(f.root, document);
    successor = await openClosurePiDurableRuntime({
      dbPath: path.join(f.root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
      openMode: 'existing-only',
      ownerId: 'graph-registered-successor',
      actor: 'graph-successor',
      projectPath: f.root,
      ownerScope: {
        kind: 'project',
        projectPath: f.root,
        workId: f.document.meta.id,
        registryId: f.projectId,
      },
      models: makeFauxModels().models,
      settings: NO_RETRY_NO_COMPACTION,
      now: () => tick,
    });
    const replaced = f.lease();
    expect(replaced.owner_id).toBe('graph-registered-successor');
    expect(replaced.owner_epoch).toBe(initial.owner_epoch + 1);
    await expect(f.invoke('readCharacterGraphRecovery', f.call())).rejects.toThrow(/fence/i);
    expect(f.lease()).toEqual(replaced);
    await held.close();
    await expect(graph.refreshOwner()).rejects.toThrow();
    expect(f.lease()).toEqual(replaced);
    expect(
      withNativeReadonlySnapshot(f.root, (tx) => tx.allSync('SELECT * FROM closure_pi_attempts')),
    ).toEqual([]);
  });
});

describe('registered Graph IPC document lifetime', () => {
  let f: RegisteredProject,
    graph: NativeGraph,
    context: Context,
    mapped: Awaited<ReturnType<CharacterGraphElectronAPI['readCharacterGraphCharacters']>>;
  let request: GraphSemanticCommand, applied: Applied, undoToken: string;
  let recovery: Awaited<ReturnType<CharacterGraphElectronAPI['readCharacterGraphRecovery']>>;
  beforeAll(async () => {
    f = await registeredProject(true);
    f.install();
    expect(
      [...transport.handlers.keys()].filter((name) => name.startsWith('character-graph:')).sort(),
    ).toEqual(Object.values(CHARACTER_GRAPH_IPC).sort());
    const first = await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode: 'authored' });
    if (first.status !== 'available') throw new Error(first.reason);
    context = first.context;
    expect(first.options.horizons[0].value).toEqual({ kind: 'whole-book-author-plan' });
    expect(first.options.times[0].value).toMatchObject({ kind: 'unknown' });
    graph = await f.installation.mock.results[0].value;
  });
  afterAll(disposeProject);
  it('uses fixed reads and actual native admission, authority and mutation receipts', async () => {
    await expect(
      f.invoke('readCardTemporalState', {
        requestId: f.call().requestId,
        context,
        cardId: 'synthetic-prop',
        budget: { maxWork: 1200, maxAssertions: 128, maxTokens: 16000 },
      }),
    ).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'actual-time-required',
      scope: { t: { kind: 'unknown' } },
    });
    const choices = await f.invoke('readCharacterGraphCharacters', {
      requestId: f.call().requestId,
      context,
    });
    expect(choices.characters).toEqual([]);
    expect(choices.unmappedCharacters.map((card) => card.id).sort()).toEqual(f.ids.slice().sort());
    const admission = {
      context,
      expectedSemanticRevision: context.semanticRevision,
      operationId: randomUUID(),
      authority: { kind: 'user' as const, actionId: randomUUID() },
      assetCardIds: f.ids,
    };
    expect(await f.invoke('admitCharacterGraphCharacters', admission)).toMatchObject({
      status: 'applied',
    });
    expect(
      await f.invoke('reconcileCharacterGraphCharacterAdmission', {
        projectId: f.projectId,
        operationId: admission.operationId,
      }),
    ).toMatchObject({ status: 'applied' });
    context = await f.invoke('resolveCharacterGraphContext', { ...f.call(), mode: 'authored' });
    mapped = await f.invoke('readCharacterGraphCharacters', {
      requestId: f.call().requestId,
      context,
    });
    expect(mapped.characters).toHaveLength(2);
    request = {
      context,
      operationId: randomUUID(),
      expectedSemanticRevision: context.semanticRevision,
      authority: { kind: 'user', actionId: randomUUID() },
      delta: {
        op: 'add-edge',
        edge: {
          id: randomUUID(),
          from: mapped.characters[0].nodeId,
          to: mapped.characters[1].nodeId,
          relationType: 'mentor',
          actuality: 'planned',
          locked: false,
          sourceRefs: [],
        },
      },
    };
    expect(await f.invoke('inspectCharacterGraphMutation', request)).toMatchObject({
      authorized: true,
      targetDomain: 'authored',
    });
    const result = await f.invoke('applyCharacterGraphMutation', request);
    if (result.status !== 'applied' || !result.undoToken)
      throw new Error('missing actual native write/undo receipt');
    applied = result;
    undoToken = result.undoToken;
    expect(
      await f.invoke('reconcileCharacterGraphMutation', {
        projectId: f.projectId,
        operationId: request.operationId,
      }),
    ).toEqual(applied);
  });
  it('projects indexed writes, navigates exact characters and records independent layout and undo', async () => {
    await f.materialize();
    await vi.waitFor(
      async () => {
        context = await f.invoke('resolveCharacterGraphContext', { ...f.call(), mode: 'authored' });
        expect(
          (
            await f.invoke(
              'queryCharacterGraph',
              query(context, mapped.characters[0].nodeId, f.call().requestId),
            )
          ).edges.map((edge) => edge.id),
        ).toContain(addedEdgeId(request));
      },
      { timeout: 10_000 },
    );
    expect(
      await f.invoke('openCharacterGraphCharacter', {
        requestId: f.call().requestId,
        context,
        assetCardId: f.ids[0],
      }),
    ).toEqual({
      status: 'ready',
      target: { kind: 'character', projectId: f.projectId, assetCardId: f.ids[0] },
    });
    expect(
      await f.invoke('openCharacterGraphEvidence', {
        requestId: f.call().requestId,
        context,
        evidence: {
          id: 'unissued',
          sourceRef: '{}',
          sourceRevision: 'unissued',
          qualificationKey: 'unissued',
          role: 'support',
          status: 'current',
          navigationRef: 'unissued',
        },
      }),
    ).toEqual({ status: 'unavailable' });
    const layout = {
      projectId: f.projectId,
      operationId: randomUUID(),
      expectedLayoutRevision: 0,
      delta: { positions: { [mapped.characters[0].nodeId]: { x: 12, y: 34 } } },
    };
    expect(await f.invoke('saveCharacterGraphLayout', layout)).toMatchObject({
      status: 'saved',
      layoutRevision: 1,
    });
    expect(
      await f.invoke('reconcileCharacterGraphLayout', {
        projectId: f.projectId,
        operationId: layout.operationId,
      }),
    ).toMatchObject({ status: 'saved' });
    expect(await f.invoke('readCharacterGraphLayout', f.call())).toMatchObject({
      revision: 1,
      positions: layout.delta.positions,
    });
    expect(
      await f.invoke('undoCharacterGraphMutation', {
        projectId: f.projectId,
        operationId: randomUUID(),
        originalOperationId: request.operationId,
        expectedSemanticRevision: applied.semanticRevision,
        authority: { kind: 'user', actionId: randomUUID() },
        undoToken,
      }),
    ).toMatchObject({ status: 'applied' });
    recovery = await f.invoke('readCharacterGraphRecovery', f.call());
    expect(recovery.operations).toContainEqual({ request, outcome: applied });
    expect(recovery.layouts).toHaveLength(1);
  });
  it('uses the same native author source for generic card relations without mixing Graph recovery', async () => {
    const cards = await f.invokeCard('readCardRelations', f.call());
    if (cards.status !== 'ready') throw new Error(cards.reason);
    expect(cards.cards.find((card) => card.id === 'synthetic-prop')!.type).toBe('prop');
    const operationId = randomUUID();
    expect(
      await f.invokeCard('applyCardRelation', {
        surface: 'card-relations',
        context: cards.context,
        operationId,
        expectedSemanticRevision: cards.context.semanticRevision,
        authority: { kind: 'user', actionId: randomUUID() },
        delta: {
          op: 'add-relation',
          edgeId: 'synthetic-card-relation',
          fromCardId: f.ids[0],
          toCardId: 'synthetic-prop',
          relation: {
            relationType: 'custom',
            originalRelationType: '原始关系',
            actuality: 'unknown',
            direction: 'unknown',
            assertionKind: 'subjective',
          },
        },
      }),
    ).toMatchObject({ status: 'applied' });
    expect(
      await f.invokeCard('reconcileCardRelation', { projectId: f.projectId, operationId }),
    ).toMatchObject({ status: 'applied' });
    const read = await f.invokeCard('readCardRelations', f.call());
    if (read.status !== 'ready') throw new Error(read.reason);
    const prop = read.graph.nodes.find((node) => node.assetCardId === 'synthetic-prop')!;
    expect(prop.id).not.toBe('synthetic-prop');
    expect(read.graph.edges.find((edge) => edge.id === 'synthetic-card-relation')).toMatchObject({
      to: prop.id,
      originalRelationType: '原始关系',
      actuality: 'unknown',
    });
    expect((await f.invoke('readCharacterGraphRecovery', f.call())).operations).toEqual(
      recovery.operations,
    );
  });
  it('cancels only the trusted read and disposes/reopens the real document owner', async () => {
    for (const mode of ['history', 'belief'] as const)
      expect(await f.invoke('bootstrapCharacterGraph', { ...f.call(), mode })).toMatchObject({
        status: 'unavailable',
        reason: 'historical-selection-required',
      });
    expect(f.installation).toHaveBeenCalledTimes(1);
    expect(graph.owner.signal?.aborted).toBe(false);
    let querySignal: AbortSignal | undefined, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    vi.spyOn(graph.producer, 'query').mockImplementationOnce(async (_request, { signal }) => {
      querySignal = signal;
      entered();
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    });
    const pending = f.invoke('queryCharacterGraph', {
      ...query(context, mapped.characters[0].nodeId, 'cancel-this-read'),
    });
    const aborted = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await started;
    const foreignFrame = {
      ...f.event,
      senderFrame: { url: f.url },
    } as unknown as IpcMainInvokeEvent;
    await expect(
      transport.handlers.get('character-graph:cancel-read')!(foreignFrame, {
        projectId: f.projectId,
        requestId: 'cancel-this-read',
      }),
    ).rejects.toThrow('native IPC: untrusted-frame');
    await f.invoke('cancelCharacterGraphRead', {
      projectId: f.projectId,
      requestId: 'another-read',
    });
    expect(querySignal?.aborted).toBe(false);
    await f.invoke('cancelCharacterGraphRead', {
      projectId: f.projectId,
      requestId: 'cancel-this-read',
    });
    await aborted;
    expect(graph.owner.signal?.aborted).toBe(false);
    expect(f.installation).toHaveBeenCalledTimes(1);
    expect(
      withNativeReadonlySnapshot(f.root, (tx) => tx.allSync('SELECT * FROM closure_pi_attempts')),
    ).toEqual([]);
    f.sender.emit('did-start-navigation', {}, `${f.url}#graph`, true, true);
    expect(graph.owner.signal?.aborted).toBe(false);
    f.sender.emit('did-start-navigation', {}, f.url, false, true);
    expect(graph.owner.signal?.aborted).toBe(true);
    expect(f.sender.listenerCount('did-start-navigation')).toBe(0);
    await native.closeDialogueHostsForProject(f.root);
    expect(await f.invoke('readCharacterGraphRecovery', f.call())).toEqual(recovery);
    expect(f.installation).toHaveBeenCalledTimes(2);
    const reopened = await f.installation.mock.results[1].value;
    expect(
      withNativeReadonlySnapshot(f.root, (tx) => tx.allSync('SELECT * FROM closure_pi_attempts')),
    ).toEqual([]);
    await native.closeDialogueHostsForProject(f.root);
    expect(reopened.owner.signal?.aborted).toBe(true);
    expect(f.sender.listenerCount('did-start-navigation')).toBe(0);
    app.emit('before-quit');
    expect(reopened.owner.signal?.aborted).toBe(true);
    expect(f.sender.listenerCount('did-start-navigation')).toBe(0);
    f.destroy();
  });
});
