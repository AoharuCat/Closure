import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { SdkNwmApplication } from '../main/graphRag/application';

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  association: undefined as undefined | { sender: unknown; projectDir: string },
  record: undefined as undefined | { path: string },
  project: undefined as undefined | { projectId: string; deletedAt?: string | null },
  build: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) =>
      fixture.handlers.set(channel, handler),
    removeHandler: (channel: string) => fixture.handlers.delete(channel),
  },
}));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectAssociation: () => fixture.association,
}));
vi.mock('../main/db/projectRepository', () => ({
  getProject: () => fixture.project,
  getProjectById: () => fixture.record,
}));
vi.mock('../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('../main/graphRag/nativeAuthority', () => ({
  buildSdkNwmIndex: (input: unknown) => fixture.build(input),
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: (_event: unknown, projectPath: string) => {
    const association = fixture.association;
    return {
      projectPath,
      assertCurrent() {
        if (fixture.association !== association)
          throw new Error('native IPC: project-association-changed');
      },
    };
  },
}));
import { registerSdkNwmIpc } from '../main/ipc/sdkNwmIpc';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';

function setup() {
  const frame = { url: 'file:///closure/index.html' };
  const sender = Object.assign(new EventEmitter(), {
    id: 42,
    mainFrame: frame,
    isDestroyed: () => false,
    getURL: () => frame.url,
    send: vi.fn(),
  });
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const read = vi.fn(() => ({ fixture: 'redacted' }));
  const command = vi.fn(async (_input, guard: () => void) => {
    guard();
    return { ok: true };
  });
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const dispose = registerSdkNwmIpc(
    { read, command, subscribe } as unknown as SdkNwmApplication,
    () => window,
    frame.url,
  );
  fixture.association = { sender, projectDir: path.resolve('synthetic-project') };
  fixture.record = { path: fixture.association.projectDir };
  return { frame, sender, event, read, command, dispose, unsubscribe };
}

