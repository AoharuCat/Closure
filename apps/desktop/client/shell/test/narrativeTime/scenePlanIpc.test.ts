import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  loadProject,
  saveProject,
  subscribeProjectSaved,
} from '../../main/sync';
import {
  desktopIpcSchema,
  episodeOutlinesSchema,
  readScenePlanDocumentResultSchema,
  scenePlanChangeResultSchema,
} from '@closure/shared-contracts';
import {
  authorCarrier,
  authorGraph,
} from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

const controls = vi.hoisted(() => ({
  handle: vi.fn(),
  home: `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/scene-plan-ipc-home-${Date.now()}`,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => controls.home };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({
  ipcMain: { handle: controls.handle },
  app: { getPath: () => controls.home, getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
  safeStorage: { isEncryptionAvailable: () => false },
}));
// Only watcher/indexer/background UI mechanics are replaced. Authority capture, registry,
// source observer, lock, native source checks, writer and plan service are real.
vi.mock('../../main/fs/projectWatcher', () => ({ watchProject: vi.fn(), unwatchProject: vi.fn() }));
vi.mock('../../main/db/assetCardsWatcher', () => ({
  startAssetCardsWatcher: vi.fn(),
  stopAssetCardsWatcher: vi.fn(),
}));
vi.mock('../../main/db/settingMdWatcher', () => ({
  startSettingMdWatcher: vi.fn(),
  stopSettingMdWatcher: vi.fn(),
}));
vi.mock('../../main/db/chapterChunkWatcher', () => ({
  startChapterChunkWatcher: vi.fn(),
  stopChapterChunkWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialWatcher', () => ({
  startProjectMaterialWatcher: vi.fn(),
  stopProjectMaterialWatcher: vi.fn(),
}));
vi.mock('../../main/db/materialIndexer', () => ({
  backfillProjectMaterials: vi.fn(async () => []),
}));
vi.mock('../../main/db/assetCardsIndexer', () => ({
  reindexAssetCards: vi.fn(async () => ({ reindexed: 0 })),
}));
vi.mock('../../main/db/settingMdIndexer', () => ({ reindexAllSettingMd: vi.fn(async () => ({})) }));
vi.mock('../../main/db/chapterChunkIndexer', () => ({
  rebuildChapterChunks: vi.fn(async () => ({})),
}));
vi.mock('../../main/ipc/backupScheduler', () => ({
  noteProjectOpened: vi.fn(),
  flushAllPendingForClose: vi.fn(async () => {}),
}));
vi.mock('../../main/ipc/projectFileIpc', () => ({ registerProjectFileIpc: vi.fn() }));
vi.mock('../../main/ipc/projectMetaIpc', () => ({ registerProjectMetaIpc: vi.fn() }));
vi.mock('../../main/core/toolNotify', () => ({
  notifyUI: vi.fn(),
  notifyProjectQuarantined: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../../main/ipc/modelGatewayIpc', async (original) => ({
  ...(await original<typeof import('../../main/ipc/modelGatewayIpc')>()),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('Model use forbidden');
  },
}));

import { closeDb } from '../../main/db';
import { ensureProject } from '../../main/db/projectRepository';
import { allowPath } from '../../main/core/pathGuard';
import { registerProjectIpc } from '../../main/ipc/projectIpc';
import { registerScenePlanIpc } from '../../main/ipc/scenePlanIpc';
import { registerFieldSyncIpc } from '../../main/ipc/fieldSyncIpc';
import {
  promiseRegistrySchema,
  commitSceneGraphStructureResultSchema,
  structureOnlyProjection,
} from '@closure/shared-contracts';
import { rmBestEffort } from '../rmBestEffort';
import { withProjectLock } from '../../main/fs/projectWriteLock';
import { readScenePlans } from '../../main/narrativeTime/scenePlanService';

type Handler = (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>;
function handler(channel: string): Handler {
  const calls = controls.handle.mock.calls.filter(([name]) => name === channel);
  expect(calls).toHaveLength(1);
  return calls[0][1] as Handler;
}
const entry = pathToFileURL(path.join(os.tmpdir(), 'retained-renderer', 'index.html')).href;
class Sender extends EventEmitter {
  static next = 100;
  readonly id = Sender.next++;
  dead = false;
  mainFrame = { url: entry };
  isDestroyed() {
    return this.dead;
  }
  getURL() {
    return this.mainFrame.url;
  }
}
let main: BrowserWindow | null = null;
registerProjectIpc();
registerScenePlanIpc(() => main, entry);
afterAll(() => closeDb()); // Retain private fixtures for inspection; never touch the user's home.

function fixture(registered = true, graph = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'scene-plan-author-ipc-'));
  allowPath(root);
  const doc = createEmptyProjectDocument('作者时间安排', 'novel');
  if (graph) {
    doc.scene_graph = authorGraph(doc.meta.id);
    delete doc.scene_graph.narrativeTime;
    for (const node of doc.scene_graph.nodes) delete node.timePlanRef;
  } else delete doc.scene_graph;
  saveProject(root, doc);
  if (registered) {
    const rec = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      path: root,
      localFingerprint: root,
    });
    doc.meta.project_id = rec.projectId;
    saveProject(root, doc);
  }
  return { root, file: path.join(root, 'project.yaml'), workId: doc.meta.id };
}
async function author(root: string, watch = true) {
  const sender = new Sender();
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  main = window;
  if (watch) await handler('project:watch')(event, root);
  return { sender, event, window };
}
async function read(event: IpcMainInvokeEvent, root: string) {
  return readScenePlanDocumentResultSchema.parse(
    await handler('scene-plan:read')(event, { projectDir: root }),
  );
}
async function change(event: IpcMainInvokeEvent, project: ReturnType<typeof fixture>) {
  const result = await read(event, project.root);
  if (!result.ok) throw new Error(result.message);
  return {
    projectDir: project.root,
    change: {
      expectedSource: result.source,
      operation: {
        kind: 'replace' as const,
        next: authorCarrier(project.workId),
        bindings: [{ sceneId: 'scene', planId: 'point' }],
      },
    },
  };
}
async function invoke(
  mode: 'preview' | 'commit',
  event: IpcMainInvokeEvent,
  input: Awaited<ReturnType<typeof change>>,
) {
  return scenePlanChangeResultSchema.parse(await handler(`scene-plan:${mode}`)(event, input));
}
async function hold(root: string) {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const arrival = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = withProjectLock(root, async () => {
    entered();
    await gate;
  });
  await arrival;
  return { release, held };
}

