import type { IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_LIFECYCLE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import {
  sourceDetailsInputSchema,
  type SourceRef,
  type SourceRecoveryInventory,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>(),
  authorize: vi.fn(),
  resolveWork: vi.fn(),
  qualify: vi.fn(),
  derived: vi.fn(),
  recovery: vi.fn(),
  lock: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>,
    ) => fixture.handlers.set(channel, handler),
  },
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  authorizedNativeProject: fixture.authorize,
}));
vi.mock('../main/fs/sourceObserver', () => ({
  sourceLifecycleReadPort: { qualifySource: fixture.qualify, qualifyDerived: fixture.derived },
  resolveProjectWorkIdentity: (value: string) => ({
    ok: true,
    identity: fixture.resolveWork(value),
  }),
  buildSourceRecoveryInventory: fixture.recovery,
}));
vi.mock('../main/fs/projectWriteLock', () => ({ withProjectLock: fixture.lock }));
import { registerSourceLifecycleIpc } from '../main/ipc/sourceLifecycleIpc';

const projectPath = 'fixture-project';
const work = { namespace: 'project', workId: 'work-1', registryId: '00001' } as const;
const chapter: SourceRef = {
  work,
  domain: 'chapter-file',
  sourceId: 'chapter-1',
  clock: 'chapter-file-sha',
  revision: 'old-hash',
};
const world: SourceRef = { work, domain: 'world-generation', sourceId: 'episode-1' };
const inventory: SourceRecoveryInventory = {
  projectPath,
  work,
  inspectedAtMs: 100,
  assets: [
    {
      assetClass: 'project-files-git',
      present: true,
      counts: { chapters: 1 },
      rebuildPathway: 'not-rebuildable',
      note: 'Presence does not establish a consistent backup.',
    },
  ],
  scenarioNotes: [],
};

function event(main = true): IpcMainInvokeEvent {
  const mainFrame = {};
  return {
    senderFrame: main ? mainFrame : {},
    sender: { id: 3, mainFrame, isDestroyed: () => false },
  } as unknown as IpcMainInvokeEvent;
}
function invoke(channel: string, input: unknown, sender = event()) {
  const handler = fixture.handlers.get(channel);
  if (!handler) throw new Error('Handler not registered');
  return handler(sender, input);
}