describe('SDK/NWM settings IPC trust boundary', () => {
  beforeEach(() => {
    registerShowcaseSenderProjectResolver(null);
    fixture.handlers.clear();
    fixture.association = undefined;
    fixture.record = undefined;
    fixture.project = undefined;
    fixture.build.mockReset();
  });
  it('registers fixed ports and rejects foreign documents and subframes', () => {
    const f = setup();
    expect([...fixture.handlers.keys()]).toEqual([
      'sdk-nwm:read',
      'sdk-nwm:command',
      'sdk-nwm:build-index',
      'sdk-nwm:cancel-index',
    ]);
    expect(fixture.handlers.get('sdk-nwm:read')!(f.event)).toEqual({ fixture: 'redacted' });
    const child = { ...f.event, senderFrame: { url: f.frame.url } };
    expect(() => fixture.handlers.get('sdk-nwm:read')!(child)).toThrow('sdk-nwm/untrusted-sender');
    f.frame.url = 'https://example.invalid/';
    expect(() =>
      fixture.handlers.get('sdk-nwm:command')!(f.event, { action: 'start', projectId: 'a' }),
    ).toThrow('sdk-nwm/untrusted-sender');
    expect(f.command).not.toHaveBeenCalled();
  });
  it('indexes only the associated project and returns a data summary without the source payload', async () => {
    const f = setup(),
      invoke = fixture.handlers.get('sdk-nwm:build-index')!;
    const input = {
      projectId: 'a',
      actionId: 'explicit-index',
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    };
    fixture.build.mockImplementation(async (request) => {
      request.assertCurrent();
      return {
        id: 'g1',
        payload: {
          scopeKey: 'scope',
          viewKey: 'view',
          basis: { private: 'source bytes' },
          projection: { chunks: [{}], entities: [{}, {}], relations: [] },
        },
      };
    });
    await expect(invoke(f.event, { ...input, projectPath: '/forged' })).resolves.toEqual({
      ok: false,
      errorCode: 'invalid-input',
    });
    await expect(invoke(f.event, input)).resolves.toEqual({
      ok: true,
      generationId: 'g1',
      scopeKey: 'scope',
      viewKey: 'view',
      counts: { chunks: 1, entities: 2, relations: 0 },
    });
    expect(fixture.build).toHaveBeenCalledOnce();
    expect(fixture.build.mock.calls[0]![0]).toMatchObject({
      ...input,
      projectPath: fixture.record!.path,
    });
    expect(f.sender.listenerCount('destroyed')).toBe(0);
    fixture.association = { ...fixture.association! };
    expect(fixture.build.mock.calls[0]![0].assertCurrent).toThrow('project-association-changed');
    f.dispose();
  });
  it('cancels only the exact pending action and waits for its build to settle', async () => {
    const f = setup(),
      input = {
        projectId: 'a',
        actionId: 'pending',
        selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      };
    let rejectBuild!: (reason: Error) => void;
    fixture.build.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectBuild = reject;
        }),
    );
    const pending = fixture.handlers.get('sdk-nwm:build-index')!(f.event, input);
    await vi.waitFor(() => expect(fixture.build).toHaveBeenCalledOnce());
    await expect(fixture.handlers.get('sdk-nwm:build-index')!(f.event, input)).resolves.toEqual({
      ok: false,
      errorCode: 'index-in-progress',
    });
    const cancel = fixture.handlers.get('sdk-nwm:cancel-index')!;
    expect(cancel(f.event, { projectId: 'a', actionId: 'different' })).toEqual({
      cancelled: false,
    });
    expect(cancel(f.event, { projectId: 'a', actionId: 'pending' })).toEqual({ cancelled: true });
    expect(fixture.build.mock.calls[0]![0].signal.aborted).toBe(true);
    rejectBuild(new Error('native work joined'));
    await expect(pending).resolves.toEqual({ ok: false, errorCode: 'cancelled' });
    expect(cancel(f.event, { projectId: 'a', actionId: 'pending' })).toEqual({ cancelled: false });
    f.dispose();
  });
  it('validates the DTO and rechecks exact live project registration at command execution', async () => {
    const f = setup(),
      invoke = fixture.handlers.get('sdk-nwm:command')!;
    expect(invoke(f.event, { action: 'execute', command: 'arbitrary' })).toEqual({
      ok: false,
      errorCode: 'invalid-input',
    });
    expect(f.command).not.toHaveBeenCalled();
    await expect(invoke(f.event, { action: 'start', projectId: 'a' })).resolves.toEqual({
      ok: true,
    });
    const guard = f.command.mock.calls[0]![1];
    fixture.association = { ...fixture.association! };
    expect(() => guard()).toThrow('sdk-nwm/project-not-found');
    f.dispose();
    expect(f.unsubscribe).toHaveBeenCalledOnce();
    expect(fixture.handlers.size).toBe(0);
  });
  it('awaits ensureProjectReady for a watched active project and still returns service.read() status', async () => {
    const f = setup();
    const ensureProjectReady = vi.fn(async (_projectId: string) => undefined);
    fixture.project = { projectId: '00042', deletedAt: null };
    f.dispose();
    const dispose = registerSdkNwmIpc(
      {
        read: f.read,
        command: f.command,
        subscribe: vi.fn(() => f.unsubscribe),
        ensureProjectReady,
      } as unknown as SdkNwmApplication,
      () => ({ isDestroyed: () => false, webContents: f.sender }) as unknown as BrowserWindow,
      f.frame.url,
    );
    await expect(fixture.handlers.get('sdk-nwm:read')!(f.event)).resolves.toEqual({
      fixture: 'redacted',
    });
    expect(ensureProjectReady).toHaveBeenCalledWith('00042');
    ensureProjectReady.mockRejectedValueOnce(new Error('transient ready failure'));
    await expect(fixture.handlers.get('sdk-nwm:read')!(f.event)).resolves.toEqual({
      fixture: 'redacted',
    });
    dispose();
  });

  it('blocks 00000 showcase sandbox on sdk-nwm:read (no ensureProjectReady, empty projects) and rejects sdk-nwm:command start/retry', async () => {
    const f = setup();
    f.dispose();
    const showcaseDir = path.resolve('showcase-sandbox', 'magical-girl-rice-shower');
    fixture.association = { sender: f.sender, projectDir: showcaseDir };
    fixture.project = { projectId: '00000', deletedAt: null };
    fixture.record = { path: showcaseDir };
    registerShowcaseSenderProjectResolver((sid) => (sid === f.sender.id ? showcaseDir : undefined));

    const ensureProjectReady = vi.fn(async (_projectId: string) => undefined);
    const read = vi.fn(() => ({
      schemaVersion: 2 as const,
      revision: 'rev-1',
      enabled: true,
      closing: false,
      projects: [
        {
          projectId: '00099',
          phase: 'ready' as const,
          errorCode: null,
          connection: 'not-checked' as const,
          index: 'scope-required' as const,
          embedding: { modelName: 'm', recipeId: 'r', dimension: 128, selectionRevision: 's' },
        },
      ],
    }));
    const command = vi.fn(async () => ({ ok: true as const, status: read() }));
    const dispose = registerSdkNwmIpc(
      {
        read,
        command,
        subscribe: vi.fn(() => f.unsubscribe),
        ensureProjectReady,
      } as unknown as SdkNwmApplication,
      () => ({ isDestroyed: () => false, webContents: f.sender }) as unknown as BrowserWindow,
      f.frame.url,
    );

    const status = await fixture.handlers.get('sdk-nwm:read')!(f.event);
    expect(status).toMatchObject({ schemaVersion: 2, enabled: true, projects: [] });
    expect(ensureProjectReady).not.toHaveBeenCalled();

    expect(() =>
      fixture.handlers.get('sdk-nwm:command')!(f.event, { action: 'start', projectId: '00000' }),
    ).toThrow('showcase-sandbox-readonly');
    expect(() =>
      fixture.handlers.get('sdk-nwm:command')!(f.event, { action: 'retry', projectId: '00000' }),
    ).toThrow('showcase-sandbox-readonly');
    expect(() =>
      fixture.handlers.get('sdk-nwm:command')!(f.event, { action: 'stop', projectId: '00000' }),
    ).toThrow('showcase-sandbox-readonly');
    expect(command).not.toHaveBeenCalled();

    // Global machine setting (`set-enabled`) remains allowed under allow-global-in-sandbox and never leaks other windows' projects.
    const toggleRes = await fixture.handlers.get('sdk-nwm:command')!(f.event, {
      action: 'set-enabled',
      expectedRevision: 'rev-1',
      enabled: false,
    });
    expect(toggleRes).toMatchObject({ ok: true, status: { projects: [] } });
    expect(command).toHaveBeenCalledOnce();
    dispose();
  });

  it('enforces assertSenderBoundToProject on sdk-nwm:read and sdk-nwm:command and scopes read projects to bound window', async () => {
    const f = setup();
    f.dispose();
    const projectADir = path.resolve('project-a');
    const projectBDir = path.resolve('project-b');
    fixture.association = { sender: f.sender, projectDir: projectADir };
    fixture.project = { projectId: '00001', deletedAt: null };
    fixture.record = { path: projectBDir };
    registerShowcaseSenderProjectResolver((sid) => (sid === f.sender.id ? projectADir : undefined));

    const read = vi.fn(() => ({
      schemaVersion: 2 as const,
      revision: 'rev-1',
      enabled: true,
      closing: false,
      projects: [
        {
          projectId: '00001',
          phase: 'ready' as const,
          errorCode: null,
          connection: 'not-checked' as const,
          index: 'scope-required' as const,
          embedding: { modelName: 'm', recipeId: 'r', dimension: 128, selectionRevision: 's' },
        },
        {
          projectId: '00002',
          phase: 'ready' as const,
          errorCode: null,
          connection: 'not-checked' as const,
          index: 'scope-required' as const,
          embedding: { modelName: 'm', recipeId: 'r', dimension: 128, selectionRevision: 's' },
        },
      ],
    }));
    const command = vi.fn(async (_input, guard: () => void) => {
      guard();
      return { ok: true as const, status: read() };
    });
    const dispose = registerSdkNwmIpc(
      { read, command, subscribe: vi.fn(() => f.unsubscribe) } as unknown as SdkNwmApplication,
      () => ({ isDestroyed: () => false, webContents: f.sender }) as unknown as BrowserWindow,
      f.frame.url,
    );

    const statusA = await fixture.handlers.get('sdk-nwm:read')!(f.event);
    expect(statusA.projects.map((p: { projectId: string }) => p.projectId)).toEqual(['00001']);

    expect(() => fixture.handlers.get('sdk-nwm:read')!(f.event, '00002')).toThrow(
      /cross-project access denied/i,
    );
    expect(() =>
      fixture.handlers.get('sdk-nwm:command')!(f.event, { action: 'start', projectId: '00002' }),
    ).toThrow(/cross-project access denied/i);
    expect(command).not.toHaveBeenCalled();
    dispose();
  });
});
