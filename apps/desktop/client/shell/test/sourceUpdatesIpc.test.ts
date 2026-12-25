import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  WorkbenchSourceUpdateView,
  WorkbenchSourceUpdateFindResult,
} from '@closure/shared-contracts';
import { SOURCE_UPDATE_UI_CHANNELS } from '@closure/shared-contracts/contracts/channels';
const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>(),
  capture: vi.fn(),
  resolve: vi.fn(),
  ports: vi.fn(),
  generation: 1,
  readAxis: vi.fn<typeof import('../main/db/derivedAxisUsage').readDerivedAxisUsage>(),
  native: {
    prepareNativeSourceUpdate: vi.fn(),
    readNativeSourceUpdate: vi.fn(),
    findNativeSourceUpdates: vi.fn(),
    startNativeSourceUpdate: vi.fn(),
    cancelNativeSourceUpdate: vi.fn(),
    reconcileNativeSourceUpdate: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      name: string,
      handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>,
    ) => fixture.handlers.set(name, handler),
  },
}));
vi.mock('../main/core/nativeProjectAuthority', () => ({
  captureAuthorizedNativeProject: fixture.capture,
}));
vi.mock('../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('../main/fs/sourceObserver', () => ({
  resolveProjectWorkIdentity: (path: string) => ({ ok: true, identity: fixture.resolve(path) }),
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: fixture.native,
}));
vi.mock('../main/db/derivedAxisUsage', () => ({ readDerivedAxisUsage: fixture.readAxis }));
import { registerSourceUpdatesIpc } from '../main/ipc/sourceUpdatesIpc';

