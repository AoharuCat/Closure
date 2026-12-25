import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EmbeddingSettingsDesktopApi,
  EmbeddingSettingsStatus,
} from '@closure/shared-contracts';
import {
  useLocalEmbeddingStore,
  type LocalEmbeddingState as LocalEmbeddingSlice,
} from '../src/shared/store/localEmbeddingStore';
import { embeddingStatus } from './localEmbeddingFixtures';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let bridge: EmbeddingSettingsDesktopApi;
let store: typeof useLocalEmbeddingStore;
const makeStore = () => {
  useLocalEmbeddingStore.setState({
    localEmbeddingStatus: null,
    localEmbeddingReading: false,
    localEmbeddingAction: null,
    localEmbeddingError: null,
  });
  return useLocalEmbeddingStore;
};
beforeEach(() => {
  bridge = {
    read: vi.fn(async () => embeddingStatus()),
    command: vi.fn(async () => ({ ok: true as const, status: embeddingStatus() })),
    onChanged: vi.fn(() => vi.fn()),
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        ...(bridge?.read !== undefined ? { embeddingRead: bridge.read } : {}),
        ...(bridge?.command !== undefined ? { embeddingCommand: bridge.command } : {}),
        ...(bridge?.readGlobalBudget !== undefined
          ? { embeddingReadGlobalBudget: bridge.readGlobalBudget }
          : {}),
        ...(bridge?.updateGlobalBudget !== undefined
          ? { embeddingUpdateGlobalBudget: bridge.updateGlobalBudget }
          : {}),
        ...(bridge?.onChanged !== undefined ? { embeddingOnChanged: bridge.onChanged } : {}),
      },
    },
  });
  store = makeStore();
});

describe('local embedding settings lifecycle', () => {
  it('download is file-only and never issues load or changes the backend', async () => {
    const status = embeddingStatus();
    store.setState({ localEmbeddingStatus: status });
    const downloaded = {
      ...status,
      artifacts: { ...status.artifacts, phase: 'downloaded' as const, verifiedFiles: 12 },
    };
    vi.mocked(bridge.command).mockResolvedValue({ ok: true, status: downloaded });
    await store.getState().runLocalEmbeddingCommand('download');
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith({
      action: 'download',
      catalogId: status.catalog.id,
      selectionRevision: 'selection-1',
    });
    expect(store.getState().localEmbeddingStatus).toEqual(downloaded);
    expect(store.getState().localEmbeddingStatus?.backend).toBe('remote');
    expect(store.getState().localEmbeddingStatus?.runtime.phase).toBe('unloaded');
  });
  it('cancels only the observed download operation while a download command is pending', async () => {
    const pending = deferred<Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>>();
    const status = embeddingStatus();
    store.setState({ localEmbeddingStatus: status });
    vi.mocked(bridge.command).mockReturnValueOnce(pending.promise);
    const download = store.getState().runLocalEmbeddingCommand('download');
    const downloading = {
      ...status,
      artifacts: {
        ...status.artifacts,
        phase: 'downloading' as const,
        operationId: 'owned-download-7',
      },
    };
    store.setState({ localEmbeddingStatus: downloading });
    await store.getState().runLocalEmbeddingCommand('cancel-download');
    expect(bridge.command).toHaveBeenLastCalledWith({
      action: 'cancel-download',
      catalogId: status.catalog.id,
      selectionRevision: status.selectionRevision,
      operationId: 'owned-download-7',
    });
    pending.resolve({ ok: true, status: downloading });
    await download;
    expect(store.getState().localEmbeddingStatus?.artifacts.phase).toBe('missing');
  });
  it('push supersedes an older read and listener cleanup removes only this subscription', async () => {
    const pending = deferred<EmbeddingSettingsStatus>();
    const unsubscribe = vi.fn();
    let changed!: (status: EmbeddingSettingsStatus) => void;
    vi.mocked(bridge.read).mockReturnValueOnce(pending.promise);
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return unsubscribe;
    });
    const stop = store.getState().watchLocalEmbedding();
    const newer = embeddingStatus({
      runtime: { phase: 'ready', errorCode: null },
      vectorAdmission: true,
    });
    changed(newer);
    pending.resolve(embeddingStatus());
    await pending.promise;
    await Promise.resolve();
    expect(store.getState().localEmbeddingStatus).toBe(newer);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    changed(embeddingStatus());
    expect(store.getState().localEmbeddingStatus).toBe(newer);
  });
  it('typed failure keeps the authoritative status and surfaces the error', async () => {
    const status = embeddingStatus();
    store.setState({ localEmbeddingStatus: status });
    vi.mocked(bridge.command).mockResolvedValue({ ok: false, error: 'runtime-busy', status });
    await store.getState().runLocalEmbeddingCommand('unload');
    expect(store.getState().localEmbeddingStatus).toBe(status);
    expect(store.getState().localEmbeddingError).toBe('runtime-busy');
    expect(store.getState().localEmbeddingAction).toBeNull();
  });
  it('missing transport stays unknown and reports failure rather than fabricating readiness', async () => {
    Object.assign(window, { closureDesktop: {} });
    await store.getState().readLocalEmbedding();
    expect(store.getState().localEmbeddingStatus).toBeNull();
    expect(store.getState().localEmbeddingError).toContain('unavailable');
  });
});