describe('author plan registered IPC with real source and domain service', () => {
  it('delivers promise companions from the same source through real read, plan and structural IPC successes', async () => {
    const project = fixture();
    const { event, sender } = await author(project.root);
    const document = loadProject(project.root)!;
    document.episode_outlines = episodeOutlinesSchema.parse([
      { id: 'episode', index: 5, title: 'Chapter' },
    ]);
    document.promise_registry = promiseRegistrySchema.parse({
      promises: [{ id: 'p', title: 'Key', summary: 'A promise' }],
      arrangements: [
        {
          id: 'arrangement',
          promiseId: 'p',
          episodeId: 'episode',
          sceneRef: 'scene',
          kind: 'plant',
        },
      ],
    });
    saveProject(project.root, document);
    const expected = {
      episodeOutlines: document.episode_outlines,
      promiseRegistry: document.promise_registry,
    };
    registerFieldSyncIpc(() => main, entry);
    const structural = controls.handle.mock.calls.find(([name]) => name === 'field:sync')?.[1];
    if (!structural) throw new Error('Registered structural IPC missing');
    try {
      const initial = await read(event, project.root);
      if (!initial.ok) throw new Error(initial.message);
      expect(initial).toMatchObject(expected);
      initial.promiseRegistry!.promises[0].title = 'Detached edit';
      expect(await read(event, project.root)).toMatchObject(expected);
      const request = await change(event, project);
      const preview = await invoke('preview', event, request);
      expect(preview).toMatchObject({
        ok: true,
        status: 'preview',
        source: request.change.expectedSource,
        ...expected,
      });
      const result = await invoke('commit', event, request);
      if (!result.ok) throw new Error(result.message);
      expect(result).toMatchObject({ status: 'committed', ...expected });
      expect(result.source.contentHash).not.toBe(initial.source.contentHash);
      expect(result).not.toHaveProperty('nativeChapterSourceMutation');
      const unchanged = await invoke('commit', event, await change(event, project));
      expect(unchanged).toMatchObject({
        ok: true,
        status: 'unchanged',
        source: result.source,
        ...expected,
      });
      const noop = commitSceneGraphStructureResultSchema.parse(
        await structural(
          event,
          project.root,
          'scene_graph',
          structureOnlyProjection(result.graph),
          { expectedSource: result.source },
        ),
      );
      expect(noop).toMatchObject({ ok: true, status: 'unchanged', ...expected });
      const next = structureOnlyProjection(result.graph);
      next.nodes[0].title = 'Real structural edit';
      const committed = commitSceneGraphStructureResultSchema.parse(
        await structural(event, project.root, 'scene_graph', next, {
          expectedSource: result.source,
        }),
      );
      expect(committed).toMatchObject({ ok: true, status: 'committed', ...expected });
      expect(committed).not.toHaveProperty('nativeChapterSourceMutation');
      const persisted = await read(event, project.root);
      if (!persisted.ok || !committed.ok) throw new Error('Expected saved source');
      expect(committed.source).toEqual(persisted.source);
      expect(committed.promiseRegistry).toEqual(loadProject(project.root)!.promise_registry);
      const changed = loadProject(project.root)!;
      delete changed.promise_registry;
      changed.episode_outlines = [];
      saveProject(project.root, changed);
      expect(
        await invoke('commit', event, {
          ...request,
          change: { ...request.change, expectedSource: committed.source },
        }),
      ).toMatchObject({ ok: false, status: 'conflict', effect: 'none' });
      const fresh = await read(event, project.root);
      if (!fresh.ok || !fresh.graph) throw new Error('Expected fresh graph');
      const nextWithoutRegistry = structureOnlyProjection(fresh.graph);
      nextWithoutRegistry.nodes[0].title = 'After registry removal';
      const absent = commitSceneGraphStructureResultSchema.parse(
        await structural(event, project.root, 'scene_graph', nextWithoutRegistry, {
          expectedSource: fresh.source,
        }),
      );
      expect(absent).toMatchObject({ ok: true, status: 'committed', episodeOutlines: [] });
      expect(absent).not.toHaveProperty('promiseRegistry');
      const planWithoutRegistry = await invoke('commit', event, await change(event, project));
      expect(planWithoutRegistry).toMatchObject({ ok: true, episodeOutlines: [] });
      expect(planWithoutRegistry).not.toHaveProperty('promiseRegistry');
    } finally {
      main = null;
      sender.dead = true;
      sender.emit('destroyed');
      closeDb();
      rmBestEffort(project.root);
      rmBestEffort(controls.home);
    }
  });
  it('registers exactly the frozen channels and main boot wires the registrar once', () => {
    for (const channel of ['scene-plan:read', 'scene-plan:preview', 'scene-plan:commit']) {
      handler(channel);
      expect(desktopIpcSchema.shape.channel.parse(channel)).toBe(channel);
    }
    const source = readFileSync(path.join(import.meta.dirname, '../../main/index.ts'), 'utf8');
    expect(source.match(/registerScenePlanIpc\(getMainWindow,/g)).toHaveLength(1);
    expect(source).toContain('resolveTrustedRendererDocumentUrl()');
  });
  it('reads same-version source plus full graph; preview writes nothing; commit returns only actual persisted graph/source', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const before = readFileSync(project.file);
    const loaded = loadProject(project.root)!;
    const snapshot = await read(event, project.root);
    expect(snapshot).toMatchObject({ ok: true, status: 'read', graph: loaded.scene_graph });
    const request = await change(event, project);
    expect(await invoke('preview', event, request)).toMatchObject({
      ok: true,
      status: 'preview',
      source: request.change.expectedSource,
    });
    expect(readFileSync(project.file)).toEqual(before);
    const result = await invoke('commit', event, request);
    expect(result).toMatchObject({
      ok: true,
      status: 'committed',
      graph: loadProject(project.root)!.scene_graph,
    });
    const after = await read(event, project.root);
    if (!after.ok || !result.ok) throw new Error('Expected committed read');
    expect(result.source).toEqual(after.source);
    expect(result.source.contentHash).not.toBe(request.change.expectedSource.contentHash);
    expect(result).not.toHaveProperty('nativeChapterSourceMutation');
    expect(await readScenePlans(project.root)).not.toHaveProperty('graph');
    expect(await invoke('commit', event, request)).toMatchObject({
      ok: false,
      status: 'conflict',
      effect: 'none',
    });
  });
  it('represents absent graph explicitly without fabricating a plan document', async () => {
    const project = fixture(true, false);
    const { event } = await author(project.root);
    const result = await read(event, project.root);
    expect(result).toMatchObject({ ok: true, status: 'read' });
    expect(result).not.toHaveProperty('graph');
  });
  it('rejects same-version changed bytes and locked graph without changing the file', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const request = await change(event, project);
    const doc = loadProject(project.root)!;
    doc.meta.name = 'changed bytes';
    saveProject(project.root, doc);
    let before = readFileSync(project.file);
    expect(await invoke('commit', event, request)).toMatchObject({
      ok: false,
      status: 'conflict',
      effect: 'none',
    });
    expect(readFileSync(project.file)).toEqual(before);
    doc.field_metadata = {
      scene_graph: { version: 1, source: 'user', locked: true, dependsOn: [], stale: false },
    };
    saveProject(project.root, doc);
    const current = await change(event, project);
    before = readFileSync(project.file);
    expect(await invoke('commit', event, current)).toMatchObject({
      ok: false,
      code: 'locked',
      effect: 'none',
    });
    expect(readFileSync(project.file)).toEqual(before);
  });
  it('rejects iframe, another window, another document path/query and unregistered projects through actual authority', async () => {
    const project = fixture();
    const { sender, event, window } = await author(project.root);
    const bytes = readFileSync(project.file);
    const iframe = { sender, senderFrame: { url: entry } } as unknown as IpcMainInvokeEvent;
    expect(await read(iframe, project.root)).toMatchObject({ ok: false, effect: 'none' });
    main = { webContents: new Sender(), isDestroyed: () => false } as unknown as BrowserWindow;
    expect(await read(event, project.root)).toMatchObject({ ok: false, effect: 'none' });
    main = window;
    for (const url of [
      entry.replace('index.html', 'other.html'),
      `${entry}?foreign=1`,
      'https://foreign.invalid/index.html',
    ]) {
      sender.mainFrame.url = url;
      expect(await read(event, project.root)).toMatchObject({ ok: false, effect: 'none' });
    }
    sender.mainFrame.url = `${entry}#/structure`;
    expect(await read(event, project.root)).toMatchObject({ ok: true });
    expect(readFileSync(project.file)).toEqual(bytes);
    const stranger = new Sender();
    main = { webContents: stranger, isDestroyed: () => false } as unknown as BrowserWindow;
    const unassociated = {
      sender: stranger,
      senderFrame: stranger.mainFrame,
    } as unknown as IpcMainInvokeEvent;
    expect(await read(unassociated, project.root)).toMatchObject({ ok: false, effect: 'none' });
    const unregistered = fixture(false);
    const foreign = await author(unregistered.root, false);
    expect(await read(foreign.event, unregistered.root)).toMatchObject({
      ok: false,
      effect: 'none',
    });
  });
  it('refuses a different project even when its requested SourceRef is genuine', async () => {
    const a = fixture();
    const b = fixture();
    const ownerB = await author(b.root);
    const bRequest = await change(ownerB.event, b);
    const ownerA = await author(a.root);
    const bytes = readFileSync(b.file);
    expect(await invoke('commit', ownerA.event, bRequest)).toMatchObject({
      ok: false,
      effect: 'none',
    });
    expect(readFileSync(b.file)).toEqual(bytes);
  });
  it.each(['reload', 'project-change', 'close'] as const)(
    'rechecks %s after waiting for the real project lock',
    async (reason) => {
      const project = fixture();
      const { event, sender } = await author(project.root);
      const request = await change(event, project);
      const before = readFileSync(project.file);
      const lock = await hold(project.root);
      const pending = invoke('commit', event, request);
      if (reason === 'reload') sender.emit('did-start-navigation', {}, entry, false, true);
      if (reason === 'close') {
        sender.dead = true;
        sender.emit('destroyed');
      }
      if (reason === 'project-change') await handler('project:watch')(event, fixture().root);
      lock.release();
      await lock.held;
      expect(await pending).toMatchObject({
        ok: false,
        effect: 'none',
        ...(reason === 'project-change' ? {} : { status: 'cancelled' }),
      });
      expect(readFileSync(project.file)).toEqual(before);
      expect(sender.listenerCount('did-start-navigation')).toBe(0);
    },
  );
  it('allows legal hash navigation while queued and refuses same-project rewatch epochs', async () => {
    const project = fixture();
    const { event, sender } = await author(project.root);
    const request = await change(event, project);
    let lock = await hold(project.root);
    const preview = invoke('preview', event, request);
    sender.mainFrame.url = `${entry}#/structure`;
    sender.emit('did-start-navigation', {}, sender.mainFrame.url, true, true);
    lock.release();
    await lock.held;
    expect(await preview).toMatchObject({ ok: true, status: 'preview' });
    lock = await hold(project.root);
    const pending = invoke('commit', event, request);
    await handler('project:watch')(event, project.root);
    lock.release();
    await lock.held;
    expect(await pending).toMatchObject({ ok: false, effect: 'none' });
  });
  it.each(['reload', 'project-change'] as const)(
    'reports post-write %s as unknown, with no success graph; readback reveals the saved source',
    async (reason) => {
      const project = fixture();
      const { event, sender } = await author(project.root);
      const request = await change(event, project);
      const other = fixture();
      let switched: Promise<unknown> | undefined;
      const unsubscribe = subscribeProjectSaved((root) => {
        if (root !== project.root) return;
        if (reason === 'reload') sender.emit('did-start-navigation', {}, entry, false, true);
        else switched = handler('project:watch')(event, other.root);
      });
      try {
        const result = await invoke('commit', event, request);
        expect(result).toMatchObject({
          ok: false,
          effect: 'unknown',
          ...(reason === 'reload' ? { status: 'cancelled' } : {}),
        });
        expect(result).not.toHaveProperty('graph');
        expect(loadProject(project.root)!.scene_graph!.narrativeTime).toEqual(
          request.change.operation.next,
        );
        await switched;
      } finally {
        unsubscribe();
      }
      const reopened = await author(project.root);
      expect(await read(reopened.event, project.root)).toMatchObject({
        ok: true,
        graph: loadProject(project.root)!.scene_graph,
      });
      expect(await invoke('commit', reopened.event, request)).toMatchObject({
        ok: false,
        status: 'conflict',
      });
    },
  );
  it('never accepts a caller authorization flag or an unbounded/foreign request wrapper', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const request = await change(event, project);
    expect(await handler('scene-plan:commit')(event, { ...request, user: true })).toMatchObject({
      ok: false,
      code: 'invalid-input',
    });
    expect(
      await handler('scene-plan:read')(event, { projectDir: project.root, workId: project.workId }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
  });
  it('returns normalized episode outlines and graph from the same qualified source capture after the real episode writer', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const before = await read(event, project.root);
    if (!before.ok) throw new Error(before.message);
    expect(before).not.toHaveProperty('episodeOutlines');
    const episodes = episodeOutlinesSchema.parse([
      { id: 'episode-1', index: 1, title: '真实章节' },
    ]);
    const { onFieldEdited } = await import('../../main/sync');
    await withProjectLock(project.root, () =>
      onFieldEdited(project.root, 'episode_outlines', episodes),
    );
    const result = await read(event, project.root);
    if (!result.ok) throw new Error(result.message);
    expect(result.graph).toEqual(before.graph);
    expect(result.episodeOutlines).toEqual(loadProject(project.root)!.episode_outlines);
    expect(result.episodeOutlines).toEqual(episodes);
    const actual = await readScenePlans(project.root);
    if (!actual.ok) throw new Error(actual.message);
    expect(result.source).toEqual(actual.source);
    expect(result.source.contentHash).not.toBe(before.source.contentHash);
    expect(actual).not.toHaveProperty('episodeOutlines');
  });
  it('preserves explicitly empty episode outlines as distinct from absence', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const document = loadProject(project.root)!;
    document.episode_outlines = [];
    saveProject(project.root, document);
    expect(await read(event, project.root)).toMatchObject({ ok: true, episodeOutlines: [] });
  });
  it('invalid episode data refuses the entire snapshot without fabricating absence or quarantining bytes', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    writeFileSync(project.file, readFileSync(project.file, 'utf8') + '\nepisode_outlines: [42]\n');
    const bytes = readFileSync(project.file);
    const files = readdirSync(project.root);
    const result = await read(event, project.root);
    expect(result).toMatchObject({ ok: false, effect: 'none' });
    expect(result).not.toHaveProperty('graph');
    expect(result).not.toHaveProperty('episodeOutlines');
    expect(readFileSync(project.file)).toEqual(bytes);
    expect(readdirSync(project.root)).toEqual(files);
  });
});
