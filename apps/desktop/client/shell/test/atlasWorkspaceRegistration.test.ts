import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  assetCardSchema,
  projectDocumentSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { makeAtlasCommand, type AtlasDelta } from '@closure/shared-contracts/atlas';
import type { AtlasWorkspaceApi } from '@closure/shared-contracts';

// Electron's external document/IPC/dialog shell and image decoder are controlled. Project watch,
// registered work, native originals/decisions/receipts, Atlas service and FS are real.
const transport = vi.hoisted(() => ({
  home: process.env.APPDATA ?? '',
  savePath: '',
  openPath: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, input?: unknown) => unknown>(),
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
      handle: (name: string, handler: (event: IpcMainInvokeEvent, input?: unknown) => unknown) => {
        if (transport.handlers.has(name)) throw new Error(`duplicate-handler:${name}`);
        transport.handlers.set(name, handler);
      },
      removeHandler: (name: string) => {
        transport.handlers.delete(name);
      },
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {
      showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: transport.savePath })),
      showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: [transport.openPath] })),
    },
    nativeImage: {
      createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) }),
    },
    shell: {},
  };
});

import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import {
  closeDialogueHostsForProject,
  ensureDialogueHost,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { registerAtlasWorkspaceIpc } from '../main/atlas/registration';
import { registerFieldSyncIpc } from '../main/ipc/fieldSyncIpc';
import { decodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';
import * as contextHostModule from '../main/atlas/contextHost';
import { rmBestEffort } from './rmBestEffort';

let off: (() => void) | undefined;
let home: string | undefined;
const openedProjects = new Set<string>();
const releaseGates: (() => void)[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  releaseGates.push(resolve);
  return { promise, resolve };
}
afterEach(async () => {
  for (const release of releaseGates.splice(0)) release();
  vi.restoreAllMocks();
  off?.();
  const unwatchFrame = {};
  await transport.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  transport.handlers.clear();
  for (const dir of openedProjects) await closeDialogueHostsForProject(dir);
  openedProjects.clear();
  closeDb();
  if (home) rmBestEffort(home);
});

it('atlas Main author session preserves real receipts across focus, close and reopen without issuing a model attempt', async () => {
  home = transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-rpc-'));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(home, 'work-'));
  allowPath(root);
  openedProjects.add(root);
  const registered = ensureProject({
    name: 'Atlas normal author',
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  const cardIds = [randomUUID(), randomUUID()];
  const base = createEmptyProjectDocument('Atlas normal author');
  const document = projectDocumentSchema.parse({
    ...base,
    meta: { ...base.meta, project_id: registered.projectId },
    asset_cards: cardIds.map((id) => ({
      id,
      name: 'Same human label',
      type: 'location',
      status: 'active',
    })),
  });
  saveProject(root, document);
  // Existing managed image fixture; this is not native image import/adoption evidence.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    'base64',
  );
  const digest = createHash('sha256').update(png).digest('hex');
  mkdirSync(path.join(root, 'maps', 'assets'), { recursive: true });
  writeFileSync(path.join(root, 'maps', 'assets', 'fixture.png'), png);
  const url = 'file:///private-atlas-renderer/index.html',
    frame = { url };
  const sender = Object.assign(new EventEmitter(), {
    id: 14104,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const host = await ensureDialogueHost(root),
    install = host.installAtlas.bind(host);
  const installStarted = deferred(),
    releaseInstall = deferred();
  let installed: Awaited<ReturnType<typeof host.installAtlas>> | undefined;
  const installSpy = vi.spyOn(host, 'installAtlas').mockImplementation(async (input) => {
    installStarted.resolve();
    await releaseInstall.promise;
    installed = await install(input);
    return installed;
  });
  let actualContextHost: ReturnType<typeof contextHostModule.createAtlasContextHost> | undefined;
  const createContextHost = contextHostModule.createAtlasContextHost;
  const contextSpy = vi
    .spyOn(contextHostModule, 'createAtlasContextHost')
    .mockImplementation((input) => {
      actualContextHost = createContextHost(input);
      return actualContextHost;
    });
  off = registerAtlasWorkspaceIpc({ getMainWindow: () => window, rendererDocumentUrl: url });
  const channels = {
    open: 'atlas:open',
    read: 'atlas:read',
    execute: 'atlas:execute',
    reconcile: 'atlas:reconcile',
    locationCardSource: 'atlas:location-card-source',
    locationCardAuthor: 'atlas:location-card-author',
    locationCardReadback: 'atlas:location-card-readback',
    locationLifecycle: 'atlas:location-lifecycle',
    reconcileLocationLifecycle: 'atlas:location-lifecycle-reconcile',
    locationReferences: 'atlas:location-references',
    generate: 'atlas:generate',
    adoptGeneration: 'atlas:adopt-generation',
    storyEvents: 'atlas:story-events',
    executeStory: 'atlas:execute-story',
    executeStoryRedo: 'atlas:execute-story-redo',
    adoptArchive: 'atlas:adopt-archive',
    archiveMapping: 'atlas:archive-mapping',
    adoptManagedImage: 'atlas:adopt-managed-image',
    query: 'atlas:query',
    sceneReadback: 'atlas:scene-readback',
    bindingTargets: 'atlas:binding-targets',
    resolveEntry: 'atlas:resolve-entry',
    sourceNavigation: 'atlas:source-navigation',
    contextOptions: 'atlas:context-options',
    selectContext: 'atlas:select-context',
    readQualified: 'atlas:read-qualified',
    queryQualified: 'atlas:query-qualified',
    sceneQualified: 'atlas:scene-qualified',
    saveArchive: 'atlas:save-archive',
    savePng: 'atlas:save-png',
    openArchive: 'atlas:open-archive',
    chooseBaseImage: 'atlas:choose-base-image',
    readPreviewImage: 'atlas:read-preview-image',
    readManagedImage: 'atlas:read-managed-image',
    discardPreview: 'atlas:discard-preview',
    cancel: 'atlas:cancel',
    close: 'atlas:close',
  } as const satisfies Record<keyof AtlasWorkspaceApi, string>;
  expect([...transport.handlers.keys()].filter((name) => name.startsWith('atlas:')).sort()).toEqual(
    Object.values(channels).sort(),
  );
  const invoke = async <K extends keyof AtlasWorkspaceApi>(
    method: K,
    input: Parameters<AtlasWorkspaceApi[K]>[0],
  ) =>
    (await transport.handlers.get(channels[method])!(event, input)) as Awaited<
      ReturnType<AtlasWorkspaceApi[K]>
    >;
  const call = () => ({ projectPath: root, requestId: randomUUID() });
  const cancelledOpen = call();
  const olderOpen = invoke('open', cancelledOpen);
  const cancelledOpening = expect(olderOpen).rejects.toThrow();
  await installStarted.promise;
  const nextOpen = invoke('open', call());
  await invoke('cancel', { ...call(), targetRequestId: cancelledOpen.requestId });
  releaseInstall.resolve();
  await cancelledOpening;
  const first = await nextOpen;
  installSpy.mockRestore();
  contextSpy.mockRestore();
  expect(first.session.projectId).toBe(registered.projectId);
  expect(first.workspace.revision).toBe(0);
  const scoped = () => ({ ...call(), sessionId: first.session.sessionId });
  const targets = await invoke('bindingTargets', scoped());
  expect(targets.completeness).toBe('complete');
  expect(targets.items.map((item) => item.id).sort()).toEqual(cardIds.slice().sort());
  expect(new Set(targets.items.map((item) => item.ref.id)).size).toBe(2);
  const target = targets.items.find((item) => item.id === cardIds[0]);
  const otherTarget = targets.items.find((item) => item.id === cardIds[1]);
  if (!target || !otherTarget) throw new Error('Actual location target unavailable');
  const unmapped = await invoke('resolveEntry', {
    ...scoped(),
    target: { kind: 'location-card', assetCardId: target.id },
  });
  expect(unmapped).toMatchObject({ status: 'unmapped', matches: [] });
  const deltas: AtlasDelta[] = [
    {
      op: 'put',
      collection: 'domains',
      id: 'domain',
      value: {
        domainId: 'domain',
        version: 0,
        title: 'Map domain',
        geometryKind: 'plane',
        dimension: 2,
        capabilities: {
          read: true,
          write: true,
          compute: ['route'],
          generate: [],
          render: ['canvas2d'],
        },
        ruleRefs: [],
      },
    },
    {
      op: 'put',
      collection: 'frames',
      id: 'frame',
      value: {
        frameId: 'frame',
        version: 0,
        domainId: 'domain',
        spaceKind: 'schematic',
        unit: null,
        precision: '1',
      },
    },
    {
      op: 'put',
      collection: 'maps',
      id: 'map',
      value: {
        mapId: 'map',
        version: 0,
        domainId: 'domain',
        frameId: 'frame',
        title: 'Map',
        viewKind: 'region',
        submapLinks: [],
        baseImageRef: 'fixture-image',
      },
    },
    {
      op: 'put',
      collection: 'assets',
      id: 'fixture-image',
      value: {
        assetId: 'fixture-image',
        version: 0,
        relativePath: 'assets/fixture.png',
        mediaType: 'image/png',
        contentDigest: digest,
        byteSize: png.length,
        origin: 'controlled-preexisting-image-fixture',
      },
    },
    {
      op: 'put',
      collection: 'layers',
      id: 'layer',
      value: {
        layerId: 'layer',
        version: 0,
        mapId: 'map',
        title: 'Places',
        order: 0,
        visible: true,
        locked: false,
      },
    },
    {
      op: 'put',
      collection: 'objects',
      id: 'place',
      value: {
        objectId: 'place',
        version: 0,
        kind: 'landmark',
        domainId: 'domain',
        frameId: 'frame',
        title: 'An author-local display label',
        locationId: target.id,
        geometry: { type: 'point', point: { x: 2, y: 3 } },
        sourceRefs: [],
        adoption: 'adopted',
        authored: true,
      },
    },
    {
      op: 'put',
      collection: 'features',
      id: 'feature',
      value: {
        featureId: 'feature',
        version: 0,
        mapId: 'map',
        layerId: 'layer',
        objectId: 'place',
        presentation: {},
      },
    },
    {
      op: 'put',
      collection: 'bindings',
      id: 'binding',
      value: {
        bindingId: 'binding',
        version: 0,
        objectId: 'place',
        targetKind: 'location',
        target: target.ref,
        relationKind: 'describes',
      },
    },
    {
      op: 'put',
      collection: 'objects',
      id: 'other-place',
      value: {
        objectId: 'other-place',
        version: 0,
        kind: 'landmark',
        domainId: 'domain',
        frameId: 'frame',
        title: 'Another author-local label',
        locationId: otherTarget.id,
        geometry: { type: 'point', point: { x: 5, y: 6 } },
        sourceRefs: [],
        adoption: 'adopted',
        authored: true,
      },
    },
    {
      op: 'put',
      collection: 'features',
      id: 'other-feature',
      value: {
        featureId: 'other-feature',
        version: 0,
        mapId: 'map',
        layerId: 'layer',
        objectId: 'other-place',
        presentation: {},
      },
    },
    {
      op: 'put',
      collection: 'bindings',
      id: 'other-binding',
      value: {
        bindingId: 'other-binding',
        version: 0,
        objectId: 'other-place',
        targetKind: 'location',
        target: otherTarget.ref,
        relationKind: 'describes',
      },
    },
  ];
  const command = makeAtlasCommand(
    first.workspace,
    {
      operationId: randomUUID(),
      projectId: first.session.projectId,
      actor: { id: first.session.actorId, kind: 'author' },
    },
    deltas,
  );
  if (!installed) throw new Error('Actual Atlas installation unavailable');
  const execute = installed.execute.bind(installed);
  const committed = deferred(),
    releaseReceipt = deferred();
  const executeSpy = vi.spyOn(installed, 'execute').mockImplementation(async (input, options) => {
    const actual = await execute(input, options);
    committed.resolve();
    await releaseReceipt.promise;
    return actual;
  });
  const executedCall = scoped();
  const pendingExecution = invoke('execute', {
    ...executedCall,
    request: { kind: 'edit', command },
  });
  await committed.promise;
  await invoke('cancel', { ...call(), targetRequestId: executedCall.requestId });
  releaseReceipt.resolve();
  const applied = await pendingExecution;
  executeSpy.mockRestore();
  expect(applied.status).toBe('settled');
  if (applied.status !== 'settled') throw new Error('Native Atlas outcome unresolved');
  expect(applied.delivery.receipt.status).toBe('applied');
  expect(applied.delivery.warnings).toEqual([]);
  const persistedBytes = readFileSync(path.join(root, 'maps', 'atlas.json'), 'utf8');
  const read = await invoke('read', scoped());
  expect(read.session).toEqual(first.session);
  expect(read.workspace.receipts[command.operationId].receipt).toEqual(applied.delivery.receipt);
  const managed = await invoke('readManagedImage', {
    ...scoped(),
    mapId: 'map',
    revision: read.workspace.revision,
    assetId: 'fixture-image',
  });
  expect(managed).toMatchObject({
    mapId: 'map',
    revision: read.workspace.revision,
    assetId: 'fixture-image',
    mediaType: 'image/png',
    contentDigest: digest,
    width: 1,
    height: 1,
  });
  expect(Buffer.from(managed.bytes)).toEqual(png);
  await expect(
    invoke('readManagedImage', {
      ...scoped(),
      mapId: 'map',
      revision: 0,
      assetId: 'fixture-image',
    }),
  ).rejects.toThrow('managed-image-snapshot-mismatch');
  await expect(
    invoke('readManagedImage', {
      ...scoped(),
      mapId: 'map',
      revision: read.workspace.revision,
      assetId: 'another-image',
    }),
  ).rejects.toThrow('managed-image-snapshot-mismatch');
  const located = await invoke('resolveEntry', {
    ...scoped(),
    target: { kind: 'location-card', assetCardId: target.id },
  });
  expect(located).toMatchObject({
    status: 'ready',
    matches: [{ mapId: 'map', objectId: 'place', featureId: 'feature' }],
  });
  expect(located).not.toHaveProperty('projectPath');
  expect(located).not.toHaveProperty('sessionId');
  const scene = await invoke('sceneReadback', {
    ...scoped(),
    scope: { projectId: first.session.projectId, mapId: 'map' },
  });
  expect(scene.items.map((item) => item.objectId)).toContain('place');
  expect(scene.items.find((item) => item.objectId === 'place')?.title).toBe('Same human label');
  const unselected = await invoke('contextOptions', scoped());
  expect(unselected.times).toEqual([]);
  expect(unselected.viewpoints).toEqual([]);
  const horizon = unselected.horizons.find((item) => item.kind === 'whole-book-author-plan');
  if (!horizon) throw new Error('Actual author horizon unavailable');
  const choices = await invoke('contextOptions', { ...scoped(), horizonId: horizon.id });
  const time = choices.times.find((item) => item.kind === 'unknown');
  const viewpoint = choices.viewpoints.find((item) => item.kind === 'author');
  if (!time || !viewpoint) throw new Error('Actual author members unavailable');
  if (!actualContextHost) throw new Error('Actual context host unavailable');
  const select = actualContextHost.select.bind(actualContextHost);
  const olderSelectionReady = deferred(),
    releaseOlderSelection = deferred();
  let holdOlderSelection = true;
  const selectSpy = vi
    .spyOn(actualContextHost, 'select')
    .mockImplementation(async (input, options) => {
      const hold = holdOlderSelection;
      holdOlderSelection = false;
      const actual = await select(input, options);
      if (hold) {
        olderSelectionReady.resolve();
        await releaseOlderSelection.promise;
      }
      return actual;
    });
  const selection = {
    optionsRevision: choices.optionsRevision,
    horizonId: horizon.id,
    timeId: time.id,
    viewpointId: viewpoint.id,
    includePlans: false,
    includeCandidates: false,
    view: { mapId: 'map' },
  };
  const olderSelection = invoke('selectContext', { ...scoped(), selection });
  const replacedSelection = expect(olderSelection).rejects.toThrow('selection-replaced');
  await olderSelectionReady.promise;
  const selected = await invoke('selectContext', { ...scoped(), selection });
  releaseOlderSelection.resolve();
  await replacedSelection;
  selectSpy.mockRestore();
  const firstPage = await invoke('readQualified', {
    ...scoped(),
    selectionId: selected.selectionId,
    collection: 'objects',
    limit: 1,
  });
  expect(firstPage.page.items).toHaveLength(1);
  expect(firstPage.page.nextCursor).toBeTruthy();
  const secondPage = await invoke('readQualified', {
    ...scoped(),
    selectionId: selected.selectionId,
    collection: 'objects',
    limit: 1,
    cursor: firstPage.page.nextCursor,
  });
  expect(secondPage.selected).toEqual(firstPage.selected);
  expect(secondPage.page.items).toHaveLength(1);
  expect(secondPage.page.items[0]).not.toEqual(firstPage.page.items[0]);
  const qualifiedScene = await invoke('sceneQualified', {
    ...scoped(),
    selectionId: selected.selectionId,
  });
  expect(qualifiedScene.selected).toEqual(firstPage.selected);
  expect(qualifiedScene.scene.items.map((item) => item.objectId).sort()).toEqual([
    'other-place',
    'place',
  ]);
  expect(qualifiedScene.beliefFields).toEqual([]);
  transport.savePath = path.join(home, 'normal-author-export.zip');
  const exported = await invoke('saveArchive', scoped());
  expect(exported.status).toBe('saved');
  const reopenedArchive = await decodeAtlasZip(
    readFileSync(transport.savePath),
    first.session.projectId,
  );
  expect(reopenedArchive.status).toBe('ok');
  if (reopenedArchive.status !== 'ok') throw new Error('Actual Main archive export did not reopen');
  expect(reopenedArchive.workspace).toEqual(read.workspace);
  transport.openPath = transport.savePath;
  const archivePreview = await invoke('openArchive', scoped());
  expect(archivePreview).toMatchObject({
    status: 'ready',
    kind: 'archive',
    projectId: first.session.projectId,
    revision: 1,
    mapCount: 1,
    assetCount: 1,
  });
  if (archivePreview.status !== 'ready') throw new Error('Actual archive preview unavailable');
  await invoke('discardPreview', { ...scoped(), previewId: archivePreview.previewId });
  await expect(
    invoke('discardPreview', { ...scoped(), previewId: archivePreview.previewId }),
  ).rejects.toThrow('file-preview-unavailable');
  transport.openPath = path.join(home, 'chosen-image.png');
  writeFileSync(transport.openPath, png);
  const imagePreview = await invoke('chooseBaseImage', scoped());
  expect(imagePreview).toMatchObject({
    status: 'ready',
    kind: 'base-image',
    mediaType: 'image/png',
    width: 1,
    height: 1,
    byteSize: png.length,
  });
  if (imagePreview.status !== 'ready') throw new Error('Actual image preview unavailable');
  const image = await invoke('readPreviewImage', {
    ...scoped(),
    previewId: imagePreview.previewId,
  });
  expect(image.mediaType).toBe('image/png');
  expect(Buffer.from(image.bytes)).toEqual(png);
  transport.savePath = path.join(home, 'normal-author-map.png');
  const pngExport = await invoke('savePng', {
    ...scoped(),
    image: { mapId: 'map', revision: read.workspace.revision, bytes: png },
  });
  expect(pngExport).toEqual({
    status: 'saved',
    revision: read.workspace.revision,
    byteSize: png.length,
  });
  expect(readFileSync(transport.savePath)).toEqual(png);
  if (!installed) throw new Error('Actual Atlas installation unavailable');
  const nativeRead = installed.read.bind(installed);
  const written = deferred(),
    releaseFinalRead = deferred();
  transport.savePath = path.join(home, 'cancelled-after-write.png');
  const completedPath = transport.savePath;
  let heldFinalRead = false;
  const readSpy = vi.spyOn(installed, 'read').mockImplementation(async () => {
    const actual = await nativeRead();
    if (!heldFinalRead && existsSync(completedPath)) {
      heldFinalRead = true;
      written.resolve();
      await releaseFinalRead.promise;
    }
    return actual;
  });
  const cancelledSave = scoped();
  const lateSave = invoke('savePng', {
    ...cancelledSave,
    image: { mapId: 'map', revision: read.workspace.revision, bytes: png },
  });
  await written.promise;
  await invoke('cancel', { ...call(), targetRequestId: cancelledSave.requestId });
  releaseFinalRead.resolve();
  expect(await lateSave).toMatchObject({ status: 'rejected', writeCompleted: true });
  expect(readFileSync(completedPath)).toEqual(png);
  readSpy.mockRestore();
  await expect(
    invoke('savePng', {
      ...scoped(),
      image: { mapId: 'map', revision: read.workspace.revision, bytes: new Uint8Array() },
    }),
  ).rejects.toThrow();
  expect(await invoke('reconcile', { ...scoped(), operationId: command.operationId })).toEqual(
    applied,
  );
  expect(await invoke('execute', { ...scoped(), request: { kind: 'edit', command } })).toEqual(
    applied,
  );
  expect(readFileSync(path.join(root, 'maps', 'atlas.json'), 'utf8')).toBe(persistedBytes);
  await invoke('cancel', { ...call(), targetRequestId: 'no-such-active-request' });
  await invoke('close', scoped());
  await expect(invoke('read', scoped())).rejects.toThrow('session-unavailable');
  await expect(
    invoke('readPreviewImage', { ...scoped(), previewId: imagePreview.previewId }),
  ).rejects.toThrow('session-unavailable');
  const reopened = await invoke('open', call());
  expect(reopened.session.sessionId).not.toBe(first.session.sessionId);
  expect(reopened.session.actorId).toBe(first.session.actorId);
  expect(reopened.workspace).toEqual(read.workspace);
  await expect(
    invoke('readPreviewImage', {
      ...call(),
      sessionId: reopened.session.sessionId,
      previewId: imagePreview.previewId,
    }),
  ).rejects.toThrow('image-preview-unavailable');
  const undo = await invoke('execute', {
    ...call(),
    sessionId: reopened.session.sessionId,
    request: {
      kind: 'undo',
      targetOperationId: command.operationId,
      identity: {
        operationId: randomUUID(),
        projectId: reopened.session.projectId,
        actor: { id: reopened.session.actorId, kind: 'author' },
        baseRevision: reopened.workspace.revision,
      },
    },
  });
  expect(undo.status).toBe('settled');
  if (undo.status !== 'settled') throw new Error('Native undo unresolved');
  expect(undo.delivery.receipt.status).toBe('applied');
  expect(
    (await invoke('read', { ...call(), sessionId: reopened.session.sessionId })).workspace.objects,
  ).toEqual({});
  const subframe = { sender, senderFrame: { url } } as unknown as IpcMainInvokeEvent;
  await expect(transport.handlers.get('atlas:open')!(subframe, call())).rejects.toThrow(
    'untrusted-renderer',
  );
  await expect(
    transport.handlers.get('atlas:query')!(subframe, {
      ...call(),
      sessionId: reopened.session.sessionId,
      kind: 'route',
      scope: null,
      input: null,
    }),
  ).rejects.toThrow('untrusted-renderer');
  expect(
    withNativeReadonlySnapshot(root, (tx) => tx.allSync('SELECT * FROM closure_pi_attempts')),
  ).toEqual([]);
}, 90_000);

it('LOCATION-MAIN-NORMAL-01 real feature lease full replace create copy delete restore merge and raw writer fences', async () => {
  home = transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-location-rpc-'));
  mkdirSync(path.join(home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(home, 'work-'));
  allowPath(root);
  openedProjects.add(root);
  const registered = ensureProject({
    name: 'Location normal author',
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  const base = createEmptyProjectDocument('Location normal author');
  saveProject(
    root,
    projectDocumentSchema.parse({
      ...base,
      meta: { ...base.meta, project_id: registered.projectId },
    }),
  );
  const url = 'file:///private-atlas-renderer/index.html',
    frame = { url };
  const sender = Object.assign(new EventEmitter(), {
    id: 14119,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const host = await ensureDialogueHost(root);
  const install = vi.spyOn(host, 'installAtlas');
  off = registerAtlasWorkspaceIpc({ getMainWindow: () => window, rendererDocumentUrl: url });
  registerFieldSyncIpc(() => window, url);
  const request = () => ({ projectPath: root, requestId: randomUUID() });
  const source = () =>
    transport.handlers.get('atlas:location-card-source')!(event, request()) as ReturnType<
      AtlasWorkspaceApi['locationCardSource']
    >;
  type Intent<T> = T extends unknown
    ? Omit<T, 'operationId' | 'baseRevision' | 'sourceRevision'>
    : never;
  const author = async (
    intent: Intent<Parameters<AtlasWorkspaceApi['locationCardAuthor']>[0]['intent']>,
  ) => {
    const read = await source();
    return (await transport.handlers.get('atlas:location-card-author')!(event, {
      ...request(),
      sessionId: read.session.sessionId,
      intent: {
        ...intent,
        operationId: randomUUID(),
        baseRevision: read.workspace.revision,
        sourceRevision: read.sourceRevision,
      },
    })) as Awaited<ReturnType<AtlasWorkspaceApi['locationCardAuthor']>>;
  };
  const readback = async (operationId: string) => {
    const read = await source();
    return (await transport.handlers.get('atlas:location-card-readback')!(event, {
      ...request(),
      sessionId: read.session.sessionId,
      operationId,
    })) as Awaited<ReturnType<AtlasWorkspaceApi['locationCardReadback']>>;
  };
  const lifecycle = async (operation: Record<string, unknown>) => {
    const read = await source();
    return (await transport.handlers.get('atlas:location-lifecycle')!(event, {
      ...request(),
      sessionId: read.session.sessionId,
      operation: {
        ...operation,
        operationId: randomUUID(),
        baseRevision: read.workspace.revision,
        expectedSourceRevision: read.sourceRevision,
      },
    })) as Awaited<ReturnType<AtlasWorkspaceApi['locationLifecycle']>>;
  };
  const created = await author({
    kind: 'create-card',
    card: assetCardSchema.parse({
      id: 'harbor',
      type: 'location',
      name: 'Harbor',
      status: 'active',
      details: { body: 'clear me' },
      tier: 'core',
    }),
  });
  expect(created).toMatchObject({
    status: 'settled',
    map: null,
    card: { receiptId: expect.any(String) },
  });
  expect(await readback(created.operationId)).toMatchObject({
    status: 'read',
    cardReceiptId: created.card!.receiptId,
  });
  const replaced = await author({
    kind: 'replace-card',
    locationId: 'harbor',
    card: assetCardSchema.parse({
      id: 'harbor',
      type: 'location',
      name: 'Renamed',
      status: 'active',
    }),
  });
  const replacedRead = await readback(replaced.operationId);
  expect(replacedRead).toMatchObject({
    status: 'read',
    document: { asset_cards: [{ id: 'harbor', name: 'Renamed' }] },
  });
  if (replacedRead.status !== 'read') throw new Error('Expected actual card readback');
  expect((replacedRead.document.asset_cards as object[])[0]).not.toHaveProperty('details');
  expect((replacedRead.document.asset_cards as object[])[0]).not.toHaveProperty('tier');
  const copied = await author({
    kind: 'copy-card',
    sourceLocationId: 'harbor',
    newLocationId: 'copy',
  });
  expect(copied).toMatchObject({ status: 'settled', map: null });
  expect(existsSync(path.join(root, 'maps', 'atlas.json'))).toBe(false);
  const sync = transport.handlers.get('field:sync') as unknown as (
    event: IpcMainInvokeEvent,
    path: string,
    field: string,
    value: unknown,
  ) => Promise<unknown>;
  const cards = (await source()).document.asset_cards as object[];
  const nonlocation = assetCardSchema.parse({
    id: 'character',
    type: 'character',
    name: 'Character',
    status: 'draft',
  });
  expect(await sync(event, root, 'asset_cards', [...cards, nonlocation])).toMatchObject({
    status: 'written',
  });
  await expect(sync(event, root, 'asset_cards', [nonlocation])).rejects.toThrow(
    'location-native-author-required',
  );
  const patch = transport.handlers.get('field:apply-agent-patch') as unknown as (
    event: IpcMainInvokeEvent,
    path: string,
    input: unknown,
  ) => Promise<unknown>;
  await expect(
    patch(event, root, {
      runId: 'normal',
      createdAt: new Date().toISOString(),
      patches: [
        {
          field: 'asset_cards',
          action: 'set',
          data: [],
          fieldVersion: projectDocumentSchema.parse((await source()).document).field_metadata
            ?.asset_cards?.version,
          generatedBy: 'author-selected',
        },
      ],
    }),
  ).rejects.toThrow('location-native-author-required');
  const deleted = await lifecycle({ kind: 'delete', locationId: 'copy' });
  expect(deleted.status).toBe('settled');
  expect(await readback(deleted.operationId)).toMatchObject({ status: 'read' });
  const restored = await lifecycle({
    kind: 'restore',
    deleteOperationId: deleted.operationId,
    deleteReceiptId: deleted.card!.receiptId,
  });
  expect(restored.status).toBe('settled');
  const merged = await lifecycle({ kind: 'merge', oldId: 'copy', survivorId: 'harbor' });
  expect(merged.status).toBe('settled');
  expect((await source()).document.asset_cards).toMatchObject([
    { id: 'harbor' },
    { id: 'character' },
  ]);
  expect(install).toHaveBeenCalledTimes(1);
}, 90_000);
