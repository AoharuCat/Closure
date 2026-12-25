import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RerankerResourceAction,
  RerankerResourceResult,
  RerankerResourceSnapshot,
  RerankerResourcesDesktopApi,
} from '@closure/shared-contracts';
import {
  useRerankerResourceStore,
  type RerankerResourceState as RerankerResourceSlice,
} from '../src/shared/store/rerankerResourceStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const resourceSnapshot = (
  patch: Partial<RerankerResourceSnapshot> = {},
): RerankerResourceSnapshot => ({
  state: 'missing',
  model: 'gte-multilingual-reranker',
  revision: 'revision-1',
  runtimeAvailable: true,
  files: 'missing',
  offline: false,
  totalBytes: 1024,
  fileCount: 2,
  operationId: null,
  receivedBytes: null,
  ...patch,
});

let bridge: RerankerResourcesDesktopApi;
let store: typeof useRerankerResourceStore;

const makeStore = () => {
  useRerankerResourceStore.setState({
    rerankerResourceSnapshot: null,
    rerankerResourceReading: false,
    rerankerResourceSubscribed: false,
    rerankerResourcePendingAction: null,
    rerankerResourceError: null,
  });
  return useRerankerResourceStore;
};

beforeEach(() => {
  bridge = {
    read: vi.fn(async () => resourceSnapshot()),
    command: vi.fn(async () => ({ ok: true as const, status: resourceSnapshot() })),
    onChanged: vi.fn(() => vi.fn()),
  };
  Object.assign(window, {
    closureDesktop: {
      localMl: {
        ...(bridge?.read !== undefined ? { rerankerRead: bridge.read } : {}),
        ...(bridge?.command !== undefined ? { rerankerCommand: bridge.command } : {}),
        ...(bridge?.onChanged !== undefined ? { rerankerOnChanged: bridge.onChanged } : {}),
      },
    },
  });
  store = makeStore();
  store.setState({ rerankerResourceSubscribed: true });
});

