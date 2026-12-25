/** Real IPC orchestration and file leaves in fresh owned fixtures; Electron,
 * project registry, raster codec and DB are explicit leaves, never live services. */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  ImageStudioRequest,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => Promise<StudioWireResult>>(),
  association: undefined as unknown,
  activeRoot: '',
  roots: new Set<string>(),
  docs: new Map<string, any>(),
  assets: new Map<string, any[]>(),
  failIndex: false,
  failImageWrite: false,
  failUseWrite: false,
  newerCover: false,
  gate: Promise.resolve(),
  notifications: vi.fn(),
  projectSaves: vi.fn(),
}));
vi.mock('node:fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...fs,
    writeFileSync: ((file: any, data: any, options: any) => {
      if (h.failImageWrite && typeof file === 'number' && Buffer.isBuffer(data)) {
        fs.writeFileSync(file, data.subarray(0, 5));
        throw new Error('fixture-partial-image-write');
      }
      return fs.writeFileSync(file, data, options);
    }) as typeof fs.writeFileSync,
  };
});
vi.mock('@closure/shared-contracts/fs/atomicWrite', async () => {
  const actual = await vi.importActual<typeof import('@closure/shared-contracts/fs/atomicWrite')>(
    '@closure/shared-contracts/fs/atomicWrite',
  );
  return {
    ...actual,
    atomicWriteFileSync(file: string, content: string, encoding: any) {
      if (h.failUseWrite && JSON.parse(content).uses.length)
        throw new Error('fixture-use-write-failed');
      return actual.atomicWriteFileSync(file, content, encoding);
    },
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: any) => h.handlers.set(name, fn) },
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => {
      let offset = 8;
      const chunks: Buffer[] = [];
      while (offset < bytes.length) {
        const length = bytes.readUInt32BE(offset);
        if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT')
          chunks.push(bytes.subarray(offset + 8, offset + 8 + length));
        offset += length + 12;
      }
      expect(inflateSync(Buffer.concat(chunks))).toEqual(Buffer.from([0, 255, 0, 0, 255]));
      return { isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) };
    },
  },
  net: { fetch: vi.fn() },
}));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => h.activeRoot,
  getSenderWatchedProjectAssociation: () => h.association,
}));
vi.mock('../main/core/pathGuard', () => ({
  assertSafePath(root: string) {
    if (!h.roots.has(root)) throw new Error('unapproved fixture root');
  },
  assertWithinProject(root: string, file: string) {
    const rel = path.relative(root, file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('outside fixture root');
  },
}));
vi.mock('../main/ipc/projectIdentity', () => ({
  loadVerifiedProjectDocument: async (root: string) => ({ document: h.docs.get(root) }),
}));
vi.mock('../main/db/projectRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/projectRepository')>()),
  getProject: (root: string) =>
    h.docs.has(root) ? { projectId: root.endsWith('b') ? '00002' : '00001' } : undefined,
}));
vi.mock('../main/db/assetRepository', () => ({
  listAssets: (id: string) => h.assets.get(id) ?? [],
  upsertAsset: (input: any) => {
    if (h.failIndex) throw new Error('fixture-index-failed');
    h.assets.set(input.projectId, [...(h.assets.get(input.projectId) ?? []), input]);
  },
}));
vi.mock('../main/fs/projectWriteLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/fs/projectWriteLock')>()),
  withProjectLock: async (_root: string, fn: () => Promise<unknown>) => {
    await h.gate;
    return fn();
  },
}));
vi.mock('../main/core/toolNotify', () => ({
  notifyUI: (event: unknown) => h.notifications(event),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../main/sync', () => ({
  saveProject: (root: string, value: unknown) => {
    h.projectSaves(root, value);
    h.docs.set(root, value);
    if (h.newerCover) {
      h.newerCover = false;
      const next = structuredClone(value) as any;
      next.meta.version++;
      next.meta.cover_image = 'assets/newer-cover.png';
      h.docs.set(root, next);
    }
  },
}));
vi.mock('../main/fs/sourceObserver', () => ({ reportProjectDocumentSaved: vi.fn() }));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  captureNativeOperationForAuthor: vi.fn(),
  ensureImageOperationApiForProject: vi.fn(),
  heldImageOperationApiForProject: vi.fn(),
}));
vi.mock('../main/imageStudio/imageOperationTarget', () => ({
  prepareImageOperationTarget: vi.fn(),
  resolveImageOperationTarget: vi.fn(),
}));
import { registerImageStudioIpc } from '../main/ipc/imageStudioIpc';
import { studioMediaUrl } from '../../ui/src/features/editor/visualAssets/studio/studioMediaUrl';
import { resolveClosureFilePath } from '../main/orisonFileProtocol';

