import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  renameSync,
} from 'node:fs';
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
  prepareProjectSave,
  prepareSceneGraphStructureEdit,
} from '../../main/sync';
import {
  desktopIpcSchema,
  readScenePlanDocumentResultSchema,
  scenePlanChangeResultSchema,
} from '@closure/shared-contracts';
import {
  authorCarrier,
  authorGraph,
} from '../../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';

const controls = vi.hoisted(() => ({
  handle: vi.fn(),
  failRename: false,
  home: `${process.env.TEMP ?? process.env.TMPDIR ?? '/tmp'}/scene-plan-ipc-home-${Date.now()}`,
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => controls.home };
  return { ...redirected, default: redirected };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1],
    ) => {
      if (controls.failRename && String(to).endsWith('project.yaml'))
        throw Object.assign(new Error('retained writer failure'), { code: 'EBUSY' });
      return actual.renameSync(from, to);
    },
    rmSync: () => {
      throw new Error('Fixture deletion disabled');
    },
  };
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
vi.mock('../../main/ipc/toolNotify', () => ({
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
import { allowPath } from '../../main/ipc/pathGuard';
import { registerProjectIpc } from '../../main/ipc/projectIpc';
import { registerScenePlanIpc } from '../../main/ipc/scenePlanIpc';
import { captureAuthorizedNativeProject } from '../../main/ipc/nativeProjectAuthority';
import { createNativeRestoreWriteOwner } from '../../main/runtime/piDurable/nativeRestoreAuthorWrite';
import { withProjectLock, sealProjectWritesForRestore } from '../../main/fs/projectWriteLock';
import { registerFieldSyncIpc } from '../../main/ipc/fieldSyncIpc';
import {
  commitSceneGraphStructureResultSchema,
  sceneGraphSchema,
  structureOnlyProjection,
  assertScenePlanStateUnchanged,
  type SceneGraphStructure,
  type SourceRef,
} from '@closure/shared-contracts';
import { onFieldEdited, applyFieldPatchesWithSkipped, onScenePlanEdited } from '../../main/sync';
import {
  projectStorySyncPatches,
  storySyncApplyHandler,
} from '../../main/ipc/toolHandlers/storySyncHandlers';
// prepareProjectSave/prepareSceneGraphStructureEdit: imported via the package specifier above.
// A relative cross-package source path would resolve to a second module instance under
// junctioned workspace shadows — its commit() would broadcast to a different listener
// set than subscribeProjectSaved's, splitting module identity by environment.
import {
  commitSceneGraphStructureInputSchema,
  creativeBriefSchema,
  retainScenePlanState,
} from '@closure/shared-contracts';
import { BYTE_LIMIT, readNativeConsumedFile } from '../../main/runtime/nativeConsumedFiles';
import { readScenePlans } from '../../main/narrativeTime/scenePlanService';

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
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
registerFieldSyncIpc(() => main, entry);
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

async function proposal(event: IpcMainInvokeEvent, root: string) {
  const snapshot = await read(event, root);
  if (!snapshot.ok || !snapshot.graph) throw new Error('Expected current graph');
  const next = structureOnlyProjection(snapshot.graph);
  next.nodes[0].title = 'new title';
  return { expectedSource: snapshot.source, next };
}
async function structural(
  event: IpcMainInvokeEvent,
  root: string,
  input: { expectedSource: SourceRef; next: SceneGraphStructure },
) {
  return commitSceneGraphStructureResultSchema.parse(
    await handler('field:sync')(event, root, 'scene_graph', input.next, {
      expectedSource: input.expectedSource,
    }),
  );
}
const bytes = (p: ReturnType<typeof fixture>) => readFileSync(p.file);
async function withPlans() {
  const project = fixture();
  const owner = await author(project.root);
  const request = await change(owner.event, project);
  expect(await invoke('commit', owner.event, request)).toMatchObject({ ok: true });
  return { project, ...owner };
}
describe('structural field CAS through real registered author transport and writer', () => {
  it('preserves the entire qualified carrier and bindings; returns actual graph/source with one metadata/save bump', async () => {
    const { project, event } = await withPlans();
    const before = loadProject(project.root)!;
    const input = await proposal(event, project.root);
    let saved = 0;
    const off = subscribeProjectSaved((p) => {
      if (p === project.root) saved++;
    });
    try {
      const result = await structural(event, project.root, input);
      expect(result).toMatchObject({ ok: true, status: 'committed' });
      const after = loadProject(project.root)!;
      expect(saved).toBe(1);
      expect(after.meta.version).toBe(before.meta.version + 1);
      expect(after.field_metadata!.scene_graph!.version).toBe(
        before.field_metadata!.scene_graph!.version + 1,
      );
      expect(after.scene_graph!.narrativeTime).toEqual(before.scene_graph!.narrativeTime);
      expect(() =>
        assertScenePlanStateUnchanged(before.scene_graph, after.scene_graph),
      ).not.toThrow();
      expect(result).toMatchObject({
        graph: after.scene_graph,
        source: (await read(event, project.root)).ok ? expect.any(Object) : undefined,
      });
      if (!result.ok) throw new Error(result.message);
      const current = await read(event, project.root);
      if (!current.ok) throw new Error(current.message);
      expect(result.source).toEqual(current.source);
      expect(result).not.toHaveProperty('nativeChapterSourceMutation');
    } finally {
      off();
    }
  });
  it.each(['plan-first', 'structure-first'] as const)(
    'closes FIFO order %s against one exact source',
    async (order) => {
      const project = fixture();
      const { event } = await author(project.root);
      const plan = await change(event, project);
      const structure = await proposal(event, project.root);
      const lock = await hold(project.root);
      const first =
        order === 'plan-first'
          ? invoke('commit', event, plan)
          : structural(event, project.root, structure);
      const second =
        order === 'plan-first'
          ? structural(event, project.root, structure)
          : invoke('commit', event, plan);
      lock.release();
      await lock.held;
      expect(await first).toMatchObject({ ok: true, status: 'committed' });
      const persisted = bytes(project);
      expect(await second).toMatchObject({ ok: false, status: 'conflict', effect: 'none' });
      expect(bytes(project)).toEqual(persisted);
      expect(!!loadProject(project.root)!.scene_graph!.narrativeTime).toBe(order === 'plan-first');
    },
  );
  it('preview reserves nothing; a structure commit makes the plan commit conflict', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const plan = await change(event, project);
    expect(await invoke('preview', event, plan)).toMatchObject({ ok: true, status: 'preview' });
    expect(
      await structural(event, project.root, await proposal(event, project.root)),
    ).toMatchObject({ ok: true });
    const persisted = bytes(project);
    expect(await invoke('commit', event, plan)).toMatchObject({
      ok: false,
      status: 'conflict',
      effect: 'none',
    });
    expect(bytes(project)).toEqual(persisted);
  });
  it('two differing proposals at one basis admit at most the first', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const input = await proposal(event, project.root);
    const other = structuredClone(input);
    other.next.nodes[0].title = 'second';
    const results = await Promise.all([
      structural(event, project.root, input),
      structural(event, project.root, other),
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, false]);
    expect(results[1]).toMatchObject({ status: 'conflict', effect: 'none' });
    expect(loadProject(project.root)!.scene_graph!.nodes[0].title).toBe('new title');
  });
  it('no-op requires CAS and produces no save/event/version effect', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const snapshot = await read(event, project.root);
    if (!snapshot.ok || !snapshot.graph) throw new Error('read');
    const input = {
      expectedSource: snapshot.source,
      next: structureOnlyProjection(snapshot.graph),
    };
    const before = bytes(project);
    let saves = 0;
    const off = subscribeProjectSaved((p) => {
      if (p === project.root) saves++;
    });
    try {
      expect(await structural(event, project.root, input)).toMatchObject({
        ok: true,
        status: 'unchanged',
        source: snapshot.source,
      });
      expect(bytes(project)).toEqual(before);
      expect(saves).toBe(0);
    } finally {
      off();
    }
    const doc = loadProject(project.root)!;
    doc.meta.name = 'same-version bytes drift';
    saveProject(project.root, doc);
    expect(await structural(event, project.root, input)).toMatchObject({
      ok: false,
      status: 'conflict',
      effect: 'none',
    });
  });
  it('refuses forged wrong-work identity even with genuine equal revision/digest', async () => {
    const a = fixture();
    const b = fixture();
    const owner = await author(a.root);
    const input = await proposal(owner.event, a.root);
    const other = await readScenePlans(b.root);
    if (!other.ok) throw new Error('basis');
    input.expectedSource.work = other.source.work;
    const before = bytes(a);
    expect(await structural(owner.event, a.root, input)).toMatchObject({
      ok: false,
      status: 'conflict',
      effect: 'none',
    });
    expect(bytes(a)).toEqual(before);
  });
  it('lock toggle invalidates old bytes and a current locked no-op also refuses', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const input = await proposal(event, project.root);
    await handler('field:toggle-lock')(event, project.root, 'scene_graph');
    const before = bytes(project);
    expect(await structural(event, project.root, input)).toMatchObject({
      ok: false,
      status: 'conflict',
    });
    const current = await read(event, project.root);
    if (!current.ok || !current.graph) throw new Error('read');
    expect(
      await structural(event, project.root, {
        expectedSource: current.source,
        next: structureOnlyProjection(current.graph),
      }),
    ).toMatchObject({ ok: false, code: 'locked', effect: 'none' });
    expect(bytes(project)).toEqual(before);
  });
  it.each(['narrativeTime', 'binding', 'duplicate', 'bound-delete'] as const)(
    'rejects %s without effects or silent stripping',
    async (kind) => {
      const { project, event } = await withPlans();
      const input = await proposal(event, project.root);
      const graph = loadProject(project.root)!.scene_graph!;
      if (kind === 'narrativeTime')
        Object.assign(input.next, { narrativeTime: graph.narrativeTime });
      if (kind === 'binding')
        Object.assign(input.next.nodes[0], { timePlanRef: { planId: 'point' } });
      if (kind === 'duplicate') input.next.nodes.push(structuredClone(input.next.nodes[0]));
      if (kind === 'bound-delete')
        input.next.nodes = input.next.nodes.filter((node) => node.id !== 'scene');
      const before = bytes(project);
      expect(await structural(event, project.root, input)).toMatchObject({
        ok: false,
        effect: 'none',
      });
      expect(bytes(project)).toEqual(before);
    },
  );
  it('adds new unbound scenes and requires explicit unbind then a new-source structural delete', async () => {
    const { project, event } = await withPlans();
    let input = await proposal(event, project.root);
    input.next.nodes.push({ ...structuredClone(input.next.nodes[0]), id: 'new' });
    expect(await structural(event, project.root, input)).toMatchObject({ ok: true });
    expect(
      loadProject(project.root)!.scene_graph!.nodes.find((n) => n.id === 'new'),
    ).not.toHaveProperty('timePlanRef');
    const old = await proposal(event, project.root);
    const plan = await change(event, project);
    const unbind = {
      ...plan,
      change: {
        ...plan.change,
        operation: { ...plan.change.operation, bindings: [{ sceneId: 'scene', planId: null }] },
      },
    };
    expect(await handler('scene-plan:commit')(event, unbind)).toMatchObject({
      ok: true,
      status: 'committed',
    });
    old.next.nodes = old.next.nodes.filter((node) => node.id !== 'scene');
    expect(await structural(event, project.root, old)).toMatchObject({
      ok: false,
      status: 'conflict',
    });
    input = await proposal(event, project.root);
    input.next.nodes = input.next.nodes.filter((node) => node.id !== 'scene');
    expect(await structural(event, project.root, input)).toMatchObject({ ok: true });
    expect(loadProject(project.root)!.scene_graph!.nodes.some((n) => n.id === 'scene')).toBe(false);
    expect(loadProject(project.root)!.scene_graph!.narrativeTime!.plans).not.toHaveLength(0);
  });
  it('legacy planless write remains void, while either plan-bearing side refuses recognizably', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const next = (await proposal(event, project.root)).next;
    await expect(
      handler('field:sync')(event, project.root, 'scene_graph', next),
    ).resolves.toBeUndefined();
    const before = bytes(project);
    await expect(
      handler('field:sync')(event, project.root, 'scene_graph', authorGraph(project.workId)),
    ).rejects.toThrow('scene-graph-cas-required');
    expect(bytes(project)).toEqual(before);
    expect(await invoke('commit', event, await change(event, project))).toMatchObject({ ok: true });
    const planned = bytes(project);
    await expect(handler('field:sync')(event, project.root, 'scene_graph', next)).rejects.toThrow(
      'scene-graph-cas-required',
    );
    expect(bytes(project)).toEqual(planned);
  });
  it.each(['corrupt', 'missing'] as const)(
    'refuses %s without loader quarantine/bootstrap',
    async (kind) => {
      const project = fixture();
      const { event } = await author(project.root);
      const input = await proposal(event, project.root);
      if (kind === 'corrupt') writeFileSync(project.file, 'meta: [broken');
      else renameSync(project.file, project.file + '.retained');
      const files = readdirSync(project.root);
      const before = kind === 'corrupt' ? bytes(project) : null;
      expect(await structural(event, project.root, input)).toMatchObject({
        ok: false,
        effect: 'none',
      });
      expect(readdirSync(project.root)).toEqual(files);
      if (before) expect(bytes(project)).toEqual(before);
    },
  );
  it.each(['reload', 'same-project-rewatch', 'A-B-A'] as const)(
    'invalidates queued %s using actual epoch/document state',
    async (kind) => {
      const project = fixture();
      const { event, sender } = await author(project.root);
      const input = await proposal(event, project.root);
      const before = bytes(project);
      const lock = await hold(project.root);
      const pending = structural(event, project.root, input);
      if (kind === 'reload') sender.emit('did-start-navigation', {}, entry, false, true);
      else {
        if (kind === 'A-B-A') await handler('project:watch')(event, fixture().root);
        await handler('project:watch')(event, project.root);
      }
      lock.release();
      await lock.held;
      expect(await pending).toMatchObject({ ok: false, effect: 'none' });
      expect(bytes(project)).toEqual(before);
    },
  );
  it.each(['reload', 'project-change', 'A-B-A'] as const)(
    'legal hash navigation remains qualified; post-write %s is unknown/no graph and stale replay conflicts',
    async (kind) => {
      const project = fixture();
      const { event, sender } = await author(project.root);
      const input = await proposal(event, project.root);
      sender.mainFrame.url = entry + '#/structure';
      sender.emit('did-start-navigation', {}, sender.mainFrame.url, true, true);
      const other = fixture();
      let switched: Promise<unknown> | undefined;
      const off = subscribeProjectSaved((p) => {
        if (p !== project.root) return;
        if (kind === 'reload') sender.emit('did-start-navigation', {}, entry, false, true);
        else
          switched = handler('project:watch')(event, other.root).then(async () => {
            if (kind === 'A-B-A') await handler('project:watch')(event, project.root);
          });
      });
      try {
        const result = await structural(event, project.root, input);
        expect(result).toMatchObject({ ok: false, effect: 'unknown' });
        expect(result).not.toHaveProperty('graph');
      } finally {
        off();
      }
      await switched;
      expect(loadProject(project.root)!.scene_graph!.nodes[0].title).toBe('new title');
      const reopened = await author(project.root);
      expect(await read(reopened.event, project.root)).toMatchObject({ ok: true });
      expect(await structural(reopened.event, project.root, input)).toMatchObject({
        ok: false,
        status: 'conflict',
      });
    },
  );
  it.each(['iframe', 'foreign-document', 'other-window', 'unregistered'] as const)(
    'refuses %s through real qualification',
    async (kind) => {
      const project = fixture(kind !== 'unregistered');
      const { event, sender } = await author(project.root, kind !== 'unregistered');
      const basis = await readScenePlans(project.root);
      const initial = kind === 'unregistered' ? undefined : await proposal(event, project.root);
      if (kind === 'unregistered') {
        expect(basis.ok).toBe(false);
        const registered = fixture();
        const valid = await readScenePlans(registered.root);
        if (!valid.ok) throw new Error('registered basis');
        expect(
          await handler('field:sync')(
            event,
            project.root,
            'scene_graph',
            structureOnlyProjection(loadProject(project.root)!.scene_graph!),
            { expectedSource: valid.source },
          ),
        ).toMatchObject({ ok: false, code: 'structural-change-refused', effect: 'none' });
        return;
      }
      if (!initial) throw new Error('input');
      const before = bytes(project);
      let ev = event;
      if (kind === 'iframe')
        ev = { sender, senderFrame: { url: entry } } as unknown as IpcMainInvokeEvent;
      if (kind === 'foreign-document') sender.mainFrame.url = entry + '?foreign=true';
      if (kind === 'other-window')
        main = { webContents: new Sender(), isDestroyed: () => false } as unknown as BrowserWindow;
      expect(await structural(ev, project.root, initial)).toMatchObject({
        ok: false,
        effect: 'none',
      });
      expect(bytes(project)).toEqual(before);
    },
  );
  it('rejects extra permission flags/options and oversized transport before effect', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const input = await proposal(event, project.root);
    const before = bytes(project);
    expect(
      await handler('field:sync')(event, project.root, 'scene_graph', input.next, {
        expectedSource: input.expectedSource,
        user: true,
      }),
    ).toMatchObject({ ok: false, code: 'invalid-input' });
    await expect(
      handler('field:sync')(
        event,
        project.root,
        'creative_brief',
        {},
        { expectedSource: input.expectedSource },
      ),
    ).rejects.toThrow('options');
    input.next.nodes[0].summary = 'x'.repeat(16001);
    expect(await structural(event, project.root, input)).toMatchObject({
      ok: false,
      code: 'range',
      effect: 'none',
    });
    expect(bytes(project)).toEqual(before);
  });
  it.each(['set', 'merge', 'delete'] as const)(
    'generic batch %s cannot change protected state or partially mutate preceding fields',
    async (action) => {
      const { project } = await withPlans();
      const before = bytes(project);
      const graph = loadProject(project.root)!.scene_graph!;
      const data = structureOnlyProjection(graph);
      expect(() =>
        applyFieldPatchesWithSkipped(project.root, {
          runId: 'batch',
          createdAt: '2026-10-24T00:00:00.000Z',
          patches: [
            {
              field: 'creative_brief',
              action: 'set',
              generatedBy: 'fixture',
              data: { rawRequirement: 'must not land' },
              fieldVersion: 1,
            },
            {
              field: 'scene_graph',
              action,
              generatedBy: 'fixture',
              data: action === 'merge' ? { narrativeTime: undefined, nodes: data.nodes } : data,
              fieldVersion: 99,
            },
          ],
        }),
      ).toThrow('scene-graph-protected-state');
      expect(bytes(project)).toEqual(before);
    },
  );
  it('generic direct writer refuses protected overwrites; legitimate structural and plan domain paths retain their one writer', async () => {
    const { project, event } = await withPlans();
    const graph = loadProject(project.root)!.scene_graph!;
    const before = bytes(project);
    expect(() =>
      onFieldEdited(project.root, 'scene_graph', structureOnlyProjection(graph)),
    ).toThrow('scene-graph-protected-state');
    expect(bytes(project)).toEqual(before);
    const input = await proposal(event, project.root);
    expect(await structural(event, project.root, input)).toMatchObject({ ok: true });
    expect(() =>
      onScenePlanEdited(project.root, graph, input.expectedSource, {
        source: 'user',
        reason: 'old exact basis',
      }),
    ).toThrow('scene-plan-source-conflict');
  });
  it('story-sync reports protected merge refusal and actual landing does not write it', async () => {
    const { project } = await withPlans();
    const document = loadProject(project.root)!;
    const before = bytes(project);
    const graph = structureOnlyProjection(document.scene_graph!);
    const result = projectStorySyncPatches(
      structuredClone(document) as unknown as Record<string, unknown>,
      [
        {
          field: 'scene_graph',
          action: 'merge',
          generatedBy: 'fixture',
          data: { nodes: graph.nodes, narrativeTime: undefined },
          fieldVersion: document.field_metadata!.scene_graph!.version,
        },
      ],
      undefined,
    );
    expect(result.envelopes).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toContain('scene-graph-protected-state');
    expect(bytes(project)).toEqual(before);
    const landed = await storySyncApplyHandler({
      projectDir: project.root,
      sessionId: 'structural-fixture',
      abort: new AbortController().signal,
      params: {
        runId: 'story-batch',
        autoApply: true,
        patches: [
          {
            field: 'scene_graph',
            action: 'merge',
            generatedBy: 'fixture',
            data: { nodes: graph.nodes },
            fieldVersion: document.field_metadata!.scene_graph!.version,
          },
        ],
      },
    });
    expect(landed.metadata).toMatchObject({
      ok: true,
      applied: false,
      skipped: [
        { field: 'scene_graph', reason: expect.stringContaining('scene-graph-protected-state') },
      ],
    });
    expect(bytes(project)).toEqual(before);
  });
  it('writer rename failure preserves real bytes/source and reports a known none effect', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const input = await proposal(event, project.root);
    const before = bytes(project);
    controls.failRename = true;
    try {
      expect(await structural(event, project.root, input)).toMatchObject({
        ok: false,
        code: 'save-failed',
        effect: 'none',
      });
    } finally {
      controls.failRename = false;
    }
    expect(bytes(project)).toEqual(before);
    const current = await read(event, project.root);
    if (!current.ok) throw new Error(current.message);
    expect(current.source).toEqual(input.expectedSource);
  });
  it('actual project restore seal refuses ordinary admission before any write', async () => {
    const project = fixture();
    const { event } = await author(project.root);
    const input = await proposal(event, project.root);
    const before = bytes(project);
    const capture = captureAuthorizedNativeProject(event, project.root);
    const owner = createNativeRestoreWriteOwner(
      { projectPath: project.root, actionId: 'structural-admission', targetOid: 'a'.repeat(40) },
      capture,
      input.expectedSource.work,
    );
    sealProjectWritesForRestore(owner);
    expect(await structural(event, project.root, input)).toMatchObject({
      ok: false,
      effect: 'none',
    });
    expect(bytes(project)).toEqual(before);
    // This fixture exercises only real admission sealing, never a restore or invented drained grant.
    // Its process-private seal remains with the retained fixture until this test worker exits.
  });

  it.each(['set', 'merge'] as const)(
    'generic batch %s still persists an honest structural change with the same protected state',
    async (action) => {
      const { project } = await withPlans();
      const before = loadProject(project.root)!;
      const graph = structuredClone(before.scene_graph!);
      graph.nodes[0].title = 'internal structural edit';
      await withProjectLock(project.root, () =>
        applyFieldPatchesWithSkipped(project.root, {
          runId: 'honest-batch',
          createdAt: '2026-10-24T00:00:00.000Z',
          patches: [
            {
              field: 'scene_graph',
              action,
              data: action === 'set' ? graph : { nodes: graph.nodes },
              fieldVersion: before.field_metadata!.scene_graph!.version + 1,
              generatedBy: 'fixture',
            },
          ],
        }),
      );
      const after = loadProject(project.root)!;
      expect(after.scene_graph!.nodes[0].title).toBe('internal structural edit');
      expect(() =>
        assertScenePlanStateUnchanged(before.scene_graph, after.scene_graph),
      ).not.toThrow();
      expect(after.meta.version).toBe(before.meta.version + 1);
    },
  );
  it('story-sync still lands an honest structural merge while preserving every plan and binding', async () => {
    const { project } = await withPlans();
    const before = loadProject(project.root)!;
    const nodes = structuredClone(before.scene_graph!.nodes);
    nodes[0].title = 'story-sync structural edit';
    const result = await storySyncApplyHandler({
      projectDir: project.root,
      sessionId: 'structural-fixture',
      abort: new AbortController().signal,
      params: {
        runId: 'honest-story-batch',
        autoApply: true,
        patches: [
          {
            field: 'scene_graph',
            action: 'merge',
            generatedBy: 'fixture',
            data: { nodes },
            fieldVersion: before.field_metadata!.scene_graph!.version,
          },
        ],
      },
    });
    expect(result.metadata).toMatchObject({
      ok: true,
      applied: true,
      appliedFields: ['scene_graph'],
    });
    const after = loadProject(project.root)!;
    expect(after.scene_graph!.nodes[0].title).toBe('story-sync structural edit');
    expect(() =>
      assertScenePlanStateUnchanged(before.scene_graph, after.scene_graph),
    ).not.toThrow();
    expect(after.meta.version).toBe(before.meta.version + 1);
  });

  it('persists an explicit first empty graph rather than returning a fabricated unchanged persisted graph', async () => {
    const project = fixture(true, false);
    const { event } = await author(project.root);
    const snapshot = await read(event, project.root);
    if (!snapshot.ok) throw new Error(snapshot.message);
    expect(snapshot).not.toHaveProperty('graph');
    const before = loadProject(project.root)!;
    let saves = 0;
    const off = subscribeProjectSaved((root) => {
      if (root === project.root) saves++;
    });
    try {
      const first = await structural(event, project.root, {
        expectedSource: snapshot.source,
        next: structureOnlyProjection(sceneGraphSchema.parse({})),
      });
      expect(first).toMatchObject({
        ok: true,
        status: 'committed',
        graph: loadProject(project.root)!.scene_graph,
      });
      if (!first.ok) throw new Error(first.message);
      expect(loadProject(project.root)!.meta.version).toBe(before.meta.version + 1);
      const persisted = bytes(project);
      expect(
        await structural(event, project.root, {
          expectedSource: first.source,
          next: structureOnlyProjection(first.graph),
        }),
      ).toMatchObject({ ok: true, status: 'unchanged', source: first.source });
      expect(bytes(project)).toEqual(persisted);
      expect(saves).toBe(1);
    } finally {
      off();
    }
  });

  it('a semantically identical key-reordered proposal is unchanged, not a spurious save', async () => {
    const { project, event } = await withPlans();
    const document = loadProject(project.root)!;
    const reordered = structuredClone(document.scene_graph!);
    // Reverse node key order so the retained binding (retainScenePlanState re-appends
    // timePlanRef last) no longer matches raw serialization order; key-order-sensitive
    // equality misreports this no-op as a committed change with a spurious version bump.
    reordered.nodes = reordered.nodes.map(
      (node) =>
        Object.fromEntries(Object.entries(node).reverse()) as (typeof reordered.nodes)[number],
    );
    document.scene_graph = reordered;
    saveProject(project.root, document);
    // A genuine no-op proposal: the current structure read back verbatim, no field mutated.
    const snapshot = await read(event, project.root);
    if (!snapshot.ok || !snapshot.graph) throw new Error('Expected current graph');
    const next = structureOnlyProjection(snapshot.graph);
    const before = bytes(project);
    let saves = 0;
    const off = subscribeProjectSaved((root) => {
      if (root === project.root) saves++;
    });
    try {
      expect(
        await structural(event, project.root, { expectedSource: snapshot.source, next }),
      ).toMatchObject({ ok: true, status: 'unchanged' });
      expect(bytes(project)).toEqual(before);
      expect(saves).toBe(0);
    } finally {
      off();
    }
  });
});