describe('reranker resource renderer lifecycle', () => {
  // CR27: a one-shot snapshot must not conceal a missing live operation feed.
  it('retries failed subscription registration and owns only the replacement listener', async () => {
    const unsubscribe = vi.fn();
    let changed!: (status: RerankerResourceSnapshot) => void;
    vi.mocked(bridge.onChanged)
      .mockImplementationOnce(() => {
        throw new Error('subscription-failed');
      })
      .mockImplementationOnce((listener) => {
        changed = listener;
        return unsubscribe;
      });
    store.setState({ rerankerResourceSnapshot: resourceSnapshot() });
    const stopFailed = store.getState().watchRerankerResources();
    expect(store.getState().rerankerResourceSubscribed).toBe(false);
    expect(store.getState().rerankerResourceError).toBe('subscription-failed');
    expect(bridge.read).not.toHaveBeenCalled();
    await store.getState().runRerankerResourceCommand('download');
    expect(bridge.command).not.toHaveBeenCalled();

    const stop = store.getState().watchRerankerResources();
    await vi.waitFor(() => expect(bridge.read).toHaveBeenCalledOnce());
    expect(store.getState().rerankerResourceSubscribed).toBe(true);
    expect(store.getState().rerankerResourceError).toBeNull();
    stopFailed();
    expect(unsubscribe).not.toHaveBeenCalled();
    const pushed = resourceSnapshot({ state: 'ready', files: 'retained' });
    changed(pushed);
    stop();
    changed(resourceSnapshot({ state: 'loaded' }));
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(store.getState().rerankerResourceSnapshot).toBe(pushed);
    expect(store.getState().rerankerResourceSubscribed).toBe(false);
  });

  // CR28: completing a read is not a push or a mutation acknowledgement.
  it('accepts the mutation response when an overlapping read resolves first', async () => {
    const pendingRead = deferred<RerankerResourceSnapshot>();
    const pendingCommand = deferred<RerankerResourceResult>();
    vi.mocked(bridge.read).mockReturnValueOnce(pendingRead.promise);
    vi.mocked(bridge.command).mockReturnValueOnce(pendingCommand.promise);
    store.setState({ rerankerResourceSnapshot: resourceSnapshot() });
    const command = store.getState().runRerankerResourceCommand('inspect');
    const read = store.getState().readRerankerResources();
    pendingRead.resolve(resourceSnapshot());
    await read;
    const ready = resourceSnapshot({ state: 'ready', files: 'retained' });
    pendingCommand.resolve({ ok: true, status: ready });
    await command;
    expect(store.getState().rerankerResourceSnapshot).toBe(ready);
  });

  it('ignores a read dispatched before a mutation, whether it resolves before or after the response', async () => {
    for (const readFirst of [true, false]) {
      const initial = resourceSnapshot();
      store.setState({ rerankerResourceSnapshot: initial });
      const pendingRead = deferred<RerankerResourceSnapshot>();
      const pendingCommand = deferred<RerankerResourceResult>();
      vi.mocked(bridge.read).mockReturnValueOnce(pendingRead.promise);
      vi.mocked(bridge.command).mockReturnValueOnce(pendingCommand.promise);
      const read = store.getState().readRerankerResources();
      const command = store.getState().runRerankerResourceCommand('inspect');
      const stale = resourceSnapshot({ state: 'loaded', files: 'retained' });
      const ready = resourceSnapshot({ state: 'ready', files: 'retained' });
      if (readFirst) {
        pendingRead.resolve(stale);
        await read;
        expect(store.getState().rerankerResourceSnapshot).toBe(initial);
      }
      pendingCommand.resolve({ ok: true, status: ready });
      await command;
      if (!readFirst) {
        pendingRead.resolve(stale);
        await read;
      }
      expect(store.getState().rerankerResourceSnapshot).toBe(ready);
    }
  });

  // CR29: duplicate cancellation cannot steal ownership of the first cancel.
  it('keeps the pending cancellation owner while the original download resolves', async () => {
    const pendingDownload = deferred<RerankerResourceResult>();
    const pendingCancel = deferred<RerankerResourceResult>();
    let changed!: (status: RerankerResourceSnapshot) => void;
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return vi.fn();
    });
    vi.mocked(bridge.command)
      .mockReturnValueOnce(pendingDownload.promise)
      .mockReturnValueOnce(pendingCancel.promise);
    const stop = store.getState().watchRerankerResources();
    await vi.waitFor(() => expect(store.getState().rerankerResourceSnapshot).not.toBeNull());
    const download = store.getState().runRerankerResourceCommand('download');
    changed(resourceSnapshot({ state: 'downloading', operationId: 'owned-download' }));
    const cancel = store.getState().runRerankerResourceCommand('cancel-download');
    await store.getState().runRerankerResourceCommand('cancel-download');
    expect(bridge.command).toHaveBeenCalledTimes(2);
    expect(bridge.command).toHaveBeenLastCalledWith({
      action: 'cancel-download',
      operationId: 'owned-download',
    });
    pendingDownload.resolve({ ok: true, status: resourceSnapshot({ state: 'ready' }) });
    await download;
    expect(store.getState().rerankerResourcePendingAction).toBe('cancel-download');
    const cancelled = resourceSnapshot();
    pendingCancel.resolve({ ok: true, status: cancelled });
    await cancel;
    expect(store.getState().rerankerResourceSnapshot).toBe(cancelled);
    expect(store.getState().rerankerResourcePendingAction).toBeNull();
    stop();
  });
  it('keeps a later pushed snapshot over an older read', async () => {
    const pendingRead = deferred<RerankerResourceSnapshot>();
    const unsubscribe = vi.fn();
    let changed!: (status: RerankerResourceSnapshot) => void;
    vi.mocked(bridge.read).mockReturnValueOnce(pendingRead.promise);
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return unsubscribe;
    });

    const stop = store.getState().watchRerankerResources();
    const pushed = resourceSnapshot({ state: 'ready', files: 'retained' });
    changed(pushed);
    pendingRead.resolve(resourceSnapshot({ state: 'missing' }));
    await pendingRead.promise;
    await Promise.resolve();

    expect(store.getState().rerankerResourceSnapshot).toBe(pushed);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('keeps a later push over an older command response', async () => {
    const initial = resourceSnapshot();
    const pendingDownload = deferred<RerankerResourceResult>();
    const pendingRead = new Promise<RerankerResourceSnapshot>(() => {});
    let changed!: (status: RerankerResourceSnapshot) => void;
    store.setState({ rerankerResourceSnapshot: initial });
    vi.mocked(bridge.read).mockReturnValueOnce(pendingRead);
    vi.mocked(bridge.command).mockReturnValueOnce(pendingDownload.promise);
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return vi.fn();
    });

    const stop = store.getState().watchRerankerResources();
    const download = store.getState().runRerankerResourceCommand('download');
    const pushed = resourceSnapshot({ state: 'downloading', operationId: 'download-7' });
    changed(pushed);
    pendingDownload.resolve({ ok: true, status: initial });
    await download;

    expect(store.getState().rerankerResourceSnapshot).toBe(pushed);
    expect(store.getState().rerankerResourcePendingAction).toBeNull();
    stop();
  });

  it('captures the current operationId and lets cancel supersede a pending download', async () => {
    const initial = resourceSnapshot();
    const pendingDownload = deferred<RerankerResourceResult>();
    const cancelled = resourceSnapshot({ state: 'missing', operationId: null });
    store.setState({ rerankerResourceSnapshot: initial });
    vi.mocked(bridge.command)
      .mockReturnValueOnce(pendingDownload.promise)
      .mockResolvedValueOnce({ ok: true, status: cancelled });

    const download = store.getState().runRerankerResourceCommand('download');
    const downloading = resourceSnapshot({ state: 'downloading', operationId: 'download-current' });
    store.setState({ rerankerResourceSnapshot: downloading });
    await store.getState().runRerankerResourceCommand('cancel-download');

    expect(bridge.command).toHaveBeenLastCalledWith({
      action: 'cancel-download',
      operationId: 'download-current',
    });
    expect(store.getState().rerankerResourcePendingAction).toBeNull();

    pendingDownload.resolve({
      ok: true,
      status: resourceSnapshot({ state: 'downloading', operationId: 'download-current' }),
    });
    await download;

    expect(store.getState().rerankerResourceSnapshot).toBe(cancelled);
    expect(store.getState().rerankerResourcePendingAction).toBeNull();
  });

  it.each<[RerankerResourceAction, object]>([
    ['inspect', { action: 'inspect' }],
    ['download', { action: 'download' }],
    ['load', { action: 'load' }],
    ['unload', { action: 'unload' }],
    ['retry', { action: 'retry' }],
  ])('forwards %s as the exact ordinary command DTO', async (action, command) => {
    store.setState({ rerankerResourceSnapshot: resourceSnapshot() });
    await store.getState().runRerankerResourceCommand(action);
    expect(bridge.command).toHaveBeenCalledExactlyOnceWith(command);
  });

  it('surfaces a typed failure without inventing a replacement snapshot', async () => {
    const initial = resourceSnapshot();
    store.setState({ rerankerResourceSnapshot: initial });
    vi.mocked(bridge.command).mockResolvedValueOnce({
      ok: false,
      error: 'artifact-operation-failed',
      status: initial,
    });

    await store.getState().runRerankerResourceCommand('retry');

    expect(store.getState().rerankerResourceSnapshot).toBe(initial);
    expect(store.getState().rerankerResourceError).toBe('artifact-operation-failed');
    expect(store.getState().rerankerResourcePendingAction).toBeNull();
  });

  it('ignores late pushes, reads and commands after section cleanup', async () => {
    const pendingRead = deferred<RerankerResourceSnapshot>();
    const pendingCommand = deferred<RerankerResourceResult>();
    const initial = resourceSnapshot();
    let changed!: (status: RerankerResourceSnapshot) => void;
    vi.mocked(bridge.read).mockReturnValueOnce(pendingRead.promise);
    vi.mocked(bridge.command).mockReturnValueOnce(pendingCommand.promise);
    vi.mocked(bridge.onChanged).mockImplementation((listener) => {
      changed = listener;
      return vi.fn();
    });
    store.setState({ rerankerResourceSnapshot: initial });

    const stop = store.getState().watchRerankerResources();
    const command = store.getState().runRerankerResourceCommand('download');
    stop();
    changed(resourceSnapshot({ state: 'ready' }));
    pendingRead.resolve(resourceSnapshot({ state: 'ready' }));
    pendingCommand.resolve({ ok: true, status: resourceSnapshot({ state: 'ready' }) });
    await Promise.all([pendingRead.promise, pendingCommand.promise, command]);

    expect(store.getState().rerankerResourceSnapshot).toBe(initial);
    expect(store.getState().rerankerResourceReading).toBe(false);
    expect(store.getState().rerankerResourcePendingAction).toBeNull();
  });

  it('missing transport reports a read error and leaves the first snapshot absent', async () => {
    Object.assign(window, { closureDesktop: {} });
    await store.getState().readRerankerResources();
    expect(store.getState().rerankerResourceSnapshot).toBeNull();
    expect(store.getState().rerankerResourceError).toContain('unavailable');
  });
});