it('does not poll steady-state ready runtime when idle, refreshes on focus, and polls only active jobs until settled', async () => {
  vi.useFakeTimers();
  try {
    const ready = embeddingStatus({
      runtime: { phase: 'ready', errorCode: null },
      vectorAdmission: true,
    });
    vi.mocked(bridge.read).mockResolvedValue(ready);
    const stop = store.getState().watchLocalEmbedding();
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.read).toHaveBeenCalledTimes(1);
    // Steady-state idle/ready must NOT trigger background 2s polling.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bridge.read).toHaveBeenCalledTimes(1);

    // Returning window focus refreshes ready status and observes worker failure.
    const failed = {
      ...ready,
      runtime: { phase: 'failed' as const, errorCode: 'worker-exited' },
      vectorAdmission: false,
    };
    vi.mocked(bridge.read).mockResolvedValue(failed);
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.read).toHaveBeenCalledTimes(2);
    expect(store.getState().localEmbeddingStatus).toBe(failed);

    // Active building job polls every 2s until it settles, then stops completely.
    const building = embeddingStatus({
      activation: { phase: 'building', errorCode: null },
      runtime: { phase: 'loading', errorCode: null },
    });
    store.setState({ localEmbeddingStatus: building });
    vi.mocked(bridge.read).mockResolvedValueOnce(building).mockResolvedValueOnce(ready);
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(2000);
    expect(bridge.read).toHaveBeenCalledTimes(4);
    expect(store.getState().localEmbeddingStatus).toBe(ready);
    await vi.advanceTimersByTimeAsync(6000);
    expect(bridge.read).toHaveBeenCalledTimes(4);

    stop();
    store.setState({ localEmbeddingStatus: ready });
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(bridge.read).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});

it('panel cleanup invalidates its pending read and releases its listener', async () => {
  const pending = deferred<EmbeddingSettingsStatus>();
  const unsubscribe = vi.fn();
  vi.mocked(bridge.read).mockReturnValue(pending.promise);
  vi.mocked(bridge.onChanged).mockReturnValue(unsubscribe);
  const stop = store.getState().watchLocalEmbedding();
  stop();
  pending.resolve(embeddingStatus());
  await pending.promise;
  await Promise.resolve();
  expect(store.getState().localEmbeddingStatus).toBeNull();
  expect(store.getState().localEmbeddingReading).toBe(false);
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('unload interrupts an in-flight load and its late result cannot restore readiness', async () => {
  const load = deferred<Awaited<ReturnType<EmbeddingSettingsDesktopApi['command']>>>();
  const status = embeddingStatus({ backend: 'local' });
  store.setState({ localEmbeddingStatus: status });
  vi.mocked(bridge.command)
    .mockReturnValueOnce(load.promise)
    .mockResolvedValueOnce({ ok: true, status });
  const pending = store.getState().runLocalEmbeddingCommand('load');
  await store.getState().runLocalEmbeddingCommand('unload');
  expect(bridge.command).toHaveBeenLastCalledWith({
    action: 'unload',
    catalogId: status.catalog.id,
    selectionRevision: status.selectionRevision,
  });
  load.resolve({
    ok: true,
    status: { ...status, runtime: { phase: 'ready', errorCode: null }, vectorAdmission: true },
  });
  await pending;
  expect(store.getState().localEmbeddingStatus).toBe(status);
  expect(store.getState().localEmbeddingAction).toBeNull();
});

it('retiring keeps visible reads scoped until previous runtime cleanup settles', async () => {
  vi.useFakeTimers();
  try {
    const retiring = embeddingStatus({
      backend: 'local',
      activeBackend: 'local',
      activeSelectionRevision: 'committed-selection',
      activation: { phase: 'retiring', errorCode: null },
      runtime: { phase: 'unloading', errorCode: null },
    });
    vi.mocked(bridge.read).mockResolvedValue(retiring);
    const stop = store.getState().watchLocalEmbedding();
    await Promise.resolve();
    await Promise.resolve();
    const failed = {
      ...retiring,
      activation: { phase: 'cleanup-failed' as const, errorCode: 'previous-exit-unconfirmed' },
      runtime: { phase: 'unloaded' as const, errorCode: null },
    };
    vi.mocked(bridge.read).mockResolvedValue(failed);
    await vi.advanceTimersByTimeAsync(2000);
    expect(bridge.read).toHaveBeenCalledTimes(2);
    expect(store.getState().localEmbeddingStatus?.activation.phase).toBe('cleanup-failed');
    expect(store.getState().localEmbeddingStatus?.activeSelectionRevision).toBe(
      'committed-selection',
    );
    stop();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(bridge.read).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
