/** Execute the real preload and UI helper together; no main handler/native fixture is involved. */
import { beforeEach, expect, it, vi } from 'vitest';
import type { GlobalMaterialLibraryStatus } from '@closure/shared-contracts';
const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: ipc,
  webUtils: { getPathForFile: vi.fn() },
}));
import { exposedDesktopApi } from '../../shell/preload/index';
import {
  getGlobalMaterialLibraryStatus,
  initializeGlobalMaterialLibrary,
} from '../src/shared/api/materials';
beforeEach(() => {
  vi.clearAllMocks();
  window.closureDesktop = exposedDesktopApi;
});
it('read-only status uses exactly the frozen no-input channel', async () => {
  const status: GlobalMaterialLibraryStatus = {
    state: 'initializable',
    snapshotKey: 'opaque',
    materialCount: 9,
  };
  ipc.invoke.mockResolvedValueOnce(status);
  expect(await getGlobalMaterialLibraryStatus()).toBe(status);
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('materials:global-library-status');
  expect(ipc.send).not.toHaveBeenCalled();
});
it('explicit initialization forwards exact input and refusal without inventing authority or retrying', async () => {
  const input = Object.freeze({ snapshotKey: 'opaque/key:retained' });
  const result = Object.freeze({ ok: false, error: 'stale-preview', message: 'Changed root' });
  ipc.invoke.mockResolvedValueOnce(result);
  expect(await initializeGlobalMaterialLibrary(input)).toBe(result);
  expect(ipc.invoke).toHaveBeenCalledExactlyOnceWith('materials:initialize-global-library', input);
  expect(ipc.invoke.mock.calls[0]![1]).toBe(input);
  expect(ipc.send).not.toHaveBeenCalled();
});
it('propagates a rejected initialize without a retry', async () => {
  const error = new Error('reservation failed');
  ipc.invoke.mockRejectedValueOnce(error);
  await expect(initializeGlobalMaterialLibrary({ snapshotKey: 'current' })).rejects.toBe(error);
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
});
