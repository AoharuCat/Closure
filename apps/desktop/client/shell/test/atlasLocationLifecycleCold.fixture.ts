import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { AtlasCommand, SpatialDomain } from '@closure/shared-contracts/atlas';
const transport = vi.hoisted(() => ({
  home: process.env.APPDATA ?? '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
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
      getPath: () => transport.home,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (name: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
          transport.handlers.set(name, handler),
      ),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import {
  closeAllDialogueHosts,
  closeDialogueHostsForProject,
} from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { installAtlasNativeHost } from '../main/atlas/nativeActions';
import { makeFauxModels, NO_RETRY_NO_COMPACTION } from './piDurable/piDurableFixture';
import { rmBestEffort } from './rmBestEffort';

const runtimes = new Set<ClosurePiDurableRuntime>(),
  homes: string[] = [],
  projects = new Set<string>();
afterEach(async () => {
  vi.restoreAllMocks();
  const unwatchFrame = {};
  await transport.handlers.get('project:unwatch')?.({
    sender: { id: 0, mainFrame: unwatchFrame, isDestroyed: () => false },
    senderFrame: unwatchFrame,
  } as unknown as IpcMainInvokeEvent);
  for (const project of projects) await closeDialogueHostsForProject(project);
  projects.clear();
  for (const runtime of runtimes) await runtime.close();
  runtimes.clear();
  closeDb();
  for (const home of homes.splice(0)) rmBestEffort(home);
});
afterAll(() => closeAllDialogueHosts());
export const domain = (title = '常规世界'): SpatialDomain => ({
  domainId: 'world',
  title,
  version: 0,
  geometryKind: 'plane',
  dimension: 2,
  ruleRefs: [],
  capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
});
export async function fixture() {
  transport.home = mkdtempSync(path.join(tmpdir(), 'atlas-native-home-'));
  homes.push(transport.home);
  mkdirSync(path.join(transport.home, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  const root = mkdtempSync(path.join(transport.home, 'project-'));
  allowPath(root);
  projects.add(root);
  const document = createEmptyProjectDocument('Native Atlas', 'novel');
  saveProject(root, document);
  const { projectId } = ensureProject({
    name: document.meta.name,
    type: 'novel',
    path: root,
    localFingerprint: root,
  });
  document.meta.project_id = projectId;
  saveProject(root, document);
  const frame = { url: 'file:///private-atlas/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: 2901,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  registerProjectIpc();
  await transport.handlers.get('project:watch')!(event, root);
  const capture = captureAuthorizedNativeProject(event, root);
  const faux = makeFauxModels();
  const options = {
    dbPath: path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime/pi-durable.sqlite'),
    openMode: 'create' as const,
    ownerId: 'atlas-owner',
    actor: 'atlas-author',
    projectPath: root,
    models: faux.models,
    settings: NO_RETRY_NO_COMPACTION,
  };
  mkdirSync(path.dirname(options.dbPath), { recursive: true });
  let runtime = await openClosurePiDurableRuntime(options);
  runtimes.add(runtime);
  const install = () =>
    installAtlasNativeHost({ runtime, actor: options.actor, projectId, capture });
  let host = install();
  const atlasPath = path.join(root, 'maps/atlas.json');
  return {
    root,
    document,
    projectId,
    capture,
    event,
    sender,
    atlasPath,
    authorId: options.actor,
    get providerCalls() {
      return faux.faux.state.callCount;
    },
    get runtime() {
      return runtime;
    },
    get host() {
      return host;
    },
    command(
      operationId = 'create',
      baseRevision = 0,
      title = '常规世界',
      version: number | null = null,
    ): AtlasCommand {
      return {
        operationId,
        projectId,
        baseRevision,
        actor: { id: options.actor, kind: 'author' },
        intent: 'design_revision',
        preconditions: [{ collection: 'domains', id: 'world', version }],
        deltas: [{ op: 'put', collection: 'domains', id: 'world', value: domain(title) }],
      };
    },
    bytes: () => readFileSync(atlasPath, 'utf8'),
    async cold(phase?: (name: string) => void) {
      phase?.('cold.old.runtime.close.enter');
      await runtime.close();
      phase?.('cold.old.runtime.close.fulfilled');
      runtimes.delete(runtime);
      phase?.('cold.existing.only.open.enter');
      runtime = await openClosurePiDurableRuntime({ ...options, openMode: 'existing-only' });
      phase?.('cold.existing.only.open.fulfilled');
      runtimes.add(runtime);
      phase?.('cold.native.install.enter');
      host = install();
      phase?.('cold.native.install.returned');
    },
  };
}