describe('read-only source details and recovery transport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fixture.handlers.clear();
    fixture.resolveWork.mockReturnValue(work);
    fixture.qualify.mockImplementation(async ({ ref }: { ref: SourceRef }) => ({
      status: 'unverified',
      reason: 'no-qualified-observation',
      expected: ref,
      checkedAtMs: 100,
    }));
    fixture.derived.mockImplementation(async ({ product }: { product: SourceRef }) => ({
      product,
      status: 'unverified',
      reason: 'no-qualified-observation',
      checkedAtMs: 100,
      dependencies: [],
    }));
    fixture.recovery.mockResolvedValue(inventory);
    fixture.lock.mockImplementation(async (_path: string, action: () => Promise<unknown>) =>
      action(),
    );
    registerSourceLifecycleIpc({
      sources: { qualifySource: fixture.qualify, qualifyDerived: fixture.derived },
      resolveWork: fixture.resolveWork,
      readRecovery: fixture.recovery,
      withProjectLock: fixture.lock,
    });
  });

  it('registration does not read sources, construct work or acquire a lock', () => {
    expect([...fixture.handlers.keys()].sort()).toEqual(
      Object.values(SOURCE_LIFECYCLE_UI_CHANNELS).sort(),
    );
    expect(fixture.qualify).not.toHaveBeenCalled();
    expect(fixture.resolveWork).not.toHaveBeenCalled();
    expect(fixture.lock).not.toHaveBeenCalled();
  });

  it('default production registration reaches the canonical producer and existing lock', async () => {
    fixture.handlers.clear();
    registerSourceLifecycleIpc();
    expect(fixture.resolveWork).not.toHaveBeenCalled();
    expect(fixture.qualify).not.toHaveBeenCalled();
    await invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] });
    expect(fixture.qualify).toHaveBeenCalledExactlyOnceWith({ projectPath, ref: chapter });
    expect(fixture.lock).toHaveBeenCalledTimes(1);
    await invoke(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, { projectPath });
    expect(fixture.recovery).toHaveBeenCalledExactlyOnceWith(projectPath);
  });

  it('default recovery propagates the producer typed failure without inventing inventory', async () => {
    fixture.handlers.clear();
    registerSourceLifecycleIpc();
    fixture.recovery.mockResolvedValueOnce({
      error: 'work-unregistered',
      message: 'No registered project',
    });
    await expect(invoke(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, { projectPath })).rejects.toThrow(
      'work-unregistered',
    );
  });

  it.each(Object.values(SOURCE_LIFECYCLE_UI_CHANNELS))(
    'rejects child frames before any project access: %s',
    async (channel) => {
      await expect(invoke(channel, { projectPath, refs: [chapter] }, event(false))).rejects.toThrow(
        'untrusted-frame',
      );
      expect(fixture.authorize).not.toHaveBeenCalled();
      expect(fixture.resolveWork).not.toHaveBeenCalled();
    },
  );

  it.each([
    { refs: [] },
    { refs: Array.from({ length: 33 }, () => chapter) },
    { refs: [chapter], grant: true },
  ])('rejects malformed/injected request before read: %j', async (extra) => {
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, ...extra }),
    ).rejects.toThrow();
    expect(fixture.authorize).not.toHaveBeenCalled();
    expect(fixture.qualify).not.toHaveBeenCalled();
  });

  it('rejects an oversized opaque ref and global identity without probing it', async () => {
    expect(
      sourceDetailsInputSchema.safeParse({
        projectPath,
        refs: [{ ...chapter, sourceId: 'x'.repeat(4097) }],
      }).success,
    ).toBe(false);
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, {
        projectPath,
        refs: [{ work: { namespace: 'global' }, domain: 'material', sourceId: 'mat-1' }],
      }),
    ).rejects.toThrow();
    expect(fixture.qualify).not.toHaveBeenCalled();
  });

  it('keeps the exact expected revision and truthful unavailable status', async () => {
    fixture.qualify.mockResolvedValue({
      status: 'unavailable',
      reason: 'source-deleted',
      expected: chapter,
      checkedAtMs: 123,
    });
    const result = await invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, {
      projectPath,
      refs: [chapter],
    });
    expect(result).toMatchObject({
      projectPath,
      work,
      items: [
        {
          expected: chapter,
          qualification: { status: 'unavailable', reason: 'source-deleted', expected: chapter },
        },
      ],
    });
    expect(fixture.qualify).toHaveBeenCalledExactlyOnceWith({ projectPath, ref: chapter });
    expect(fixture.derived).not.toHaveBeenCalled();
    expect(fixture.authorize).toHaveBeenCalledTimes(2);
  });

  it('projects product dependency qualification separately from source observation', async () => {
    const result = await invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, {
      projectPath,
      refs: [world],
    });
    expect(result).toMatchObject({
      items: [
        {
          expected: world,
          qualification: { status: 'unverified' },
          derived: { status: 'unverified', dependencies: [] },
        },
      ],
    });
    expect(fixture.derived).toHaveBeenCalledExactlyOnceWith({ projectPath, product: world });
  });

  it('refuses another registered work before any source read', async () => {
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, {
        projectPath,
        refs: [{ ...chapter, work: { ...work, workId: 'copied-work' } }],
      }),
    ).rejects.toThrow('work-mismatch');
    expect(fixture.qualify).not.toHaveBeenCalled();
  });

  it('propagates authorization and producer failures without a current fallback', async () => {
    fixture.authorize.mockImplementationOnce(() => {
      throw new Error('unassociated');
    });
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] }),
    ).rejects.toThrow('unassociated');
    fixture.qualify.mockRejectedValueOnce(new Error('disk unavailable'));
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] }),
    ).rejects.toThrow('disk unavailable');
  });

  it('refuses work replacement during an asynchronous read', async () => {
    fixture.resolveWork
      .mockReturnValueOnce(work)
      .mockReturnValueOnce({ ...work, workId: 'replacement' });
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] }),
    ).rejects.toThrow('work-changed');
  });

  it('rechecks watched project association before returning a delayed read', async () => {
    fixture.authorize
      .mockImplementationOnce(() => projectPath)
      .mockImplementationOnce(() => {
        throw new Error('project switched');
      });
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] }),
    ).rejects.toThrow('project switched');
  });

  it.each(['expected', 'observed'] as const)(
    'rejects a qualification for a foreign %s',
    async (field) => {
      fixture.qualify.mockResolvedValue({
        status: 'unverified',
        reason: 'no-qualified-observation',
        expected: chapter,
        [field]: { ...chapter, sourceId: 'other-chapter' },
        checkedAtMs: 100,
      });
      await expect(
        invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [chapter] }),
      ).rejects.toThrow();
    },
  );

  it('rejects a product projection from a different episode', async () => {
    fixture.derived.mockResolvedValue({
      product: { ...world, sourceId: 'episode-2' },
      status: 'unverified',
      reason: 'no-qualified-observation',
      checkedAtMs: 100,
      dependencies: [],
    });
    await expect(
      invoke(SOURCE_LIFECYCLE_UI_CHANNELS.details, { projectPath, refs: [world] }),
    ).rejects.toThrow();
  });

  it('returns the original recovery boundaries, without inventing backup success', async () => {
    expect(await invoke(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, { projectPath })).toEqual(inventory);
    expect(fixture.qualify).not.toHaveBeenCalled();
    expect(fixture.derived).not.toHaveBeenCalled();
    expect(fixture.authorize).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...inventory, projectPath: 'other-project' },
    { ...inventory, work: { ...work, workId: 'foreign' } },
    { ...inventory, backupCompleted: true },
  ])('refuses substituted or invented recovery facts', async (result) => {
    fixture.recovery.mockResolvedValue(result);
    await expect(invoke(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, { projectPath })).rejects.toThrow();
  });

  it('refuses recovery if work changes while reading it', async () => {
    fixture.resolveWork
      .mockReturnValueOnce(work)
      .mockReturnValueOnce({ ...work, registryId: '00002' });
    await expect(invoke(SOURCE_LIFECYCLE_UI_CHANNELS.recovery, { projectPath })).rejects.toThrow(
      'recovery-owner-mismatch',
    );
  });
});
