import { describe, it, expect, vi } from 'vitest';
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));
import { ipcRenderer } from 'electron';
import { exposedDesktopApi } from '../preload/index';

// Load the real shared-cleanup module during collection with the Electron mock installed.
await import('@closure/storage-engine/db');

describe('fixed Studio preload boundary', () => {
  it('exposes only the fixed request and readonly target methods without raw IPC or credentials', () => {
    expect(Object.keys(exposedDesktopApi.imageStudio)).toEqual([
      'readTargets',
      'request',
      'clearUnknown',
    ]);
    expect(exposedDesktopApi.imageStudio).not.toHaveProperty('invoke');
    expect(exposedDesktopApi.imageStudio).not.toHaveProperty('credentials');
  });
  it('reads target capabilities through the fixed readonly channel without a project or command', async () => {
    vi.mocked(ipcRenderer.invoke).mockClear();
    const result: unknown[] = [];
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
    await expect(exposedDesktopApi.imageStudio.readTargets!()).resolves.toBe(result);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('image-studio:read-targets');
    vi.mocked(ipcRenderer.invoke).mockClear();
  });
  it('preserves exact serialized request and result on only its fixed channel', async () => {
    const input = { action: 'open', projectDir: 'fixture', documentId: 'document' } as const;
    const result = {
      ok: false,
      error: { code: 'unavailable', message: 'fixture refusal' },
    } as const;
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(result);
    await expect(exposedDesktopApi.imageStudio.request(input)).resolves.toBe(result);
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith('image-studio:request', input);
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
});