describe('complete serialized structural source budget', () => {
  function addScenes(next: SceneGraphStructure, count: number, summary: string) {
    for (let i = 0; i < count; i++)
      next.nodes.push({ ...structuredClone(next.nodes[0]), id: `budget-${i}`, summary });
  }
  it.each(['multibyte', 'unrelated-fields'] as const)(
    'refuses %s before YAML, metadata, chapter or event effects',
    async (kind) => {
      const { project, event } = await withPlans();
      if (kind === 'unrelated-fields') {
        const doc = loadProject(project.root)!;
        doc.creative_brief = creativeBriefSchema.parse({
          rawRequirement: ('A'.repeat(1000) + '\n').repeat(
            Math.floor((BYTE_LIMIT - 100000) / 1003),
          ),
        });
        saveProject(project.root, doc);
      }
      const input = await proposal(event, project.root);
      addScenes(
        input.next,
        kind === 'multibyte' ? 400 : 16,
        (kind === 'multibyte' ? '汉' : 'x').repeat(15000),
      );
      expect(
        commitSceneGraphStructureInputSchema.safeParse({ projectDir: project.root, ...input })
          .success,
      ).toBe(true);
      const before = bytes(project);
      const document = loadProject(project.root)!;
      expect(before.byteLength).toBeLessThanOrEqual(BYTE_LIMIT);
      expect(
        prepareSceneGraphStructureEdit(
          project.root,
          retainScenePlanState(loadProject(project.root)!.scene_graph!, input.next),
          input.expectedSource,
          { source: 'user', reason: 'budget inspection' },
        ).byteLength,
      ).toBeGreaterThan(BYTE_LIMIT);
      const files = readdirSync(project.root, { recursive: true });
      let saves = 0;
      const off = subscribeProjectSaved((p) => {
        if (p === project.root) saves++;
      });
      try {
        expect(await structural(event, project.root, input)).toMatchObject({
          ok: false,
          code: 'range',
          effect: 'none',
        });
        expect(bytes(project).equals(before)).toBe(true);
        expect(loadProject(project.root)).toEqual(document);
        expect(readdirSync(project.root, { recursive: true })).toEqual(files);
        expect(saves).toBe(0);
        expect(readNativeConsumedFile(project.file).bytes?.equals(before)).toBe(true);
        const snapshot = await read(event, project.root);
        expect(snapshot).toMatchObject({ ok: true, source: input.expectedSource });
      } finally {
        off();
      }
    },
  );
  it('measures actual YAML escaping and metadata digit growth once, then writes a readable near-boundary source', async () => {
    const { project, event } = await withPlans();
    let doc = loadProject(project.root)!;
    doc.creative_brief = creativeBriefSchema.parse({
      rawRequirement: ('A'.repeat(1000) + '\n').repeat(Math.floor((BYTE_LIMIT - 100000) / 1003)),
    });
    doc.meta.version = 9;
    doc.field_metadata!.scene_graph!.version = 9;
    saveProject(project.root, doc);
    let input = await proposal(event, project.root);
    input.next.nodes[0].summary = '\u0000\n\t"中文\\'.repeat(100);
    const size = prepareSceneGraphStructureEdit(
      project.root,
      retainScenePlanState(loadProject(project.root)!.scene_graph!, input.next),
      input.expectedSource,
      { source: 'user', reason: 'Scene structure change' },
    ).byteLength;
    const target = BYTE_LIMIT - 128;
    expect(size).toBeLessThan(target);
    doc = loadProject(project.root)!;
    doc.creative_brief!.rawRequirement =
      doc.creative_brief!.rawRequirement.slice(0, -1) + 'A'.repeat(target - size) + '\n';
    saveProject(project.root, doc);
    const summary = input.next.nodes[0].summary;
    input = await proposal(event, project.root);
    input.next.nodes[0].summary = summary;
    expect(
      prepareSceneGraphStructureEdit(
        project.root,
        retainScenePlanState(loadProject(project.root)!.scene_graph!, input.next),
        input.expectedSource,
        { source: 'user', reason: 'Scene structure change' },
      ).byteLength,
    ).toBe(target);
    let saves = 0;
    const off = subscribeProjectSaved((p) => {
      if (p === project.root) saves++;
    });
    try {
      const result = await structural(event, project.root, input);
      expect(result).toMatchObject({ ok: true, status: 'committed' });
      expect(bytes(project).byteLength).toBe(target);
      expect(readNativeConsumedFile(project.file).bytes?.equals(bytes(project))).toBe(true);
      const after = loadProject(project.root)!;
      expect(after.meta.version).toBe(10);
      expect(after.field_metadata!.scene_graph!.version).toBe(10);
      expect(saves).toBe(1);
      const current = await read(event, project.root);
      expect(current).toMatchObject({ ok: true });
      if (!result.ok || !current.ok) throw new Error('Expected genuine readable commit');
      expect(current.source).toEqual(result.source);
      expect(current.graph).toEqual(result.graph);
    } finally {
      off();
    }
  });
  it.each(['plan', 'legacy'] as const)(
    'refuses a near-boundary %s write before effects',
    async (mode) => {
      const project = fixture();
      const doc = loadProject(project.root)!;
      doc.creative_brief = creativeBriefSchema.parse({
        rawRequirement: ('A'.repeat(1000) + '\n').repeat(Math.floor((BYTE_LIMIT - 100000) / 1003)),
      });
      const size = prepareProjectSave(project.root, doc).byteLength;
      doc.creative_brief.rawRequirement =
        doc.creative_brief.rawRequirement.slice(0, -1) + 'A'.repeat(BYTE_LIMIT - 128 - size) + '\n';
      saveProject(project.root, doc);
      expect(bytes(project).byteLength).toBe(BYTE_LIMIT - 128);
      const { event } = await author(project.root);
      const before = bytes(project);
      const document = loadProject(project.root)!;
      let saves = 0;
      const off = subscribeProjectSaved((p) => {
        if (p === project.root) saves++;
      });
      try {
        if (mode === 'plan') {
          const request = await change(event, project);
          expect(await invoke('preview', event, request)).toMatchObject({
            ok: true,
            status: 'preview',
          });
          expect(await invoke('commit', event, request)).toMatchObject({
            ok: false,
            code: 'range',
            effect: 'none',
          });
        } else {
          const graph = structuredClone(document.scene_graph!);
          graph.nodes[0].summary = 'x'.repeat(1000);
          await expect(
            handler('field:sync')(event, project.root, 'scene_graph', graph),
          ).rejects.toThrow('readable UTF-8 source limit');
        }
        expect(bytes(project).equals(before)).toBe(true);
        expect(loadProject(project.root)).toEqual(document);
        expect(saves).toBe(0);
        expect(readNativeConsumedFile(project.file).bytes?.equals(before)).toBe(true);
        expect(await read(event, project.root)).toMatchObject({ ok: true });
      } finally {
        off();
      }
    },
  );
  it('prepares without filesystem effects and commits exact bytes only once, including failed attempts', () => {
    const parent = mkdtempSync(path.join(os.tmpdir(), 'prepared-save-'));
    const root = path.join(parent, 'not-created');
    const doc = createEmptyProjectDocument('prepared', 'novel');
    let saves = 0;
    const off = subscribeProjectSaved((p) => {
      if (p === root) saves++;
    });
    try {
      const prepared = prepareProjectSave(root, doc);
      expect(existsSync(root)).toBe(false);
      expect(saves).toBe(0);
      prepared.commit();
      expect(readFileSync(path.join(root, 'project.yaml')).byteLength).toBe(prepared.byteLength);
      expect(saves).toBe(1);
      expect(() => prepared.commit()).toThrow('prepared-expired');
      const before = readFileSync(path.join(root, 'project.yaml'));
      const failed = prepareProjectSave(root, doc);
      controls.failRename = true;
      try {
        expect(() => failed.commit()).toThrow('retained writer failure');
      } finally {
        controls.failRename = false;
      }
      expect(() => failed.commit()).toThrow('prepared-expired');
      expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(before);
      expect(saves).toBe(1);
    } finally {
      off();
    }
  });
  it('uses monotonic CAS across awaits and returns stale no-op on superseded or changed-source commits', async () => {
    const { project, event } = await withPlans();
    const input = await proposal(event, project.root);
    const before = bytes(project);
    const superseded = prepareSceneGraphStructureEdit(
      project.root,
      retainScenePlanState(loadProject(project.root)!.scene_graph!, input.next),
      input.expectedSource,
      { source: 'user', reason: 'superseded' },
    );
    const changed = prepareSceneGraphStructureEdit(
      project.root,
      retainScenePlanState(loadProject(project.root)!.scene_graph!, input.next),
      input.expectedSource,
      { source: 'user', reason: 'changed' },
    );
    await Promise.resolve();
    expect(superseded.commit()).toMatchObject({
      applied: false,
      stale: true,
      resyncRequired: true,
    });
    expect(bytes(project).equals(before)).toBe(true);
    const doc = loadProject(project.root)!;
    doc.meta.name = 'changed source';
    saveProject(project.root, doc);
    const actual = bytes(project);
    expect(changed.commit()).toMatchObject({
      applied: false,
      stale: true,
      resyncRequired: true,
    });
    expect(changed.commit()).toMatchObject({
      applied: false,
      stale: true,
      resyncRequired: true,
    });
    expect(bytes(project)).toEqual(actual);
  });
});