const operation = {
  projectPath: '/work',
  sessionId: 'action-session',
  originalRequestId: 'action-session#1',
};
const work = { namespace: 'project' as const, workId: 'work-a', registryId: '00001' };
const hash = 'a'.repeat(64);
const prepare = {
  projectPath: '/work',
  actionId: 'action-1',
  chapterIds: ['chapter-1'],
  stages: ['summary'],
};
const action = { operation, expectedPacketHash: hash };
type NativeKey = Exclude<keyof typeof SOURCE_UPDATE_UI_CHANNELS, 'inspect'>;
const nativeKeys = Object.keys(SOURCE_UPDATE_UI_CHANNELS).filter(
  (key) => key !== 'inspect',
) as NativeKey[];
function view(): WorkbenchSourceUpdateView {
  return {
    operation,
    conversationId: '1',
    submissionId: '1',
    inputEntryId: '1',
    packetHash: hash,
    state: 'prepared',
    facts: [],
    packet: {
      version: 1,
      purpose: 'source-update',
      actionId: prepare.actionId,
      projectPath: '/work',
      work,
      selections: [
        {
          chapterId: 'chapter-1',
          episodeId: 'episode-1',
          episodeIndex: 1,
          rawChapterSha256: hash,
          draftSha256: hash,
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: 'chapter-1',
              clock: 'chapter-file-sha',
              revision: hash,
            },
          ],
        },
      ],
      stages: ['summary'],
      recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
      steps: [],
      models: [],
      budget: null,
      sourceBasisSha256: hash,
      capturedAtMs: 1,
      unavailableStages: [],
    },
  };
}
function found(): WorkbenchSourceUpdateFindResult {
  const v = view();
  return {
    items: [
      {
        operation,
        conversationId: v.conversationId,
        submissionId: v.submissionId,
        inputEntryId: v.inputEntryId,
        packetHash: v.packetHash,
        packet: v.packet,
        state: v.state,
      },
    ],
  };
}
function expectedRead() {
  return {
    ...view(),
    axisUsage: {
      projection: 'native-axis-usage',
      operation,
      chapterId: 'chapter-1',
      packetHash: hash,
      coverage: 'no-axis-steps',
      sourceQualifications: [],
      rows: [],
      unattributedCallKeys: [],
      gaps: [],
    },
  };
}
function event(main = true): IpcMainInvokeEvent {
  const frame = {};
  return {
    senderFrame: main ? frame : {},
    sender: { id: 1, mainFrame: frame, isDestroyed: () => false },
  } as unknown as IpcMainInvokeEvent;
}
function input(key: NativeKey) {
  return key === 'prepare'
    ? prepare
    : key === 'find'
      ? { projectPath: '/work' }
      : key === 'read'
        ? { operation }
        : action;
}
function invoke(key: NativeKey, raw = input(key), sender = event()) {
  return fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS[key])!(sender, raw);
}
beforeEach(() => {
  vi.resetAllMocks();
  fixture.handlers.clear();
  fixture.generation = 1;
  fixture.capture.mockImplementation(() => {
    const generation = fixture.generation;
    return {
      projectPath: '/work',
      assertCurrent() {
        if (fixture.generation !== generation) throw new Error('scope-changed');
      },
    };
  });
  fixture.resolve.mockReturnValue(work);
  fixture.ports.mockReturnValue(fixture.native);
  // Explicit service unit only: this is not native completion/current evidence.
  fixture.readAxis.mockImplementation(async (input, _ports, capture) => {
    input.assertReadScope?.();
    const diagnostic = {
      ...expectedRead().axisUsage,
      projection: 'native-axis-usage' as const,
      coverage: 'no-axis-steps' as const,
    };
    capture?.(() => diagnostic);
    return diagnostic;
  });
  for (const [name, port] of Object.entries(fixture.native))
    port.mockResolvedValue(name === 'findNativeSourceUpdates' ? found() : view());
  registerSourceUpdatesIpc({
    captureProject: fixture.capture,
    resolveWork: fixture.resolve,
    ports: fixture.ports,
  });
});
describe('source-update actual IPC registration boundary', () => {
  it('uses the stable start-only resume contract without opening cancel/reconcile arguments', async () => {
    const resume = { ...action, resumeActionId: 'stable-resume' };
    await fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.start)!(event(), resume);
    expect(fixture.native.startNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith(resume);
    await expect(
      fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.cancel)!(event(), resume),
    ).rejects.toThrow();
    await expect(
      fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.reconcile)!(event(), resume),
    ).rejects.toThrow();
    expect(fixture.native.cancelNativeSourceUpdate).not.toHaveBeenCalled();
    expect(fixture.native.reconcileNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('registers six native ports and one inert catalog reader without constructing a host or reading any source', () => {
    expect([...fixture.handlers.keys()].sort()).toEqual(
      Object.values(SOURCE_UPDATE_UI_CHANNELS).sort(),
    );
    expect(fixture.capture).not.toHaveBeenCalled();
    expect(fixture.resolve).not.toHaveBeenCalled();
    expect(fixture.ports).not.toHaveBeenCalled();
  });
  it.each(nativeKeys)(
    '%s refuses non-main frames before authorization, source reads or ports',
    async (key) => {
      await expect(invoke(key, input(key), event(false))).rejects.toThrow('untrusted-frame');
      expect(fixture.capture).not.toHaveBeenCalled();
      expect(fixture.resolve).not.toHaveBeenCalled();
      expect(fixture.ports).not.toHaveBeenCalled();
    },
  );
  it.each(nativeKeys)(
    '%s reaches only its exact native port after genuine scope checks',
    async (key) => {
      const value = await invoke(key);
      expect(value).toEqual(key === 'find' ? found() : key === 'read' ? expectedRead() : view());
      const method = {
        prepare: 'prepareNativeSourceUpdate',
        read: 'readNativeSourceUpdate',
        find: 'findNativeSourceUpdates',
        start: 'startNativeSourceUpdate',
        cancel: 'cancelNativeSourceUpdate',
        reconcile: 'reconcileNativeSourceUpdate',
      }[key] as keyof typeof fixture.native;
      expect(fixture.native[method]).toHaveBeenCalledExactlyOnceWith(input(key));
      for (const [name, port] of Object.entries(fixture.native))
        if (name !== method) expect(port).not.toHaveBeenCalled();
    },
  );
  it('rejects injected permission/model data before capture', async () => {
    await expect(invoke('prepare', { ...prepare, execution: true } as never)).rejects.toThrow();
    expect(fixture.capture).not.toHaveBeenCalled();
  });
  it('a foreign or missing association cannot load native capabilities', async () => {
    fixture.capture.mockImplementationOnce(() => {
      throw new Error('project-unassociated');
    });
    await expect(invoke('read')).rejects.toThrow('project-unassociated');
    expect(fixture.resolve).not.toHaveBeenCalled();
    expect(fixture.ports).not.toHaveBeenCalled();
  });
  it('invalidates A→B→A while capabilities load, even when the project path returns', async () => {
    fixture.ports.mockImplementationOnce(async () => {
      fixture.generation += 2;
      return fixture.native;
    });
    await expect(invoke('prepare')).rejects.toThrow('scope-changed');
    expect(fixture.native.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('rejects work replacement before native dispatch', async () => {
    fixture.resolve
      .mockReturnValueOnce(work)
      .mockReturnValueOnce({ ...work, workId: 'replacement' });
    await expect(invoke('prepare')).rejects.toThrow('work-changed');
    expect(fixture.native.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('an unavailable native method refuses without an alternative model or action', async () => {
    fixture.ports.mockReturnValueOnce({});
    await expect(invoke('start')).rejects.toThrow('host-unavailable');
    expect(fixture.native.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('retains an uncertain dispatched failure without retry or a new preparation', async () => {
    fixture.native.startNativeSourceUpdate.mockRejectedValueOnce(
      new Error('effect-result-unknown'),
    );
    await expect(invoke('start')).rejects.toThrow('effect-result-unknown');
    expect(fixture.native.startNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(fixture.native.prepareNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it.each(['operation', 'hash', 'work'] as const)(
    'rejects a foreign %s in returned native facts',
    async (kind) => {
      const value = view();
      if (kind === 'operation') value.operation = { ...operation, sessionId: 'foreign' };
      if (kind === 'hash') value.packetHash = 'b'.repeat(64);
      if (kind === 'work') {
        value.packet.work = { ...work, workId: 'foreign' };
        value.packet.selections[0]!.sourceRefs[0]!.work = value.packet.work;
      }
      fixture.native.startNativeSourceUpdate.mockResolvedValueOnce(value);
      await expect(invoke('start')).rejects.toThrow();
    },
  );
  it('a project change after dispatch rejects the old reply without replay', async () => {
    fixture.native.startNativeSourceUpdate.mockImplementationOnce(async () => {
      fixture.generation++;
      return view();
    });
    await expect(invoke('start')).rejects.toThrow('scope-changed');
    expect(fixture.native.startNativeSourceUpdate).toHaveBeenCalledTimes(1);
  });
  it('production default composition is lazy and delegates reads to the native readonly port', async () => {
    fixture.handlers.clear();
    registerSourceUpdatesIpc();
    expect(fixture.capture).not.toHaveBeenCalled();
    expect(fixture.resolve).not.toHaveBeenCalled();
    expect(await invoke('read')).toEqual(expectedRead());
    expect(fixture.native.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({ operation });
    expect(fixture.native.prepareNativeSourceUpdate).not.toHaveBeenCalled();
    expect(fixture.native.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('read attaches a typed diagnostic for the default original selected chapter', async () => {
    expect(await invoke('read')).toEqual(expectedRead());
    expect(fixture.readAxis).toHaveBeenCalledOnce();
    expect(fixture.readAxis.mock.calls[0][0]).toMatchObject({
      projectId: '00001',
      operation,
      chapterId: 'chapter-1',
      expectedWork: work,
      expectedNativeView: view(),
      assertReadScope: expect.any(Function),
    });
    expect(fixture.native.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('read selector is not forwarded into the native operation contract', async () => {
    const raw = { operation, axisChapterId: 'chapter-1', limit: 1 };
    await fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.read)!(event(), raw);
    expect(fixture.native.readNativeSourceUpdate).toHaveBeenCalledExactlyOnceWith({
      operation,
      limit: 1,
    });
    expect(fixture.readAxis.mock.calls[0][0].chapterId).toBe('chapter-1');
  });
  it('foreign chapter selection cannot call accounting or completion readers', async () => {
    await expect(
      fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.read)!(event(), {
        operation,
        axisChapterId: 'foreign',
      }),
    ).rejects.toThrow('axis-chapter-not-selected');
    expect(fixture.readAxis).not.toHaveBeenCalled();
  });
  it('read rejects caller-supplied completion or usage before project association', async () => {
    await expect(
      fixture.handlers.get(SOURCE_UPDATE_UI_CHANNELS.read)!(event(), {
        operation,
        axisUsage: expectedRead().axisUsage,
      }),
    ).rejects.toThrow();
    expect(fixture.capture).not.toHaveBeenCalled();
    expect(fixture.readAxis).not.toHaveBeenCalled();
  });
  it('association replacement during diagnostics discards the reply without replay', async () => {
    const actual = fixture.readAxis.getMockImplementation()!;
    fixture.readAxis.mockImplementationOnce(async (...args) => {
      const value = await actual(...args);
      fixture.generation++;
      return value;
    });
    await expect(invoke('read')).rejects.toThrow('scope-changed');
    expect(fixture.native.readNativeSourceUpdate).toHaveBeenCalledTimes(1);
    expect(fixture.readAxis).toHaveBeenCalledTimes(1);
    expect(fixture.native.startNativeSourceUpdate).not.toHaveBeenCalled();
  });
  it('read requires the specific final source check rather than silently dropping it', async () => {
    fixture.readAxis.mockImplementationOnce(async () => ({
      ...expectedRead().axisUsage,
      projection: 'native-axis-usage',
      coverage: 'no-axis-steps',
    }));
    await expect(invoke('read')).rejects.toThrow('axis-finalizer-unavailable');
  });
  it('read executes the captured final check after its last await', async () => {
    fixture.readAxis.mockImplementationOnce(async (_input, _ports, capture) => {
      const diagnostic = {
        ...expectedRead().axisUsage,
        projection: 'native-axis-usage' as const,
        coverage: 'no-axis-steps' as const,
      };
      capture?.(() => {
        throw new Error('actual-final-source-changed');
      });
      return diagnostic;
    });
    await expect(invoke('read')).rejects.toThrow('actual-final-source-changed');
    expect(fixture.readAxis).toHaveBeenCalledOnce();
  });
});