let event: any, rootA: string, rootB: string;
const fixturePng = () =>
  readFileSync(path.resolve(import.meta.dirname, 'fixtures/image-studio-import.png'));
async function request(input: ImageStudioRequest, caller = event) {
  return h.handlers.get('image-studio:request')!(caller, input);
}
async function open(root = rootA) {
  const result = await request({ action: 'open', projectDir: root, documentId: randomUUID() });
  if (!result.ok) throw new Error(result.error.message);
  return result.view;
}
beforeEach(() => {
  const parent = mkdtempSync(
    path.join(process.env.IMAGE_HOST_TEST_ROOT || require('node:os').tmpdir(), 'native-'),
  );
  rootA = path.join(parent, 'a');
  rootB = path.join(parent, 'b');
  mkdirSync(rootA);
  mkdirSync(rootB);
  h.roots = new Set([rootA, rootB]);
  h.docs.clear();
  h.assets.clear();
  h.failIndex = false;
  h.failImageWrite = false;
  h.failUseWrite = false;
  h.newerCover = false;
  h.gate = Promise.resolve();
  h.notifications.mockClear();
  h.projectSaves.mockClear();
  for (const root of [rootA, rootB])
    h.docs.set(root, { meta: { id: randomUUID(), version: 1, name: 'Fixture' } });
  const sender = {
    id: Math.floor(Math.random() * 1000000),
    isDestroyed: () => false,
    mainFrame: {},
    once: vi.fn(),
  };
  event = { sender, senderFrame: sender.mainFrame };
  h.association = { sender };
  h.activeRoot = rootA;
  registerImageStudioIpc();
});
describe('native image Studio boundary', () => {
  it('round-trips encoded host and legacy media paths through the actual native consumer without wider authority', () => {
    for (const relative of ['assets/images/a#100%.png', 'temp/images/generation/old#%20.png']) {
      const project = rootA + '#100%25',
        expected = path.join(project, relative);
      h.roots.add(expected);
      const url = studioMediaUrl(project, relative);
      expect(new URL(url).hash).toBe('');
      expect(url).toContain('%23');
      expect(url).toContain('%25');
      expect(resolveClosureFilePath(url)).toBe(expected);
    }
    expect(() => resolveClosureFilePath(studioMediaUrl(rootB, '../not-approved.png'))).toThrow(
      'unapproved',
    );
  });
  it('keeps privateProfile first in main index and the configured bootstrap entry ahead of business imports', () => {
    const source = readFileSync(path.resolve(import.meta.dirname, '../main/index.ts'), 'utf8');
    expect(source.match(/^import .*$/m)![0]).toContain("from './bootstrap/privateProfile'");
    const entry = readFileSync(
      path.resolve(import.meta.dirname, '../main/bootstrapEntry.ts'),
      'utf8',
    );
    expect(entry.indexOf("import './bootstrap/privateProfile'")).toBeLessThan(
      entry.indexOf("import('./index')"),
    );
  });
  it('removes only its incomplete sibling after a partial image write and retries with the original media identity', async () => {
    const a = await open();
    h.failImageWrite = true;
    const input = {
      action: 'import',
      projectDir: rootA,
      binding: a.binding,
      bytes: fixturePng(),
      sourceName: 'partial.png',
    } as const;
    expect((await request(input)).ok).toBe(false);
    const failed = JSON.parse(
      readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8'),
    );
    expect(failed.media[0].stage).toBe('received');
    expect(existsSync(path.join(rootA, failed.media[0].relativePath))).toBe(false);
    h.failImageWrite = false;
    const retried = await request(input);
    if (!retried.ok) throw new Error(retried.error.message);
    expect(retried.view.media[0].assetId).toBe(failed.media[0].assetId);
    expect(readFileSync(path.join(rootA, failed.media[0].relativePath))).toEqual(fixturePng());
    // An unrelated final file with the same identity path is still refused.
    writeFileSync(path.join(rootA, failed.media[0].relativePath), 'unrelated conflict');
    const disk = JSON.parse(readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8'));
    disk.media[0].stage = 'received';
    writeFileSync(path.join(rootA, 'assets/studio/workbench.json'), JSON.stringify(disk));
    expect((await request(input)).ok).toBe(false);
    expect(readFileSync(path.join(rootA, failed.media[0].relativePath), 'utf8')).toBe(
      'unrelated conflict',
    );
  });
  it('compensates a cover save after Studio-use persistence failure and retries only with refreshed revisions', async () => {
    const a = await open(),
      imported = await request({
        action: 'import',
        projectDir: rootA,
        binding: a.binding,
        bytes: fixturePng(),
        sourceName: 'cover.png',
      });
    if (!imported.ok) throw new Error(imported.error.message);
    const input = {
      action: 'bind',
      projectDir: rootA,
      binding: a.binding,
      assetId: imported.view.media[0].assetId,
      target: { kind: 'project-cover', subjectId: a.binding.closureProjectId, slot: 'cover' },
      expectedRevision: imported.view.revision,
      expectedProjectRevision: 1,
    } as const;
    h.failUseWrite = true;
    const failed = await request(input);
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error('expected failure');
    expect(failed.error.partial).toBe('cover-restored');
    expect(h.docs.get(rootA).meta.cover_image).toBeUndefined();
    expect(failed.recovery?.projectRevision).toBe(3);
    expect(failed.recovery?.uses).toEqual([]);
    h.failUseWrite = false;
    expect((await request(input)).ok).toBe(false);
    const repaired = await request({
      ...input,
      expectedProjectRevision: failed.recovery!.projectRevision!,
    });
    expect(repaired.ok).toBe(true);
    expect(
      JSON.parse(readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8')).uses,
    ).toHaveLength(1);
  });
  it('does not compensate over a newer canonical cover after a Studio-use failure', async () => {
    const a = await open(),
      imported = await request({
        action: 'import',
        projectDir: rootA,
        binding: a.binding,
        bytes: fixturePng(),
        sourceName: 'cover.png',
      });
    if (!imported.ok) throw new Error(imported.error.message);
    const input = {
      action: 'bind',
      projectDir: rootA,
      binding: a.binding,
      assetId: imported.view.media[0].assetId,
      target: { kind: 'project-cover', subjectId: a.binding.closureProjectId, slot: 'cover' },
      expectedRevision: imported.view.revision,
      expectedProjectRevision: 1,
    } as const;
    h.failUseWrite = true;
    h.newerCover = true;
    const failed = await request(input);
    if (failed.ok) throw new Error('expected failure');
    expect(failed.error.partial).toBe('cover-changed');
    expect(failed.recovery?.projectCover).toBe('assets/newer-cover.png');
    h.failUseWrite = false;
    expect((await request(input)).ok).toBe(false);
    expect(h.docs.get(rootA).meta.cover_image).toBe('assets/newer-cover.png');
    expect(readFileSync(path.join(rootA, imported.view.media[0].relativePath))).toEqual(
      fixturePng(),
    );
  });

  it('opens effect-free and refuses subframes or a replaced project association before local effects', async () => {
    await open();
    expect(existsSync(path.join(rootA, 'assets'))).toBe(false);
    const subframe = await request(
      { action: 'open', projectDir: rootA, documentId: randomUUID() },
      { ...event, senderFrame: {} },
    );
    expect(subframe.ok).toBe(false);
    let release!: () => void;
    h.gate = new Promise((resolve) => {
      release = resolve;
    });
    const pending = request({ action: 'open', projectDir: rootA, documentId: randomUUID() });
    h.association = { sender: event.sender };
    h.activeRoot = rootB;
    release();
    expect((await pending).ok).toBe(false);
    expect(existsSync(path.join(rootA, 'assets'))).toBe(false);
  });
  it('imports into ordinary managed media, preserves legacy files and resumes a failed index without rewriting bytes', async () => {
    const view = await open(),
      old = path.join(rootA, 'temp/images/generation');
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, 'old.png'), fixturePng());
    h.failIndex = true;
    const input = {
      action: 'import',
      projectDir: rootA,
      binding: view.binding,
      bytes: fixturePng(),
      sourceName: '../fixture.png',
    } as const;
    expect((await request(input)).ok).toBe(false);
    const failed = JSON.parse(
      readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8'),
    );
    expect(failed.media[0].stage).toBe('imported');
    expect(failed.media[0].error).toBe('fixture-index-failed');
    const file = path.join(rootA, failed.media[0].relativePath),
      identity = statSync(file).ino;
    h.failIndex = false;
    const recovered = await request(input);
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) throw new Error('expected recovered media');
    expect(recovered.view.media[0].assetId).toBe(failed.media[0].assetId);
    expect(statSync(file).ino).toBe(identity);
    expect(h.assets.get('00001')).toHaveLength(1);
    expect(readFileSync(path.join(old, 'old.png'))).toEqual(fixturePng());
    expect(h.notifications).toHaveBeenCalledExactlyOnceWith({
      type: 'image:created',
      projectPath: rootA,
      paths: [failed.media[0].relativePath],
    });
  });
  it('binds a real project cover through the existing project writer with both media and project CAS', async () => {
    const opened = await open();
    const imported = await request({
      action: 'import',
      projectDir: rootA,
      binding: opened.binding,
      bytes: fixturePng(),
      sourceName: 'fixture.png',
    });
    if (!imported.ok) throw new Error(imported.error.message);
    const input = {
      action: 'bind',
      projectDir: rootA,
      binding: opened.binding,
      assetId: imported.view.media[0].assetId,
      target: { kind: 'project-cover', subjectId: opened.binding.closureProjectId, slot: 'cover' },
      expectedRevision: imported.view.revision,
      expectedProjectRevision: imported.view.projectRevision!,
    } as const;
    expect((await request({ ...input, expectedProjectRevision: 0 })).ok).toBe(false);
    expect(h.projectSaves).not.toHaveBeenCalled();
    const result = await request(input);
    expect(result.ok).toBe(true);
    expect(h.docs.get(rootA).meta.cover_image).toBe(imported.view.media[0].relativePath);
    expect(h.projectSaves).toHaveBeenCalledTimes(1);
    expect((await request(input)).ok).toBe(false);
  });
  it('allows only the original upstream draft handoff after switching projects and refuses old media commands', async () => {
    const a = await open();
    const created = await request({
      action: 'command',
      projectDir: rootA,
      binding: a.binding,
      name: 'workbench.new',
      input: { name: 'A work' },
    });
    if (!created.ok) throw new Error(created.error.message);
    const base = structuredClone(created.view.workbench) as any,
      next = structuredClone(base);
    next.tabs[0].project.prompt_structure.base_prompt_raw = 'retained A draft';
    h.activeRoot = rootB;
    h.association = { sender: event.sender };
    await open(rootB);
    expect(
      (
        await request({
          action: 'import',
          projectDir: rootA,
          binding: a.binding,
          bytes: fixturePng(),
          sourceName: 'late.png',
        })
      ).ok,
    ).toBe(false);
    const handoff = await request({
      action: 'draft-handoff',
      projectDir: rootA,
      binding: a.binding,
      base,
      next,
    });
    expect(handoff.ok).toBe(true);
    const saved = JSON.parse(
      readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8'),
    );
    expect(saved.workbench.tabs[0].project.metadata.prompt_raw).toBe('retained A draft');
    expect(existsSync(path.join(rootB, 'assets/studio/workbench.json'))).toBe(false);
    await request({ action: 'close', projectDir: rootA, binding: a.binding });
    expect(
      (
        await request({
          action: 'draft-handoff',
          projectDir: rootA,
          binding: a.binding,
          base,
          next,
        })
      ).ok,
    ).toBe(false);
  });
  it('freezes supplied source revision, H/T/POV and media roles without replacing a manual prompt', async () => {
    const first = await open();
    const imported = await request({
      action: 'import',
      projectDir: rootA,
      binding: first.binding,
      bytes: fixturePng(),
      sourceName: 'ref.png',
    });
    if (!imported.ok) throw new Error(imported.error.message);
    const context = {
      novelId: first.binding.closureProjectId,
      sourceId: 'project.yaml:meta',
      expectedSourceRevision: '1',
      horizon: 'H2',
      storyTime: 'T3',
      viewpoint: 'POV-A',
      referenceRoles: [
        {
          assetId: imported.view.media[0].assetId,
          version: 1,
          role: 'identity',
          use: 'generation',
        },
      ],
      returnTarget: { kind: 'image_gen' },
    } as const;
    // Mutable arrays reflect the actual serialized boundary, rather than readonly fixture aliases.
    const input = { ...context, referenceRoles: [...context.referenceRoles] };
    expect(
      (
        await request({
          action: 'open',
          projectDir: rootA,
          documentId: randomUUID(),
          context: { ...input, expectedSourceRevision: '0' },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await request({
          action: 'open',
          projectDir: rootA,
          documentId: randomUUID(),
          context: { ...input, sourceId: 'asset-card:missing' },
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await request({
          action: 'open',
          projectDir: rootA,
          documentId: randomUUID(),
          context: { ...input, referenceRoles: [{ ...input.referenceRoles[0], version: 9 }] },
        })
      ).ok,
    ).toBe(false);
    const opened = await request({
      action: 'open',
      projectDir: rootA,
      documentId: randomUUID(),
      context: input,
    });
    if (!opened.ok) throw new Error(opened.error.message);
    expect(opened.view.context).toMatchObject({
      horizon: 'H2',
      storyTime: 'T3',
      viewpoint: 'POV-A',
      sourceRevision: '1',
      prepared: true,
      inputsSent: false,
    });
    expect(opened.view.context!.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    const created = await request({
      action: 'command',
      projectDir: rootA,
      binding: opened.view.binding,
      name: 'workbench.new',
      input: {},
    });
    if (!created.ok) throw new Error(created.error.message);
    const base = structuredClone(created.view.workbench) as any,
      next = structuredClone(base);
    next.tabs[0].project.prompt_structure.base_prompt_raw = 'manual author draft';
    const committed = await request({
      action: 'draft-handoff',
      projectDir: rootA,
      binding: opened.view.binding,
      base,
      next,
    });
    expect(committed.ok).toBe(true);
    h.docs.get(rootA).meta.version = 2;
    const stale = await request({
      action: 'read',
      projectDir: rootA,
      binding: opened.view.binding,
    });
    expect(stale.ok && stale.view.contextStale).toBe(true);
    const reopened = await open();
    expect((reopened.workbench as any).tabs[0].project.metadata.prompt_raw).toBe(
      'manual author draft',
    );
    const saved = JSON.parse(
      readFileSync(path.join(rootA, 'assets/studio/workbench.json'), 'utf8'),
    );
    expect(saved.tabContexts[base.tabs[0].id].sourceRevision).toBe('1');
    expect(saved.tabContexts[base.tabs[0].id].referenceRoles[0].assetId).toBe(
      imported.view.media[0].assetId,
    );
  });
  it('cannot turn a data-carrier field or unknown generation command into another operation', async () => {
    const a = await open();
    const result = await request({
      action: 'command',
      projectDir: rootA,
      binding: a.binding,
      name: 'generate.retry',
      input: { id: 'unknown' },
    });
    expect(result.ok).toBe(false);
    expect(h.notifications).not.toHaveBeenCalled();
    expect(h.projectSaves).not.toHaveBeenCalled();
    expect(existsSync(path.join(rootA, 'assets'))).toBe(false);
    expect((await request({ action: 'read', projectDir: rootB, binding: a.binding })).ok).toBe(
      false,
    );
  });
});
