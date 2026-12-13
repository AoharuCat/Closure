import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>(),
  inspect: vi.fn(),
  capture: vi.fn(),
  resolve: vi.fn(),
  generation: 0,
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>,
    ) => fixture.handlers.set(channel, handler),
  },
}));
vi.mock('../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('../main/runtime/sourceUpdates/sourceUpdateCatalog', () => ({
  inspectSourceUpdateCatalog: fixture.inspect,
}));
import { registerSourceUpdateCatalogIpc } from '../main/ipc/sourceUpdateCatalogIpc';
const work = { namespace: 'project' as const, workId: 'work-a', registryId: '00001' };
const input = { projectPath: '/work', chapterIds: ['one', 'two'] };
function result() {
  return {
    projectPath: '/work',
    work,
    checkedAtMs: 5,
    items: input.chapterIds.map((chapterId) => ({
      chapterId,
      episodeId: `episode-${chapterId}`,
      source: {
        work,
        domain: 'chapter-file' as const,
        sourceId: chapterId,
        clock: 'chapter-file-sha' as const,
        revision: 'a'.repeat(64),
      },
      sourceState: { status: 'current' as const },
      world: { status: 'unverified' as const },
      summary: { status: 'missing' as const },
      index: { status: 'partial' as const, reason: 'pending-embed' },
    })),
  };
}
function event(main = true): IpcMainInvokeEvent {
  const frame = {};
  return {
    senderFrame: main ? frame : {},
    sender: { mainFrame: frame, isDestroyed: () => false },
  } as unknown as IpcMainInvokeEvent;
}
function invoke(raw: unknown = input, sender = event()) {
  return fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.inspect)!(sender, raw);
}
beforeEach(() => {
  vi.resetAllMocks();
  fixture.handlers.clear();
  fixture.generation = 0;
  fixture.capture.mockImplementation(() => {
    const captured = fixture.generation;
    return {
      projectPath: '/work',
      assertCurrent() {
        if (captured !== fixture.generation) throw new Error('scope-changed');
      },
    };
  });
  fixture.resolve.mockResolvedValue(work);
  fixture.inspect.mockResolvedValue(result());
  registerSourceUpdateCatalogIpc({
    captureProject: fixture.capture,
    resolveWork: fixture.resolve,
    inspect: fixture.inspect,
  });
});
describe('source catalog real IPC guard and canonical projection', () => {
  it('registers without reads or native runtime creation and passes the exact bounded scope', async () => {
    expect(fixture.inspect).not.toHaveBeenCalled();
    expect(fixture.capture).not.toHaveBeenCalled();
    expect(await invoke()).toEqual(result());
    expect(fixture.inspect).toHaveBeenCalledExactlyOnceWith(input, work);
  });
  it('rejects a subframe before authorization or producer import', async () => {
    await expect(invoke(input, event(false))).rejects.toThrow('untrusted-frame');
    expect(fixture.capture).not.toHaveBeenCalled();
    expect(fixture.inspect).not.toHaveBeenCalled();
  });
  it.each([
    { chapterIds: [] },
    { chapterIds: Array.from({ length: 33 }, (_, i) => String(i)) },
    { chapterIds: ['one', 'one'] },
    { chapterIds: ['../outside'] },
  ])('rejects invalid selection $chapterIds before authorization', async ({ chapterIds }) => {
    await expect(invoke({ ...input, chapterIds })).rejects.toThrow();
    expect(fixture.capture).not.toHaveBeenCalled();
  });
  it.each(Array.from({ length: 32 }, (_, code) => code))(
    'rejects C0 character %i before authorization or source reads',
    async (code) => {
      await expect(
        invoke({ ...input, chapterIds: [`one${String.fromCharCode(code)}two`] }),
      ).rejects.toThrow();
      expect(fixture.capture).not.toHaveBeenCalled();
      expect(fixture.inspect).not.toHaveBeenCalled();
    },
  );
  it('preserves ordinary Unicode, spaces and emoji chapter identities through the exact reader', async () => {
    const request = { ...input, chapterIds: ['章节 一🌙', 'Chapter 2'] };
    const response = result();
    response.items = response.items.map((row, index) => ({
      ...row,
      chapterId: request.chapterIds[index]!,
      source: { ...row.source, sourceId: request.chapterIds[index]! },
    }));
    fixture.inspect.mockResolvedValueOnce(response);
    expect(await invoke(request)).toEqual(response);
    expect(fixture.inspect).toHaveBeenCalledExactlyOnceWith(request, work);
  });
  it('rejects extra execution/grant fields without invoking any producer', async () => {
    await expect(invoke({ ...input, execution: true })).rejects.toThrow();
    expect(fixture.inspect).not.toHaveBeenCalled();
  });
  it('refuses an absent watched association before source resolution', async () => {
    fixture.capture.mockImplementationOnce(() => {
      throw new Error('unassociated');
    });
    await expect(invoke()).rejects.toThrow('unassociated');
    expect(fixture.resolve).not.toHaveBeenCalled();
  });
  it('latches A→B→A through the first identity await', async () => {
    fixture.resolve.mockImplementationOnce(async () => {
      fixture.generation += 2;
      return work;
    });
    await expect(invoke()).rejects.toThrow('scope-changed');
    expect(fixture.inspect).not.toHaveBeenCalled();
  });
  it('rejects work replacement before producer dispatch', async () => {
    fixture.resolve
      .mockResolvedValueOnce(work)
      .mockResolvedValueOnce({ ...work, workId: 'replacement' });
    await expect(invoke()).rejects.toThrow('work-changed');
    expect(fixture.inspect).not.toHaveBeenCalled();
  });
  it('rejects late association replacement after the real reader settles', async () => {
    fixture.inspect.mockImplementationOnce(async () => {
      fixture.generation += 2;
      return result();
    });
    await expect(invoke()).rejects.toThrow('scope-changed');
    expect(fixture.inspect).toHaveBeenCalledTimes(1);
  });
  it.each(['foreign', 'row-order', 'missing-ref'] as const)(
    'rejects %s response without claiming a source is current',
    async (kind) => {
      const value = result();
      if (kind === 'foreign') value.work = { ...work, workId: 'foreign' };
      if (kind === 'row-order') value.items.reverse();
      if (kind === 'missing-ref') delete (value.items[0] as { source?: unknown }).source;
      fixture.inspect.mockResolvedValueOnce(value);
      await expect(invoke()).rejects.toThrow();
    },
  );
  it('loads only the real source reader when the default pure implementation is used', async () => {
    fixture.handlers.clear();
    registerSourceUpdateCatalogIpc({
      captureProject: fixture.capture,
      resolveWork: fixture.resolve,
    });
    expect(await invoke()).toEqual(result());
    expect(fixture.inspect).toHaveBeenCalledExactlyOnceWith(input, work);
  });
});
